import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { ToolError } from "../errors.js";
import { spawnProcess, terminateProcessTree } from "../util/process.js";
import {
  installedDesktopInstalls,
  parseCliVersion,
  resolveOpencodeBinary,
  type ResolvedBinary,
} from "./bin.js";

export interface CliResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
}

export interface ExecOptions {
  cwd?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
}

export interface SpawnRunOptions {
  cwd: string;
  input: string;
  onStdout: (chunk: Buffer) => void;
  onStderr: (chunk: Buffer) => void;
  onError: (error: Error) => void;
  onClose: (code: number | null, signal: NodeJS.Signals | null) => void;
}

export interface RunningCli {
  child: ChildProcess;
  pid: number | undefined;
}

export function stripBom(value: string): string {
  return value.charCodeAt(0) === 0xfeff ? value.slice(1) : value;
}

function snippet(value: string, max = 600): string {
  const trimmed = value.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed;
}

export class OpencodeCli {
  readonly env: NodeJS.ProcessEnv;
  private cachedBinary: ResolvedBinary | null = null;

  constructor(env: NodeJS.ProcessEnv = process.env) {
    this.env = env;
  }

  binary(refresh = false): ResolvedBinary {
    if (refresh || !this.cachedBinary) {
      this.cachedBinary = resolveOpencodeBinary(this.env);
    }
    return this.cachedBinary;
  }

  displayPath(): string | null {
    try {
      return this.binary().displayPath;
    } catch {
      return null;
    }
  }

