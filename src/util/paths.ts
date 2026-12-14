import fs from "node:fs";
import path from "node:path";
import { ToolError } from "../errors.js";

export const IS_WINDOWS = process.platform === "win32";

export interface ResolvedPath {
  /** Real path with native separators and no trailing separator. */
  path: string;
  /** Comparison key: forward slashes, lowercased on Windows. */
  key: string;
}

function stripLongPathPrefix(value: string): string {
  if (!IS_WINDOWS) return value;
  if (value.startsWith("\\\\?\\UNC\\")) return `\\\\${value.slice(8)}`;
  if (value.startsWith("\\\\?\\")) return value.slice(4);
  return value;
}

export function normalizeNative(input: string): string {
  const resolved = path.resolve(input);
  const root = path.parse(resolved).root;
  if (resolved.length > root.length) {
    return resolved.replace(/[\\/]+$/, "");
  }
  return resolved;
}

export function pathKey(input: string): string {
  let key = normalizeNative(input).replace(/\\/g, "/");
  if (IS_WINDOWS) key = key.toLowerCase();
  return key;
}

export function keyForNativePath(input: string): string {
  let value = stripLongPathPrefix(input);
  value = value.replace(/\\/g, "/");
  if (IS_WINDOWS) value = value.toLowerCase();
  return value;
}

function realPath(input: string): string {
  const real = fs.realpathSync.native(input);
  return normalizeNative(stripLongPathPrefix(real));
}

export function canonicalizeExistingDir(input: string, label = "cwd"): ResolvedPath {
  if (typeof input !== "string" || input.trim() === "") {
    throw new ToolError(
      `${label} is required and must be a non-empty absolute directory path.`,
      "Pass the active project's canonical root path explicitly. This server never falls back to process.cwd()."
    );
  }
  if (input.includes("\0")) {
    throw new ToolError(`${label} contains a NUL byte.`, "Pass a normal filesystem path.");
  }
  if (!path.isAbsolute(input)) {
    throw new ToolError(
      `${label} must be an absolute path: ${input}`,
      "Pass the canonical absolute project path explicitly. This server never resolves a relative cwd against process.cwd()."
    );
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(input);
  } catch {
    throw new ToolError(
      `${label} does not exist: ${input}`,
      "Create the directory first or pass an existing workspace directory."
    );
  }
  if (!stat.isDirectory()) {
    throw new ToolError(`${label} is not a directory: ${input}`, "Pass an existing directory path.");
  }
  const real = realPath(input);
  return { path: real, key: keyForNativePath(real) };
}

export function canonicalizeExistingFile(input: string, label = "file", baseDir?: string): ResolvedPath {
  if (typeof input !== "string" || input.trim() === "") {
    throw new ToolError(`${label} must be a non-empty path.`, "Pass an existing file path.");
  }
  if (input.includes("\0")) {
    throw new ToolError(`${label} contains a NUL byte.`, "Pass a normal filesystem path.");
  }
  let candidate = input;
  if (!path.isAbsolute(candidate)) {
    if (!baseDir) {
      throw new ToolError(
        `${label} must be an absolute path: ${input}`,
        "Pass an absolute file path, or resolve relative files against the validated job cwd."
      );
    }
    candidate = path.resolve(baseDir, candidate);
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(candidate);
  } catch {
    throw new ToolError(`${label} does not exist: ${candidate}`, "Pass a file that exists inside the workspace cwd.");
  }
  if (!stat.isFile()) {
    throw new ToolError(`${label} is not a regular file: ${candidate}`, "Attach regular files only.");
  }
  const real = realPath(candidate);
  return { path: real, key: keyForNativePath(real) };
}

export function canonicalizeMaybe(input: string): ResolvedPath | null {
  try {
    return canonicalizeExistingDir(input);
  } catch {
    return null;
  }
}

export function isSameOrAncestor(ancestorKey: string, descendantKey: string): boolean {
  if (ancestorKey === descendantKey) return true;
  const prefix = ancestorKey.endsWith("/") ? ancestorKey : `${ancestorKey}/`;
  return descendantKey.startsWith(prefix);
}

export function pathsRelated(aKey: string, bKey: string): boolean {
  return isSameOrAncestor(aKey, bKey) || isSameOrAncestor(bKey, aKey);
}

export function relativeInside(parentNative: string, childNative: string): string | null {
  const relative = path.relative(parentNative, childNative);
  if (relative === "") return null;
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null;
  return relative;
}

export function expandedHome(input: string, env: NodeJS.ProcessEnv = process.env): string {
  if (input === "~") return env.HOME ?? env.USERPROFILE ?? input;
  if (input.startsWith("~/") || input.startsWith("~\\")) {
    const home = env.HOME ?? env.USERPROFILE;
    if (home) return path.join(home, input.slice(2));
  }
  return input;
}
