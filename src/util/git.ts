import path from "node:path";
import type { GitSummary } from "../types.js";
import { canonicalizeExistingDir, keyForNativePath, pathKey } from "./paths.js";
import { runUtility } from "./process.js";

export interface WorktreeEntry {
  path: string;
  key: string;
  branch: string | null;
  head: string | null;
  is_main: boolean;
}

async function git(
  cwd: string,
  args: string[],
  timeoutMs = 10000
): Promise<{ ok: boolean; stdout: string; stderr: string; code: number | null }> {
  const result = await runUtility("git", ["-C", cwd, ...args], { timeoutMs });
  return {
    ok: result.code === 0 && !result.timedOut,
    stdout: result.stdout,
    stderr: result.stderr,
    code: result.code,
  };
}

export async function getRepoRoot(cwd: string): Promise<string | null> {
  const result = await git(cwd, ["rev-parse", "--show-toplevel"]);
  if (!result.ok) return null;
  const raw = result.stdout.trim();
  if (!raw) return null;
  try {
    return canonicalizeExistingDir(raw, "git root").path;
  } catch {
    return null;
  }
}

export async function listWorktrees(cwd: string): Promise<WorktreeEntry[]> {
  const result = await git(cwd, ["worktree", "list", "--porcelain"]);
  if (!result.ok || !result.stdout.trim()) return [];
  const entries: WorktreeEntry[] = [];
  const blocks = result.stdout.replace(/\r\n/g, "\n").trim().split(/\n\s*\n/);
  let index = 0;
  for (const block of blocks) {
    const entry: WorktreeEntry = {
      path: "",
      key: "",
      branch: null,
      head: null,
      is_main: index === 0,
    };
    for (const line of block.split("\n")) {
      if (line.startsWith("worktree ")) {
        const raw = line.slice("worktree ".length).trim();
        try {
          const resolved = canonicalizeExistingDir(raw, "worktree");
          entry.path = resolved.path;
          entry.key = resolved.key;
        } catch {
          entry.path = path.resolve(raw);
          entry.key = keyForNativePath(entry.path);
        }
      } else if (line.startsWith("HEAD ")) {
        entry.head = line.slice("HEAD ".length).trim();
      } else if (line.startsWith("branch ")) {
        const ref = line.slice("branch ".length).trim();
        entry.branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
      }
    }
    if (entry.path) {
      entries.push(entry);
      index++;
    }
  }
  return entries;
}

export async function worktreePaths(cwd: string): Promise<{ repoRoot: string | null; paths: string[]; keys: string[]; entries: WorktreeEntry[] }> {
  const repoRoot = await getRepoRoot(cwd);
  if (!repoRoot) return { repoRoot: null, paths: [], keys: [], entries: [] };
  const entries = await listWorktrees(cwd);
  const paths = entries.map((entry) => entry.path);
  const keys = entries.map((entry) => entry.key);
  if (!keys.includes(pathKey(repoRoot))) {
    paths.unshift(repoRoot);
    keys.unshift(pathKey(repoRoot));
  }
  return { repoRoot, paths, keys, entries };
}

export async function currentBranch(cwd: string): Promise<string | null> {
  const result = await git(cwd, ["branch", "--show-current"]);
  if (!result.ok) return null;
  const branch = result.stdout.trim();
  return branch.length > 0 ? branch : null;
}

/**
 * Parse `git status --porcelain=v1 -z` into a list of relative paths.
 */
export function parseStatusZ(output: string): string[] {
  const tokens = output.split("\0");
  const paths: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token || token.length < 4) continue;
    const code = token.slice(0, 2);
    const filePath = token.slice(3);
    if (filePath) paths.push(filePath);
    if (code.includes("R") || code.includes("C")) {
      i++; // original path follows
    }
  }
  return paths;
}

export async function dirtyPaths(cwd: string): Promise<string[]> {
  const result = await git(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  if (!result.ok) return [];
  return parseStatusZ(result.stdout);
}

export async function buildGitSummary(
  workdir: string,
  preexisting: string[]
): Promise<GitSummary | null> {
  const branch = await currentBranch(workdir);
  const dirty = await dirtyPaths(workdir);
  const preexistingSet = new Set(preexisting);
  const changed = dirty.filter((entry) => !preexistingSet.has(entry));

  let diffStat: string | null;
  const diff = await git(workdir, ["diff", "--stat", "HEAD"]);
  if (diff.ok) {
    diffStat = diff.stdout.trim() || null;
  } else {
    const unstaged = await git(workdir, ["diff", "--stat"]);
    const staged = await git(workdir, ["diff", "--cached", "--stat"]);
    const combined = [staged.stdout.trim(), unstaged.stdout.trim()].filter(Boolean).join("\n");
    diffStat = combined || null;
  }

  return {
    branch,
    preexisting_dirty: preexisting,
    changed_files: changed,
    diff_stat: diffStat,
  };
}

export async function resolveNewWorktree(
  cwd: string,
  baselinePaths: string[],
  requestedName: string
): Promise<string | null> {
  const entries = await listWorktrees(cwd);
  const baseline = new Set(baselinePaths.map((entry) => pathKey(entry)));
  const added = entries.filter((entry) => !baseline.has(entry.key));
  const named = added.find(
    (entry) => path.basename(entry.path).toLowerCase() === requestedName.toLowerCase()
  );
  if (named) return named.path;
  return added.length === 1 ? added[0]!.path : null;
}
