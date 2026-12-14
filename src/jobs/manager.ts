import { randomBytes } from "node:crypto";
import path from "node:path";
import type { ChildProcess } from "node:child_process";
import type { AppConfig } from "../config.js";
import { BusyError, ToolError } from "../errors.js";
import type {
  BatchResult,
  BatchSummary,
  GitSummary,
  JobSnapshot,
  JobStatus,
  LogSlice,
  NotFoundJob,
  RunParams,
} from "../types.js";
import {
  buildGitSummary,
  dirtyPaths,
  getRepoRoot,
  listWorktrees,
  resolveNewWorktree,
} from "../util/git.js";
import {
  canonicalizeExistingDir,
  canonicalizeExistingFile,
  pathKey,
  pathsRelated,
  relativeInside,
  type ResolvedPath,
} from "../util/paths.js";
import { createRedactor, type Redactor } from "../util/redact.js";
import { hasExited, terminateProcessTree } from "../util/process.js";
import { utf8SlicePrefix } from "../util/utf8.js";
import { AgentCatalog } from "../opencode/agents.js";
import { OpencodeCli } from "../opencode/cli.js";
import { EventAccumulator, LineSplitter } from "../opencode/events.js";
import { LogStore } from "./logstore.js";

const RETENTION_MS = 2 * 60 * 60 * 1000;
const MAX_RETAINED_JOBS = 100;
const SLOT_WAIT_MS = 2000;
const SESSION_ID_PATTERN = /^ses_[A-Za-z0-9_-]+$/;
const MODEL_PATTERN = /^[A-Za-z0-9._:-]+\/[A-Za-z0-9._:#-]+$/;
const AGENT_PATTERN = /^[A-Za-z0-9._:-]+$/;

const SENSITIVE_DIRS = new Set([".ssh", ".aws", ".docker", ".kube", ".gnupg"]);
const SENSITIVE_FILES = new Set([
  "auth.json",
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".git-credentials",
]);
const SENSITIVE_EXTENSIONS = new Set([".pem", ".key", ".p12", ".pfx"]);

export interface Job {
  job_id: string;
  status: JobStatus;
  cwd: string;
  cwd_key: string;
  repo_root: string | null;
  repo_root_key: string | null;
  model: string;
  agent: string;
  read_only: boolean;
  task: string;
  title: string | null;
  session_id: string | null;
  session_id_passed: boolean;
  fork: boolean;
  worktree: boolean;
  worktree_name: string | null;
  worktree_path: string | null;
  standalone: boolean;
  auto_approve: boolean;
  files: string[];
  started_at: number;
  ended_at: number | null;
  events_seen: number;
  last_activity: string;
  exit_code: number | null;
  output: string | null;
  truncated: boolean;
  log_path: string | null;
  git_summary: GitSummary | null;
  error: string | null;
  preexisting_dirty: string[];
  child: ChildProcess | null;
  pid: number | undefined;
  accumulator: EventAccumulator;
  stderr: string;
  spawn_error: string | null;
  cancel_requested: boolean;
  timed_out: boolean;
  timeout_seconds: number;
  slot_held: boolean;
  write_lock_key: string | null;
  worktree_lock_key: string | null;
  completion: Promise<void>;
  resolve_completion: () => void;
  finalized: boolean;
  /** True once terminal status, output, log, and git summary are all final. */
  settled: boolean;
  timeout_timer: NodeJS.Timeout | null;
  worktree_timer: NodeJS.Timeout | null;
  worktree_baseline: string[];
  worktree_refreshing: boolean;
}

interface NormalizedRun {
  task: string;
  cwd: ResolvedPath;
  session_id: string | null;
  fork: boolean;
  model: string;
  model_explicit: boolean;
  agent: string;
  auto_approve: boolean;
  worktree: boolean;
  worktree_name: string | null;
  files: string[];
  title: string | null;
  wait_seconds: number;
  timeout_seconds: number;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function terminal(status: JobStatus): boolean {
  return status !== "running";
}

function checkAttachment(relative: string): void {
  const normalized = relative.replace(/\\/g, "/");
  const lower = normalized.toLowerCase();
  const segments = lower.split("/");
  const base = segments[segments.length - 1] ?? "";
  const directorySegments = segments.slice(0, -1);

  if (lower === ".git/config") {
    throw new ToolError(
      `Refusing to attach sensitive file: ${relative}`,
      "Attach source files only. .git/config can contain credentials and is blocked."
    );
  }
  for (const segment of directorySegments) {
    if (SENSITIVE_DIRS.has(segment)) {
      throw new ToolError(
        `Refusing to attach a file inside ${segment}: ${relative}`,
        "Credential and secret directories are blocked from --file attachments."
      );
    }
  }
  const extension = path.posix.extname(base);
  const blocked =
    /^\.env/i.test(base) ||
    /\.env$/i.test(base) ||
    SENSITIVE_FILES.has(base) ||
    SENSITIVE_EXTENSIONS.has(extension) ||
    /^id_(rsa|ecdsa|dsa|ed25519)/i.test(base);
  if (blocked) {
    throw new ToolError(
      `Refusing to attach sensitive file: ${relative}`,
      "Environment files, keys, credentials, and secret stores are blocked from --file attachments."
    );
  }
}

export interface ListResult {
  active_slots: number;
  max_concurrent: number;
  jobs: Array<Record<string, unknown>>;
}

export class JobManager {
  readonly config: AppConfig;
  readonly cli: OpencodeCli;
  readonly agents: AgentCatalog;
  readonly redactor: Redactor;
  readonly logs: LogStore;
  private readonly retentionMs: number;
  private readonly maxRetainedJobs: number;

  private readonly jobs = new Map<string, Job>();
  private activeSlots = 0;
  private readonly slotWaiters: Array<() => void> = [];
  private readonly writeLocks = new Map<string, string>();
  private readonly worktreeLocks = new Map<string, string>();
  private shuttingDown = false;

  constructor(options: {
    config: AppConfig;
    cli?: OpencodeCli;
    agents?: AgentCatalog;
    logs?: LogStore;
    redactor?: Redactor;
    retentionMs?: number;
    maxRetainedJobs?: number;
  }) {
    this.config = options.config;
    this.redactor = options.redactor ?? createRedactor(this.config.env);
    this.cli = options.cli ?? new OpencodeCli(this.config.env);
    this.agents = options.agents ?? new AgentCatalog(this.cli, this.config.readonlyAgents);
    this.logs = options.logs ?? new LogStore(this.config.jobsDir, this.redactor);
    this.retentionMs = options.retentionMs ?? RETENTION_MS;
    this.maxRetainedJobs = options.maxRetainedJobs ?? MAX_RETAINED_JOBS;
  }

  get maxConcurrent(): number {
    return this.config.maxConcurrent;
  }

  get activeCount(): number {
    return this.activeSlots;
  }

  get shutting_down(): boolean {
    return this.shuttingDown;
  }

  private normalize(params: RunParams): NormalizedRun {
    if (typeof params.task !== "string" || params.task.trim() === "") {
      throw new ToolError("task is required and must be non-empty.", "Pass a scoped prompt for the OpenCode subagent.");
    }
    const cwd = canonicalizeExistingDir(params.cwd);
    const sessionId = params.session_id ?? null;
    if (sessionId !== null && (sessionId.length > 200 || !SESSION_ID_PATTERN.test(sessionId))) {
      throw new ToolError(
        `Invalid session_id: ${sessionId}`,
        "Use the ses_... ID returned by opencode_run or opencode_sessions."
      );
    }
    const fork = params.fork === true;
    const worktree = params.worktree === true;

    if (fork && !sessionId) {
      throw new ToolError("fork requires session_id.", "Pass the session_id you want to branch from, or omit fork.");
    }
    if (fork && worktree) {
      throw new ToolError("fork and worktree are incompatible.", "Fork an existing session, or start a fresh worktree session.");
    }
    if (worktree && sessionId) {
      throw new ToolError(
        "worktree cannot be combined with session_id.",
        "Start a fresh worktree session, then continue it with cwd=worktree_path and worktree=false."
      );
    }

    const requestedModel = params.model?.trim();
    const model = !requestedModel || requestedModel === "default"
      ? this.config.defaultModel || "default"
      : requestedModel;
    if (model !== "default" && !MODEL_PATTERN.test(model)) {
      throw new ToolError(
        `Invalid model: ${model}`,
        "Use provider/model or provider/model#variant. Discover valid IDs with opencode_models."
      );
    }
    const agent = params.agent?.trim() || "build";
    if (!AGENT_PATTERN.test(agent)) {
      throw new ToolError(`Invalid agent: ${agent}`, "Discover valid agents with opencode_agents.");
    }

    if (!worktree && params.worktree_name?.trim()) {
      throw new ToolError(
        "worktree_name requires worktree:true.",
        "Pass worktree:true to name the isolated worktree, or omit worktree_name."
      );
    }

    let worktreeName: string | null = null;
    if (worktree) {
      worktreeName = params.worktree_name?.trim() || null;
      if (worktreeName !== null) {
        if (
          worktreeName.length === 0 ||
          worktreeName.length > 100 ||
          worktreeName === "." ||
          worktreeName === ".." ||
          worktreeName.startsWith("-") ||
          /[\\/\0]/.test(worktreeName)
        ) {
          throw new ToolError(
            `Invalid worktree_name: ${worktreeName}`,
            "Use a short name without slashes, NUL bytes, or a leading dash."
          );
        }
      }
    }

    const files: string[] = [];
    for (const file of params.files ?? []) {
      const resolved = canonicalizeExistingFile(file, "files entry", cwd.path);
      const relative = relativeInside(cwd.path, resolved.path);
      if (relative === null) {
        throw new ToolError(
          `Attached file escapes cwd: ${file}`,
          `Files must resolve inside ${cwd.path} after realpath.`
        );
      }
      checkAttachment(relative.replace(/\\/g, "/"));
      if (!files.includes(resolved.path)) files.push(resolved.path);
    }

    const title = params.title ?? null;
    if (title !== null && title.includes("\0")) {
      throw new ToolError("title contains a NUL byte.", "Pass normal text.");
    }

    const waitSeconds = Math.min(
      this.config.maxWaitSeconds,
      Math.max(0, Number.isFinite(params.wait_seconds) ? (params.wait_seconds as number) : this.config.defaultWaitSeconds)
    );
    const timeoutSeconds = Math.min(
      this.config.hardMaxTimeoutSeconds,
      Math.max(10, Number.isFinite(params.timeout_seconds) ? (params.timeout_seconds as number) : this.config.defaultTimeoutSeconds)
    );

    return {
      task: params.task,
      cwd,
      session_id: sessionId,
      fork,
      model,
      model_explicit: model !== "default",
      agent,
      auto_approve: params.auto_approve !== false,
      worktree,
      worktree_name: worktreeName,
      files,
      title,
      wait_seconds: waitSeconds,
      timeout_seconds: timeoutSeconds,
    };
  }

  async start(params: RunParams): Promise<Job> {
    if (this.shuttingDown) {
      throw new ToolError("The MCP server is shutting down.", "Retry after the server restarts.");
    }
    const normalized = this.normalize(params);
    // Fail fast with an actionable discovery error instead of turning a
    // missing CLI into a mysterious failed subagent job.
    this.cli.binary();
    const jobId = `job_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
    const worktreeName = normalized.worktree
      ? normalized.worktree_name ?? jobId
      : null;

    const readOnly = await this.agents.isReadOnly(normalized.agent);
    const repoRoot = await getRepoRoot(normalized.cwd.path);
    if (normalized.worktree && !repoRoot) {
      throw new ToolError(
        `worktree:true requires a git repository, but ${normalized.cwd.path} is not inside one.`,
        "Initialize a git repository or run the task without worktree isolation."
      );
    }

    const worktreeBaseline = normalized.worktree ? (await listWorktrees(normalized.cwd.path)).map((entry) => entry.path) : [];
    let worktreeLockKey: string | null = null;
    if (normalized.worktree && repoRoot && worktreeName) {
      worktreeLockKey = `wt:${pathKey(repoRoot)}:${worktreeName.toLowerCase()}`;
    }

    await this.acquireSlot();
    if (this.shuttingDown) {
      this.releaseSlot();
      throw new ToolError("The MCP server is shutting down.", "Retry after the server restarts.");
    }

    const job: Job = {
      job_id: jobId,
      status: "running",
      cwd: normalized.cwd.path,
      cwd_key: normalized.cwd.key,
      repo_root: repoRoot,
      repo_root_key: repoRoot ? pathKey(repoRoot) : null,
      model: normalized.model,
      agent: normalized.agent,
      read_only: readOnly,
      task: normalized.task,
      title: normalized.title,
      // For a fork, the parent session ID must not be treated as this job's
      // active session: the new branch ID arrives with the first NDJSON event.
      session_id: normalized.fork ? null : normalized.session_id,
      session_id_passed: normalized.session_id !== null,
      fork: normalized.fork,
      worktree: normalized.worktree,
      worktree_name: worktreeName,
      worktree_path: null,
      standalone: this.config.standalone,
      auto_approve: normalized.auto_approve,
      files: normalized.files,
      started_at: Date.now(),
      ended_at: null,
      events_seen: 0,
      last_activity: "starting",
      exit_code: null,
      output: null,
      truncated: false,
      log_path: null,
      git_summary: null,
      error: null,
      preexisting_dirty: [],
      child: null,
      pid: undefined,
      accumulator: new EventAccumulator(),
      stderr: "",
      spawn_error: null,
      cancel_requested: false,
      timed_out: false,
      timeout_seconds: normalized.timeout_seconds,
      slot_held: true,
      write_lock_key: null,
      worktree_lock_key: worktreeLockKey,
      completion: Promise.resolve(),
      resolve_completion: () => undefined,
      finalized: false,
      settled: false,
      timeout_timer: null,
      worktree_timer: null,
      worktree_baseline: worktreeBaseline,
      worktree_refreshing: false,
    };
    job.completion = new Promise<void>((resolve) => {
      job.resolve_completion = resolve;
    });
    job.accumulator.onSessionId = (sessionId) => {
      job.session_id = sessionId;
    };

    try {
      this.reserveSession(job);
      this.reserveWorktree(job);
      this.reserveWrite(job, normalized.worktree);
    } catch (error) {
      this.releaseSlot();
      throw error;
    }

    this.jobs.set(job.job_id, job);

    if (!job.read_only && !job.worktree) {
      job.preexisting_dirty = await dirtyPaths(job.cwd);
    }

    // No await between this check and spawn(), so a cancel/shutdown that
    // landed during the dirty-paths capture cannot be followed by a spawn.
    if (this.shuttingDown || job.cancel_requested) {
      job.cancel_requested = true;
      await this.finalize(job, null, null);
      return job;
    }

    job.timeout_timer = setTimeout(() => {
      void this.handleTimeout(job);
    }, normalized.timeout_seconds * 1000);
    job.timeout_timer.unref?.();

    if (job.worktree) {
      job.worktree_timer = setInterval(() => {
        void this.refreshWorktree(job);
      }, 1000);
      job.worktree_timer.unref?.();
      void this.refreshWorktree(job);
    }

    this.spawn(job, normalized);
    return job;
  }

  private async acquireSlot(): Promise<void> {
    const deadline = Date.now() + SLOT_WAIT_MS;
    while (this.activeSlots >= this.config.maxConcurrent) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new BusyError(
          `All ${this.config.maxConcurrent} concurrency slots are in use.`,
          `Active jobs: ${this.activeSummary()}. Wait with opencode_job({ job_ids, wait_mode: "any" }) or cancel one with opencode_job({ cancel: true }).`
        );
      }
      await new Promise<void>((resolve) => {
        this.slotWaiters.push(resolve);
        setTimeout(() => {
          const index = this.slotWaiters.indexOf(resolve);
          if (index >= 0) this.slotWaiters.splice(index, 1);
          resolve();
        }, remaining).unref?.();
      });
    }
    this.activeSlots++;
  }

  private releaseSlot(): void {
    this.activeSlots = Math.max(0, this.activeSlots - 1);
    const waiter = this.slotWaiters.shift();
    waiter?.();
  }

  private activeSummary(): string {
    const active = [...this.jobs.values()].filter((job) => job.status === "running");
    if (active.length === 0) return "none";
    return active
      .map((job) => {
        const elapsed = Math.round((Date.now() - job.started_at) / 1000);
        return `${job.job_id} agent=${job.agent} session=${job.session_id ?? "pending"} elapsed=${elapsed}s`;
      })
      .join("; ");
  }

  private reserveSession(job: Job): void {
    if (job.session_id_passed && !job.fork) {
      for (const other of this.jobs.values()) {
        if (other.status !== "running") continue;
        if (other.session_id === job.session_id) {
          throw new BusyError(
            `Session ${job.session_id} is already running in job ${other.job_id}.`,
            "Wait for that job with opencode_job, cancel it, or pass fork:true to create an independent branch."
          );
        }
      }
    }
  }

  private reserveWorktree(job: Job): void {
    if (!job.worktree_lock_key) return;
    const existing = this.worktreeLocks.get(job.worktree_lock_key);
    if (existing) {
      throw new BusyError(
        `Worktree name "${job.worktree_name}" is already in use in this repository by job ${existing}.`,
        "Choose another worktree_name or wait for the active job to finish."
      );
    }
    this.worktreeLocks.set(job.worktree_lock_key, job.job_id);
  }

  private reserveWrite(job: Job, worktree: boolean): void {
    if (job.read_only || worktree) return;

    if (job.repo_root_key) {
      const key = `repo:${job.repo_root_key}`;
      const existing = this.writeLocks.get(key);
      if (existing && existing !== job.job_id) {
        const other = this.jobs.get(existing);
        throw new BusyError(
          `A write-capable run is already active for repository ${job.repo_root} (job ${existing}${other?.session_id ? `, session ${other.session_id}` : ""}).`,
          "Use worktree:true for parallel write tasks, or wait for / cancel the active job with opencode_job."
        );
      }
    }

    // The repo-key lock alone misses mixed cases: a non-git parent of a git
    // repo, a git repo inside a non-git tree, and nested git repositories
    // all have distinct keys but overlapping trees. Compare cwd and repo
    // roots against every active write-capable job.
    for (const other of this.jobs.values()) {
      if (other === job || other.status !== "running" || other.read_only || other.worktree) continue;
      const related =
        pathsRelated(other.cwd_key, job.cwd_key) ||
        (other.repo_root_key !== null &&
          job.repo_root_key !== null &&
          pathsRelated(other.repo_root_key, job.repo_root_key)) ||
        (other.repo_root_key !== null && pathsRelated(other.repo_root_key, job.cwd_key)) ||
        (job.repo_root_key !== null && pathsRelated(job.repo_root_key, other.cwd_key));
      if (related) {
        throw new BusyError(
          `A write-capable run is already active in an overlapping path: ${other.cwd} (job ${other.job_id}).`,
          "Wait for the active job to finish, cancel it, or use a git worktree for parallel writes."
        );
      }
    }

    const key = job.repo_root_key ? `repo:${job.repo_root_key}` : `dir:${job.cwd_key}`;
    this.writeLocks.set(key, job.job_id);
    job.write_lock_key = key;
  }

  private releaseLocks(job: Job): void {
    if (job.write_lock_key) {
      if (this.writeLocks.get(job.write_lock_key) === job.job_id) this.writeLocks.delete(job.write_lock_key);
      job.write_lock_key = null;
    }
    if (job.worktree_lock_key) {
      if (this.worktreeLocks.get(job.worktree_lock_key) === job.job_id) this.worktreeLocks.delete(job.worktree_lock_key);
      job.worktree_lock_key = null;
    }
  }

  private buildArgs(job: Job, normalized: NormalizedRun): string[] {
    const args = ["run", "--format", "json", "--agent", job.agent];
    if (job.auto_approve) args.push("--auto");
    if (normalized.model_explicit) args.push(`--model=${job.model}`);
    if (job.standalone) args.push("--standalone");

    if (normalized.session_id) {
      args.push(`--session=${normalized.session_id}`);
      if (normalized.fork) {
        args.push("--fork");
        if (normalized.title !== null) args.push(`--title=${normalized.title}`);
      }
    } else {
      if (this.config.archived) args.push("--archived");
      if (normalized.title !== null) args.push(`--title=${normalized.title}`);
    }

    if (job.worktree && job.worktree_name) {
      args.push(`--worktree=${job.worktree_name}`);
    }
    for (const file of job.files) {
      args.push("--file", file);
    }
    return args;
  }

  private spawn(job: Job, normalized: NormalizedRun): void {
    const args = this.buildArgs(job, normalized);
    const splitter = new LineSplitter();
    const stderrChunks: Buffer[] = [];
    const stderrMaxBytes = 20000;
    let stderrBytes = 0;
    const tailFromBoundary = (buffer: Buffer): Buffer => {
      let offset = 0;
      while (offset < buffer.length && (buffer[offset]! & 0xc0) === 0x80) offset++;
      return buffer.subarray(offset);
    };
    // Decode stderr exactly once, when the process stream is done; finalize
    // redacts it and then releases job.stderr.
    const flushStderr = (): void => {
      if (stderrChunks.length === 0) return;
      job.stderr = Buffer.concat(stderrChunks).toString("utf8");
      stderrChunks.length = 0;
      stderrBytes = 0;
    };

    try {
      const running = this.cli.spawnRun(args, {
        cwd: job.cwd,
        input: normalized.task,
        onStdout: (chunk) => {
          for (const line of splitter.push(chunk)) {
            job.accumulator.ingestLine(line);
          }
          job.events_seen = job.accumulator.eventsSeen;
          job.last_activity = job.accumulator.lastActivity;
        },
        onStderr: (chunk) => {
          if (chunk.length >= stderrMaxBytes) {
            stderrChunks.length = 0;
            const tail = tailFromBoundary(chunk.subarray(chunk.length - stderrMaxBytes));
            stderrChunks.push(tail);
            stderrBytes = tail.length;
            return;
          }
          stderrChunks.push(chunk);
          stderrBytes += chunk.length;
          if (stderrBytes > stderrMaxBytes) {
            const joined = Buffer.concat(stderrChunks);
            const tail = tailFromBoundary(joined.subarray(joined.length - Math.floor(stderrMaxBytes / 2)));
            stderrChunks.length = 0;
            stderrChunks.push(tail);
            stderrBytes = tail.length;
          }
        },
        onError: (error) => {
          flushStderr();
          job.spawn_error = this.redactor.redact(error.message);
          setTimeout(() => {
            void this.finalize(job, null, null);
          }, 25).unref?.();
        },
        onClose: (code, signal) => {
          for (const line of splitter.flush()) job.accumulator.ingestLine(line);
          job.events_seen = job.accumulator.eventsSeen;
          job.last_activity = job.accumulator.lastActivity;
          flushStderr();
          void this.finalize(job, code, signal);
        },
      });
      job.child = running.child;
      job.pid = running.pid;
    } catch (error) {
      job.spawn_error = this.redactor.redact(error instanceof Error ? error.message : String(error));
      void this.finalize(job, null, null);
    }
  }

  private async refreshWorktree(job: Job): Promise<void> {
    if (!job.worktree || job.worktree_path || job.worktree_refreshing || job.finalized) return;
    job.worktree_refreshing = true;
    try {
      const found = await resolveNewWorktree(job.cwd, job.worktree_baseline, job.worktree_name ?? job.job_id);
      if (found) {
        job.worktree_path = found;
        if (job.worktree_timer) clearInterval(job.worktree_timer);
        job.worktree_timer = null;
      }
    } catch {
      // Best-effort; retried by the interval or at finalization.
    } finally {
      job.worktree_refreshing = false;
    }
  }

  private async handleTimeout(job: Job): Promise<void> {
    if (job.settled || job.finalized) return;
    job.timed_out = true;
    job.error = `Timed out after ${job.timeout_seconds}s.`;
    await this.terminate(job, { timeout: true });
  }

  private async terminate(job: Job, options: { timeout?: boolean } = {}): Promise<void> {
    if (job.settled) return;
    const child = job.child;
    if (!child || hasExited(child)) {
      // Pre-spawn (start is still capturing dirty paths) or already exited:
      // wait for finalization, which the start path or close handler drives.
      await Promise.race([job.completion, delay(15000)]);
      return;
    }

    const canInterrupt = !job.standalone && job.session_id !== null;
    if (canInterrupt) {
      await this.cli.interruptSession(job.cwd, job.session_id!).catch(() => false);
    }
    await terminateProcessTree(child, {
      graceMs: canInterrupt ? 2500 : 0,
      forceImmediately: !canInterrupt,
      sendInterrupt: canInterrupt,
    });
    await Promise.race([job.completion, delay(15000)]);
    if (options.timeout && !job.settled) job.error = `Timed out after ${job.timeout_seconds}s.`;
  }

  async cancelJob(jobId: string): Promise<void> {
    const job = this.jobs.get(jobId);
    if (!job || job.settled) return;
    job.cancel_requested = true;
    await this.terminate(job);
  }

  async cancelJobs(jobIds: string[]): Promise<void> {
    await Promise.all([...new Set(jobIds)].map((id) => this.cancelJob(id)));
  }

  private async finalize(
    job: Job,
    code: number | null,
    signal: NodeJS.Signals | null
  ): Promise<void> {
    if (job.finalized) return;
    job.finalized = true;
    job.ended_at = Date.now();
    job.events_seen = job.accumulator.eventsSeen;
    job.last_activity = job.accumulator.lastActivity;
    job.exit_code = code;
    if (job.timeout_timer) clearTimeout(job.timeout_timer);
    if (job.worktree_timer) clearInterval(job.worktree_timer);
    job.timeout_timer = null;
    job.worktree_timer = null;

    // Terminal status is published only after output, the spilled log, and
    // the git summary are computed (status stays "running" meanwhile, and
    // snapshots/waiters gate on `settled`), so no caller can observe a
    // terminal job with missing result fields.
    let finalStatus: JobStatus = "failed";
    let finalError: string | null = null;
    try {
      if (job.worktree && !job.worktree_path) {
        try {
          job.worktree_path = await resolveNewWorktree(
            job.cwd,
            job.worktree_baseline,
            job.worktree_name ?? job.job_id
          );
        } catch {
          // leave null
        }
        if (job.worktree_path) job.worktree_baseline = [];
      }

      const accumulatorError = job.accumulator.errorMessage();
      if (job.timed_out) {
        finalStatus = "timed_out";
        finalError = `Timed out after ${job.timeout_seconds}s.`;
      } else if (job.cancel_requested) {
        finalStatus = "cancelled";
        finalError = null;
      } else if (job.spawn_error) {
        finalStatus = "failed";
        finalError = job.spawn_error;
      } else if (accumulatorError) {
        finalStatus = "failed";
        finalError = this.redactor.redact(accumulatorError);
      } else if (code !== 0) {
        finalStatus = "failed";
        const stderr = job.stderr.trim();
        finalError = stderr
          ? this.redactor.redact(stderr.slice(-4000))
          : signal
            ? `OpenCode terminated by signal ${signal}.`
            : `OpenCode exited with code ${code ?? "null"}.`;
      } else {
        finalStatus = "completed";
        finalError = null;
      }

      const fullOutput = this.redactor.redact(job.accumulator.outputText());
      job.accumulator.clearText();
      const outputBuffer = Buffer.from(fullOutput, "utf8");
      if (outputBuffer.length > this.config.maxOutputBytes) {
        job.truncated = true;
        job.log_path = await this.logs.write(job.job_id, fullOutput);
        job.output = utf8SlicePrefix(outputBuffer, this.config.maxOutputBytes).text;
      } else {
        job.truncated = false;
        job.log_path = null;
        job.output = fullOutput;
      }

      try {
        if (!job.read_only) {
          if (job.worktree) {
            job.git_summary = job.worktree_path ? await buildGitSummary(job.worktree_path, []) : null;
          } else {
            job.git_summary = await buildGitSummary(job.cwd, job.preexisting_dirty);
          }
        } else {
          job.git_summary = null;
        }
      } catch {
        job.git_summary = null;
      }
    } catch (error) {
      finalStatus = "failed";
      finalError = this.redactor.redact(error instanceof Error ? error.message : String(error));
    } finally {
      job.status = finalStatus;
      job.error = finalError;
      job.settled = true;
      job.stderr = "";
      this.releaseLocks(job);
      if (job.slot_held) {
        job.slot_held = false;
        this.releaseSlot();
      }
      this.evictExpired();
      job.resolve_completion();
    }
  }

  private evictExpired(): void {
    const now = Date.now();
    const finished = [...this.jobs.values()]
      .filter((job) => terminal(job.status))
      .sort((a, b) => (a.ended_at ?? a.started_at) - (b.ended_at ?? b.started_at));

    for (const job of finished) {
      if (now - (job.ended_at ?? job.started_at) > this.retentionMs) this.jobs.delete(job.job_id);
    }

    const remainingFinished = [...this.jobs.values()]
      .filter((job) => terminal(job.status))
      .sort((a, b) => (a.ended_at ?? a.started_at) - (b.ended_at ?? b.started_at));
    while (remainingFinished.length > this.maxRetainedJobs) {
      const oldest = remainingFinished.shift();
      if (oldest) this.jobs.delete(oldest.job_id);
    }
  }

  snapshot(job: Job): JobSnapshot {
    const settled = job.settled;
    return {
      status: job.status,
      job_id: job.job_id,
      session_id: job.session_id,
      cwd: job.cwd,
      model: job.model,
      agent: job.agent,
      worktree_name: job.worktree_name,
      worktree_path: job.worktree_path,
      duration_ms: (job.ended_at ?? Date.now()) - job.started_at,
      events_seen: job.events_seen,
      last_activity: job.last_activity,
      exit_code: job.exit_code,
      output: settled ? job.output : null,
      truncated: job.truncated,
      log_path: settled ? job.log_path : null,
      git_summary: settled ? job.git_summary : null,
      error: settled ? job.error : null,
    };
  }

  notFound(jobId: string): NotFoundJob {
    return { status: "not_found", job_id: jobId, error: `Unknown or evicted job_id: ${jobId}` };
  }

  getJob(jobId: string): Job | undefined {
    this.evictExpired();
    return this.jobs.get(jobId);
  }

  activeJobs(): Job[] {
    return [...this.jobs.values()].filter((job) => job.status === "running");
  }

  async waitForJob(
    jobId: string,
    waitSeconds: number,
    signal?: AbortSignal
  ): Promise<JobSnapshot | NotFoundJob> {
    const job = this.getJob(jobId);
    if (!job) return this.notFound(jobId);
    await this.waitUntil([job], "all", waitSeconds, signal);
    return this.snapshot(job);
  }

  async waitForJobs(
    jobIds: string[],
    waitSeconds: number,
    mode: "all" | "any",
    signal?: AbortSignal
  ): Promise<BatchResult> {
    const unique = [...new Set(jobIds)];
    const jobs = unique
      .map((id) => this.getJob(id))
      .filter((job): job is Job => job !== undefined);
    await this.waitUntil(jobs, mode, waitSeconds, signal);

    const entries: Array<JobSnapshot | NotFoundJob> = unique.map((id) => {
      const job = this.getJob(id);
      return job ? this.snapshot(job) : this.notFound(id);
    });
    const summary: BatchSummary = {
      completed: 0,
      failed: 0,
      cancelled: 0,
      timed_out: 0,
      running: 0,
      not_found: 0,
    };
    for (const entry of entries) {
      if (entry.status === "not_found") summary.not_found++;
      else summary[entry.status]++;
    }
    return {
      wait_mode: mode,
      summary,
      jobs: entries,
      still_running_ids: entries
        .filter((entry): entry is JobSnapshot => entry.status === "running")
        .map((entry) => entry.job_id),
    };
  }

  private async waitUntil(jobs: Job[], mode: "all" | "any", waitSeconds: number, signal?: AbortSignal): Promise<void> {
    if (jobs.length === 0) return;
    // Gate on `settled`, not bare terminal status: a job only counts as done
    // once its output, spilled log, and git summary are final.
    const done = () =>
      mode === "any"
        ? jobs.some((job) => job.settled)
        : jobs.every((job) => job.settled);

    if (done() || waitSeconds <= 0 || signal?.aborted) return;

    const deadline = Date.now() + waitSeconds * 1000;
    const abortPromise = signal
      ? new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else signal.addEventListener("abort", () => resolve(), { once: true });
        })
      : null;

    while (!done()) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const pending = jobs.filter((job) => !job.settled).map((job) => job.completion);
      if (pending.length === 0) break;
      const racers: Array<Promise<unknown>> = [...pending, delay(remaining)];
      if (abortPromise) racers.push(abortPromise);
      await Promise.race(racers);
      if (signal?.aborted) break;
    }
  }

  async readLog(jobId: string, offset: number, limit: number): Promise<LogSlice | NotFoundJob> {
    const job = this.getJob(jobId);
    if (!job) return this.notFound(jobId);

    if (job.log_path) {
      try {
        return await this.logs.readSlice(job.job_id, job.log_path, offset, limit);
      } catch {
        throw new ToolError(
          `Spilled log for ${jobId} is no longer readable: ${job.log_path}`,
          "The log may have been pruned. Use the job's truncated output or re-run the task."
        );
      }
    }

    if (job.status === "running") {
      throw new ToolError(
        `Job ${jobId} is still running and has not spilled a log.`,
        "Wait for the job to finish with opencode_job, then call read_log again."
      );
    }

    return this.logs.storedSlice(jobId, job.output ?? "", offset, limit);
  }

  list(): ListResult {
    this.evictExpired();
    const jobs = [...this.jobs.values()]
      .sort((a, b) => b.started_at - a.started_at)
      .map((job) => ({
        job_id: job.job_id,
        status: job.status,
        cwd: job.cwd,
        model: job.model,
        agent: job.agent,
        session_id: job.session_id,
        worktree_name: job.worktree_name,
        worktree_path: job.worktree_path,
        read_only: job.read_only,
        started_at: job.started_at,
        duration_ms: (job.ended_at ?? Date.now()) - job.started_at,
        last_activity: job.last_activity,
        events_seen: job.events_seen,
        exit_code: job.exit_code,
        truncated: job.truncated,
        log_path: job.log_path,
      }));
    return {
      active_slots: this.activeSlots,
      max_concurrent: this.config.maxConcurrent,
      jobs,
    };
  }

  async shutdown(): Promise<void> {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    await Promise.allSettled(this.activeJobs().map((job) => {
      job.cancel_requested = true;
      return this.terminate(job);
    }));
  }
}
