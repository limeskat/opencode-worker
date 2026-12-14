import type { AppConfig } from "../config.js";
import { ToolError } from "../errors.js";
import type { JobManager } from "../jobs/manager.js";
import type { WorkspaceSession } from "../types.js";
import { worktreePaths } from "../util/git.js";
import { canonicalizeExistingDir, canonicalizeMaybe, isSameOrAncestor, keyForNativePath, normalizeNative, pathKey } from "../util/paths.js";
import type { SessionApiRecord, SessionListRecord } from "./cli.js";
import type { OpencodeCli } from "./cli.js";

interface NormalizedSession {
  session_id: string | null;
  title: string | null;
  directory: string;
  directory_key: string;
  is_worktree: boolean;
  agent: string | null;
  model: string | null;
  outcome: string | null;
  updated_at: number;
  running_job_id: string | null;
  status: "running" | "idle";
}

export interface SessionsResult {
  cwd: string;
  repo_root: string | null;
  sessions: WorkspaceSession[];
}

const MAX_API_PAGES = 20;

function modelString(model: SessionApiRecord["model"]): string | null {
  if (!model || !model.providerID || !model.id) return null;
  const variant = model.variant && model.variant !== "default" ? `#${model.variant}` : "";
  return `${model.providerID}/${model.id}${variant}`;
}

function directoryResolved(raw: string): { path: string; key: string } {
  const maybe = canonicalizeMaybe(raw);
  if (maybe) return { path: maybe.path, key: maybe.key };
  // A removed worktree still has a stable path we can match on.
  const normalized = normalizeNative(raw);
  return { path: normalized, key: keyForNativePath(normalized) };
}

export class SessionService {
  private readonly cli: OpencodeCli;
  private readonly jobs: JobManager;
  private readonly config: AppConfig;

  constructor(cli: OpencodeCli, jobs: JobManager, config: AppConfig) {
    this.cli = cli;
    this.jobs = jobs;
    this.config = config;
  }

  private async fetchApiSessions(cwd: string): Promise<SessionApiRecord[]> {
    const records: SessionApiRecord[] = [];
    const seenIds = new Set<string>();
    const seenCursors = new Set<string>();
    const deadline = Date.now() + 30_000;
    let cursor: string | undefined;
    for (let page = 0; page < MAX_API_PAGES && Date.now() < deadline; page++) {
      const result = await this.cli.apiSessionPage(cwd, cursor);
      if (!Array.isArray(result.data)) {
        throw new ToolError(
          "Unexpected `opencode api GET /api/session` payload.",
          "Verify OpenCode v2.5.1+ or fall back to `opencode session list`."
        );
      }
      let added = 0;
      for (const record of result.data) {
        if (!record?.id || seenIds.has(record.id)) continue;
        const directory = record.location?.directory ?? record.directory;
        if (!directory) continue;
        seenIds.add(record.id);
        records.push(record);
        added++;
      }
      const next = result.cursor?.next;
      if (!next || added === 0 || seenCursors.has(next) || result.data.length === 0) break;
      seenCursors.add(next);
      cursor = next;
    }
    return records;
  }

  private async fallbackSessions(cwd: string): Promise<NormalizedSession[]> {
    const records = await this.cli.sessionList(cwd, this.config.standalone);
    return records
      .filter((record): record is SessionListRecord & { directory: string } => Boolean(record.id && record.directory))
      .map((record) => {
        const dir = directoryResolved(record.directory);
        return {
          session_id: record.id,
          title: record.title ?? null,
          directory: dir.path,
          directory_key: dir.key,
          is_worktree: false,
          agent: null,
          model: null,
          outcome: null,
          updated_at: record.updated ?? record.created ?? 0,
          running_job_id: null,
          status: "idle",
        };
      });
  }

