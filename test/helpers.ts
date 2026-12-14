import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AppContext } from "../src/app.js";
import { createApp } from "../src/app.js";

export const fakeCliPath = fileURLToPath(new URL("./fake-cli.mjs", import.meta.url));

export interface TestWorkspace {
  root: string;
  stateDir: string;
  cacheDir: string;
  env: NodeJS.ProcessEnv;
  app: AppContext;
  cleanup: () => Promise<void>;
}

export function writeState(workspace: TestWorkspace, name: string, content: string): void {
  fs.writeFileSync(path.join(workspace.stateDir, name), content, "utf8");
}

export function writeStateJson(workspace: TestWorkspace, name: string, value: unknown): void {
  writeState(workspace, name, JSON.stringify(value));
}

export function readState(workspace: TestWorkspace, name: string): string {
  try {
    return fs.readFileSync(path.join(workspace.stateDir, name), "utf8");
  } catch {
    return "";
  }
}

export function readRuns(workspace: TestWorkspace): Array<Record<string, unknown>> {
  const raw = readState(workspace, "runs.jsonl");
  return raw
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

export function makeWorkspace(envOverrides: NodeJS.ProcessEnv = {}): TestWorkspace {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-worker-test-"));
  const stateDir = path.join(root, "state");
  const cacheDir = path.join(root, "cache");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(cacheDir, { recursive: true });

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    OPENCODE_BIN: fakeCliPath,
    FAKE_OPENCODE_STATE: stateDir,
    XDG_CACHE_HOME: cacheDir,
    LOCALAPPDATA: path.join(root, "localappdata"),
    OPENCODE_MCP_MAX_OUTPUT_BYTES: "16384",
    OPENCODE_MCP_MAX_CONCURRENT: "3",
    OPENCODE_MCP_STANDALONE: "",
    OPENCODE_MCP_ARCHIVED: "",
    OPENCODE_MCP_DEFAULT_MODEL: "",
    OPENCODE_MCP_READONLY_AGENTS: "",
    FAKE_OPENCODE_EVENT_DELAY_MS: "5",
    ...envOverrides,
  };

  const app = createApp(env);
  return {
    root,
    stateDir,
    cacheDir,
    env,
    app,
    cleanup: async () => {
      await app.jobs.shutdown();
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    },
  };
}

export function makeRepo(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  const run = (args: string[]) => {
    const result = spawnSync("git", args, { cwd: dir, encoding: "utf8", windowsHide: true });
    if (result.status !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
    }
  };
  run(["init", "-q"]);
  run(["config", "user.name", "MCP Test"]);
  run(["config", "user.email", "mcp-test@example.com"]);
  fs.writeFileSync(path.join(dir, "README.md"), "# test\n", "utf8");
  run(["add", "-A"]);
  run(["commit", "-qm", "init"]);
}

export function gitOutput(dir: string, args: string[]): string {
  const result = spawnSync("git", args, { cwd: dir, encoding: "utf8", windowsHide: true });
  if (result.status !== 0) return "";
  return result.stdout;
}

export async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 10000,
  intervalMs = 25
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