  async exec(args: string[], options: ExecOptions = {}): Promise<CliResult> {
    const binary = this.binary();
    const started = Date.now();
    const timeoutMs = options.timeoutMs ?? 10000;
    const env = options.env ?? this.env;

    return new Promise<CliResult>((resolve) => {
      let timedOut = false;
      let settled = false;
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let child: ChildProcess;

      const finish = (result: Omit<CliResult, "durationMs">) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        resolve({ ...result, durationMs: Date.now() - started });
      };

      const onAbort = () => {
        void terminateProcessTree(child, { graceMs: 500, sendInterrupt: false });
      };

      const timer = setTimeout(() => {
        timedOut = true;
        void terminateProcessTree(child, { graceMs: 500, forceImmediately: true });
      }, timeoutMs);
      timer.unref?.();

      try {
        child = spawnProcess(binary.command, [...binary.argsPrefix, ...args], {
          cwd: options.cwd,
          env,
          stdio: ["ignore", "pipe", "pipe"],
          detached: process.platform !== "win32",
        });
      } catch (error) {
        finish({ code: null, signal: null, stdout: "", stderr: error instanceof Error ? error.message : String(error), timedOut: false });
        return;
      }

      child.stdout?.on("data", (chunk: Buffer) => out.push(chunk));
      child.stderr?.on("data", (chunk: Buffer) => err.push(chunk));
      child.once("error", (error) => {
        finish({ code: null, signal: null, stdout: Buffer.concat(out).toString("utf8"), stderr: `${Buffer.concat(err).toString("utf8")}${error.message}`, timedOut });
      });
      child.once("close", (code, signal) => {
        finish({
          code,
          signal,
          stdout: Buffer.concat(out).toString("utf8"),
          stderr: Buffer.concat(err).toString("utf8"),
          timedOut,
        });
      });

      if (options.signal) {
        if (options.signal.aborted) onAbort();
        else options.signal.addEventListener("abort", onAbort, { once: true });
      }
    });
  }

  spawnRun(args: string[], options: SpawnRunOptions): RunningCli {
    const binary = this.binary();
    const child = spawnProcess(binary.command, [...binary.argsPrefix, ...args], {
      cwd: options.cwd,
      env: this.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });

    child.stdout?.on("data", options.onStdout);
    child.stderr?.on("data", options.onStderr);
    child.once("error", options.onError);
    child.once("close", (code, signal) => options.onClose(code, signal));
    child.stdin?.on("error", () => {
      // EPIPE is expected when the CLI rejects flags/model/session and exits
      // before consuming the prompt. The close handler reports the real error.
    });
    child.stdin?.end(options.input);

    return { child, pid: child.pid };
  }

  parseJson<T>(result: CliResult, context: string): T {
    if (result.timedOut) {
      throw new ToolError(`${context} timed out after ${result.durationMs}ms.`, "Retry or check the OpenCode background service.");
    }
    if (result.code !== 0) {
      throw new ToolError(
        `${context} failed (exit ${result.code ?? "null"}): ${snippet(result.stderr || result.stdout) || "no output"}`,
        "Run `opencode service status` and verify the CLI version with `opencode --version`."
      );
    }
    const text = stripBom(result.stdout).trim();
    if (!text) {
      throw new ToolError(`${context} returned no output.`, "Check the OpenCode background service and CLI version.");
    }
    try {
      return JSON.parse(text) as T;
    } catch (error) {
      throw new ToolError(
        `${context} returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
        `Output started with: ${snippet(text, 200)}`
      );
    }
  }

  async version(): Promise<{ raw: string; version: string | null }> {
    const result = await this.exec(["--version"], { timeoutMs: 10000 });
    if (result.code !== 0) {
      throw new ToolError(
        `Failed to read the OpenCode version: ${snippet(result.stderr || result.stdout) || "no output"}`,
        "Verify the resolved OPENCODE_BIN path."
      );
    }
    const raw = result.stdout.trim();
    return { raw, version: parseCliVersion(raw) };
  }

  async serviceStatus(): Promise<{ running: boolean; url: string | null; raw: string; error: string | null }> {
    const result = await this.exec(["service", "status"], { timeoutMs: 8000 });
    const raw = result.stdout.trim();
    const match = raw.match(/https?:\/\/[^\s]+/);
    if (result.code === 0 && match) {
      return { running: true, url: match[0], raw, error: null };
    }
    return {
      running: false,
      url: null,
      raw,
      error: result.code !== 0 ? snippet(result.stderr || result.stdout) || null : null,
    };
  }

  async paths(): Promise<Record<string, string>> {
    const result = await this.exec(["debug", "paths"], { timeoutMs: 10000 });
    if (result.code !== 0) return {};
    const paths: Record<string, string> = {};
    for (const line of result.stdout.split(/\r?\n/)) {
      const match = line.match(/^(\S+)\s+(.+)$/);
      if (match) paths[match[1]!] = match[2]!.trim();
    }
    return paths;
  }

  async models(): Promise<string[]> {
    const result = await this.exec(["models"], { timeoutMs: 20000 });
    if (result.code !== 0) {
      throw new ToolError(
        `Failed to list models: ${snippet(result.stderr || result.stdout) || "no output"}`,
        "Check the OpenCode CLI installation and authentication."
      );
    }
    return stripBom(result.stdout)
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  }

  async agentRecords(): Promise<AgentRecord[]> {
    const result = await this.exec(["debug", "agents"], { timeoutMs: 20000 });
    const parsed = this.parseJson<unknown>(result, "opencode debug agents");
    if (Array.isArray(parsed)) return parsed as AgentRecord[];
    if (parsed && typeof parsed === "object" && Array.isArray((parsed as { data?: unknown }).data)) {
      return (parsed as { data: AgentRecord[] }).data;
    }
    throw new ToolError("Unexpected `opencode debug agents` payload.", "Check the OpenCode CLI version (2.5.1+).");
  }

  async sessionList(cwd: string, standalone = false): Promise<SessionListRecord[]> {
    const args = ["session", "list", "--format", "json", "--max-count", "100"];
    if (standalone) args.push("--standalone");
    const result = await this.exec(args, { cwd, timeoutMs: 20000 });
    const parsed = this.parseJson<unknown>(result, "opencode session list");
    if (Array.isArray(parsed)) return parsed as SessionListRecord[];
    throw new ToolError("Unexpected `opencode session list` payload.", "Check the OpenCode CLI version (2.5.1+).");
  }

  async apiSessionPage(cwd: string, cursor?: string): Promise<SessionApiPage> {
    const apiPath = cursor ? `/api/session?cursor=${encodeURIComponent(cursor)}` : "/api/session";
    const result = await this.exec(["api", "GET", apiPath], { cwd, timeoutMs: 15000 });
    return this.parseJson<SessionApiPage>(result, "opencode api GET /api/session");
  }

  async serviceInfo(): Promise<{ version: string | null; raw: Record<string, unknown> } | null> {
    const result = await this.exec(["api", "GET", "/api/info"], { timeoutMs: 5000 });
    if (result.code !== 0 || result.timedOut) return null;
    try {
      const parsed = JSON.parse(stripBom(result.stdout)) as Record<string, unknown>;
      const version = typeof parsed.version === "string" ? parsed.version : null;
      return { version, raw: parsed };
    } catch {
      return null;
    }
  }

  async interruptSession(cwd: string, sessionId: string): Promise<boolean> {
    const result = await this.exec(
      ["api", "POST", `/api/session/${encodeURIComponent(sessionId)}/interrupt`],
      { cwd, timeoutMs: 3000 }
    );
    if (result.code !== 0 || result.timedOut) return false;
    try {
      const parsed = JSON.parse(stripBom(result.stdout)) as { interrupted?: boolean };
      return parsed.interrupted === true;
    } catch {
      return true;
    }
  }

  versionMismatchWarning(cliVersion: string | null, binary = this.binary()): string | null {
    if (!cliVersion) return null;
    const installs = installedDesktopInstalls(this.env);
    if (installs.length === 0) return null;
    const highest = installs[0]!;
    const selected = binary.versionDir;
    if (selected) {
      const selectedVersion = path.basename(selected).match(/(\d+\.\d+\.\d+)/)?.[1] ?? null;
      if (selectedVersion && selectedVersion !== cliVersion) {
        return `Selected CLI at ${selected} reports version ${cliVersion}, but its install directory is ${selectedVersion}.`;
      }
    }
    if (highest.version.match(/(\d+\.\d+\.\d+)/)?.[1] !== cliVersion) {
      return `Running CLI reports ${cliVersion}, but the newest installed OpenCode Desktop CLI is ${highest.version}.`;
    }
    return null;
  }
}

export interface AgentPermission {
  action?: string;
  resource?: string;
  effect?: string;
}

export interface AgentRecord {
  id: string;
  name?: string;
  description?: string;
  mode?: string;
  hidden?: boolean;
  permissions?: AgentPermission[];
  permission?: AgentPermission[];
}

export interface SessionListRecord {
  id: string;
  title?: string;
  updated?: number;
  created?: number;
  projectId?: string;
  directory?: string;
}

export interface SessionApiRecord {
  id: string;
  title?: string;
  agent?: string;
  model?: { id?: string; providerID?: string; variant?: string };
  outcome?: string;
  time?: { created?: number; updated?: number; busy?: number; idle?: number };
  location?: { directory?: string };
  directory?: string;
  fork?: unknown;
}

export interface SessionApiPage {
  data?: SessionApiRecord[];
  cursor?: { previous?: string | null; next?: string | null } | null;
}

export function fileExists(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}