  async list(cwdInput: string, limit: number): Promise<SessionsResult> {
    const cwd = canonicalizeExistingDir(cwdInput);
    const workspace = await worktreePaths(cwd.path);
    const repoRoot = workspace.repoRoot;
    const entries = workspace.entries;
    const worktreeKeys = new Set(entries.slice(1).map((entry) => entry.key));

    // Sessions are project-scoped: a query from the repo root, any linked
    // worktree, or a subdirectory of any of them returns sessions recorded
    // at every worktree root (main and linked alike) of that project.
    const allowedKeys = new Set<string>([cwd.key]);
    const rootKeys = entries.map((entry) => entry.key);
    if (repoRoot && rootKeys.length === 0) rootKeys.push(pathKey(repoRoot));
    if (rootKeys.some((key) => isSameOrAncestor(key, cwd.key))) {
      for (const key of rootKeys) allowedKeys.add(key);
    }

    let sessions: NormalizedSession[] = [];
    let apiFailure: unknown = null;
    let apiSucceeded = false;
    let apiRecordCount = 0;

    if (!this.config.standalone) {
      try {
        const apiRecords = await this.fetchApiSessions(cwd.path);
        apiSucceeded = true;
        apiRecordCount = apiRecords.length;
        sessions = apiRecords.map((record) => {
          const rawDirectory = (record.location?.directory ?? record.directory) as string;
          const dir = directoryResolved(rawDirectory);
          return {
            session_id: record.id,
            title: record.title ?? null,
            directory: dir.path,
            directory_key: dir.key,
            is_worktree: worktreeKeys.has(dir.key),
            agent: record.agent ?? null,
            model: modelString(record.model),
            outcome: record.outcome ?? null,
            updated_at: record.time?.updated ?? record.time?.created ?? 0,
            running_job_id: null,
            status: "idle",
          };
        });
      } catch (error) {
        apiFailure = error;
      }
    }

    sessions = sessions.filter((session) => allowedKeys.has(session.directory_key));

    // When the global API has no matching records (or is unavailable), consult
    // the project-scoped `session list` fallback. This also covers sessions
    // that fell outside the API page window.
    if (sessions.length === 0) {
      try {
        const fallback = (await this.fallbackSessions(cwd.path))
          .filter((session) => allowedKeys.has(session.directory_key))
          .map((session) => ({
            ...session,
            is_worktree: worktreeKeys.has(session.directory_key),
          }));
        sessions = fallback;
      } catch (error) {
        if (!apiSucceeded || apiRecordCount === 0) {
          const reason = apiFailure instanceof Error
            ? `API: ${apiFailure.message}; session list: ${error instanceof Error ? error.message : String(error)}`
            : error instanceof Error
              ? error.message
              : String(error);
          throw new ToolError(
            `Could not list OpenCode sessions for ${cwd.path}: ${reason}`,
            "Check `opencode service status`, or set OPENCODE_MCP_STANDALONE=1 to use a private server."
          );
        }
      }
    }

    const byId = new Map<string, NormalizedSession>();
    for (const session of sessions) {
      if (session.session_id) byId.set(session.session_id, session);
    }

    for (const job of this.jobs.activeJobs()) {
      const inWorkspace =
        allowedKeys.has(job.cwd_key) ||
        (repoRoot !== null && job.repo_root_key === pathKey(repoRoot));
      if (!inWorkspace) continue;

      const directory = job.worktree_path ?? job.cwd;
      const dir = directoryResolved(directory);
      const jobKey = job.session_id ?? `job:${job.job_id}`;
      const existing = job.session_id ? byId.get(job.session_id) : undefined;
      if (existing) {
        existing.running_job_id = job.job_id;
        existing.status = "running";
        existing.updated_at = Math.max(existing.updated_at, job.accumulator.lastActivityAt);
        if (!existing.title) existing.title = job.title;
        continue;
      }
      byId.set(jobKey, {
        session_id: job.session_id,
        title: job.title,
        directory: dir.path,
        directory_key: dir.key,
        is_worktree: job.worktree || worktreeKeys.has(dir.key),
        agent: job.agent,
        model: job.model === "default" ? null : job.model,
        outcome: null,
        updated_at: job.accumulator.lastActivityAt,
        running_job_id: job.job_id,
        status: "running",
      });
    }

    const merged = [...byId.values()]
      .filter((session) => session.session_id === null || allowedKeys.has(session.directory_key))
      .sort((a, b) => {
        if (b.updated_at !== a.updated_at) return b.updated_at - a.updated_at;
        if (a.status !== b.status) return a.status === "running" ? -1 : 1;
        return 0;
      })
      .slice(0, limit)
      .map((session) => ({
        session_id: session.session_id,
        title: session.title === null ? null : this.jobs.redactor.redact(session.title),
        directory: session.directory,
        is_worktree: session.is_worktree,
        agent: session.agent,
        model: session.model,
        outcome: session.outcome,
        updated_at: session.updated_at,
        running_job_id: session.running_job_id,
        status: session.status,
      }));

    return {
      cwd: cwd.path,
      repo_root: repoRoot,
      sessions: merged,
    };
  }
}
