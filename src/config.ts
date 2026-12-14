import os from "node:os";
import path from "node:path";

export interface AppConfig {
  maxOutputBytes: number;
  maxConcurrent: number;
  maxWaitSeconds: number;
  defaultWaitSeconds: number;
  defaultTimeoutSeconds: number;
  hardMaxTimeoutSeconds: number;
  standalone: boolean;
  archived: boolean;
  defaultModel: string | null;
  readonlyAgents: string[];
  jobsDir: string;
  cacheRoot: string;
  env: NodeJS.ProcessEnv;
}

function intEnv(env: NodeJS.ProcessEnv, key: string, fallback: number, min: number, max: number): number {
  const raw = env[key];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function boolEnv(env: NodeJS.ProcessEnv, key: string): boolean {
  const raw = env[key];
  if (raw === undefined) return false;
  return ["1", "true", "yes", "on"].includes(raw.trim().toLowerCase());
}

export function cacheRootForEnv(env: NodeJS.ProcessEnv): string {
  if (process.platform === "win32") {
    const localAppData = env.LOCALAPPDATA && env.LOCALAPPDATA.trim() !== ""
      ? env.LOCALAPPDATA
      : path.join(os.homedir(), "AppData", "Local");
    return path.join(localAppData, "opencode-worker");
  }
  const xdg = env.XDG_CACHE_HOME && env.XDG_CACHE_HOME.trim() !== ""
    ? env.XDG_CACHE_HOME
    : path.join(os.homedir(), ".cache");
  return path.join(xdg, "opencode-worker");
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const cacheRoot = cacheRootForEnv(env);
  const readonlyAgents = (env.OPENCODE_MCP_READONLY_AGENTS ?? "")
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);

  const defaultModel = env.OPENCODE_MCP_DEFAULT_MODEL?.trim();

  return {
    maxOutputBytes: intEnv(env, "OPENCODE_MCP_MAX_OUTPUT_BYTES", 16384, 1024, 65536),
    maxConcurrent: intEnv(env, "OPENCODE_MCP_MAX_CONCURRENT", 3, 1, 5),
    maxWaitSeconds: 150,
    defaultWaitSeconds: 120,
    defaultTimeoutSeconds: 300,
    hardMaxTimeoutSeconds: 900,
    standalone: boolEnv(env, "OPENCODE_MCP_STANDALONE"),
    archived: boolEnv(env, "OPENCODE_MCP_ARCHIVED"),
    defaultModel: defaultModel && defaultModel.length > 0 ? defaultModel : null,
    readonlyAgents,
    jobsDir: path.join(cacheRoot, "jobs"),
    cacheRoot,
    env,
  };
}
