import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ToolError } from "../errors.js";
import { expandedHome } from "../util/paths.js";

export interface ResolvedBinary {
  command: string;
  argsPrefix: string[];
  displayPath: string;
  source: string;
  versionDir: string | null;
  isNative: boolean;
}

export interface DesktopInstall {
  version: string;
  binPath: string;
  versionDir: string;
}

function fileExists(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function canExecute(candidate: string): boolean {
  try {
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function pathDirs(env: NodeJS.ProcessEnv): string[] {
  const raw = env.PATH ?? env.Path ?? "";
  return raw
    .split(path.delimiter)
    .map((entry) => entry.trim().replace(/^"(.*)"$/, "$1"))
    .filter(Boolean);
}

function fromNodeScript(scriptPath: string, source: string, versionDir: string | null = null): ResolvedBinary {
  return {
    command: process.execPath,
    argsPrefix: [scriptPath],
    displayPath: scriptPath,
    source,
    versionDir,
    isNative: false,
  };
}

function fromNative(binPath: string, source: string, versionDir: string | null = null): ResolvedBinary {
  return {
    command: binPath,
    argsPrefix: [],
    displayPath: binPath,
    source,
    versionDir,
    isNative: true,
  };
}

function resolveDp0(value: string, shimDir: string): string {
  const nextIsSeparator = (input: string, token: string) => {
    const index = input.toUpperCase().indexOf(token.toUpperCase());
    if (index < 0) return false;
    const next = input[index + token.length];
    return next === "\\" || next === "/";
  };
  let result = value;
  result = nextIsSeparator(result, "%~dp0")
    ? result.replace(/%~dp0/gi, shimDir)
    : result.replace(/%~dp0/gi, `${shimDir}${path.sep}`);
  result = nextIsSeparator(result, "%dp0%")
    ? result.replace(/%dp0%/gi, shimDir)
    : result.replace(/%dp0%/gi, `${shimDir}${path.sep}`);
  return path.normalize(result.replace(/\\/g, path.sep));
}

/**
 * Unwrap a Windows .cmd/.bat shim into a native executable or a Node entrypoint.
 * This avoids shell:true and its quoting / 8191-character command-line hazards.
 */
export function unwrapWindowsShim(shimPath: string): ResolvedBinary | null {
  let text: string;
  try {
    text = fs.readFileSync(shimPath, "utf8");
  } catch {
    return null;
  }
  const shimDir = path.dirname(shimPath);

  const quoted = [...text.matchAll(/"([^"\r\n]+)"/g)].map((match) => match[1]!);
  const resolveCandidate = (raw: string) => {
    const expanded = /%~dp0|%dp0%/i.test(raw) ? resolveDp0(raw, shimDir) : raw;
    return path.isAbsolute(expanded) && fileExists(expanded) ? expanded : null;
  };

  // Prefer a Node entrypoint. npm/pnpm shims point at an extensionless
  // executable script (with a node shebang) or a .js/.mjs/.cjs file.
  for (const raw of quoted) {
    const resolved = resolveCandidate(raw);
    if (!resolved) continue;
    const ext = path.extname(resolved).toLowerCase();
    if (ext === ".js" || ext === ".mjs" || ext === ".cjs") {
      return fromNodeScript(resolved, `windows shim ${shimPath}`);
    }
    if (ext === "" && path.basename(resolved).toLowerCase() !== "node") {
      try {
        const head = fs.readFileSync(resolved, "utf8").slice(0, 200);
        if (/^#!.*\bnode\b/.test(head)) {
          return fromNodeScript(resolved, `windows shim ${shimPath}`);
        }
      } catch {
        // ignore
      }
    }
  }

  // Fall back to a direct .exe reference that is not node.exe itself.
  for (const raw of quoted) {
    const resolved = resolveCandidate(raw);
    if (
      resolved &&
      path.extname(resolved).toLowerCase() === ".exe" &&
      path.basename(resolved).toLowerCase() !== "node.exe"
    ) {
      return fromNative(resolved, `windows shim ${shimPath}`);
    }
  }

  return null;
}

function parseSemver(value: string): number[] | null {
  const match = value.match(/(\d+)\.(\d+)\.(\d+)/);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareSemver(a: string, b: string): number {
  const left = parseSemver(a) ?? [0, 0, 0];
  const right = parseSemver(b) ?? [0, 0, 0];
  for (let i = 0; i < 3; i++) {
    if (left[i]! !== right[i]!) return left[i]! - right[i]!;
  }
  return 0;
}

export function installedDesktopInstalls(env: NodeJS.ProcessEnv): DesktopInstall[] {
  const candidates: string[] = [];
  if (env.APPDATA) candidates.push(path.join(env.APPDATA, "ai.opencode.desktop", "cli"));
  if (env.LOCALAPPDATA) {
    candidates.push(path.join(env.LOCALAPPDATA, "Programs", "ai.opencode.desktop", "cli"));
  }

  const installs: DesktopInstall[] = [];
  for (const base of candidates) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(base, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const versionDir = path.join(base, entry.name);
      for (const name of ["opencode-cli.exe", "opencode.exe"]) {
        const binPath = path.join(versionDir, name);
        if (fileExists(binPath)) {
          installs.push({ version: entry.name, binPath, versionDir });
          break;
        }
      }
    }
  }
  return installs.sort((a, b) => compareSemver(b.version, a.version));
}

function localAppDataCandidates(env: NodeJS.ProcessEnv): string[] {
  if (!env.LOCALAPPDATA) return [];
  const base = path.join(env.LOCALAPPDATA, "Programs", "ai.opencode.desktop");
  return [
    path.join(base, "resources", "opencode-cli.exe"),
    path.join(base, "resources", "opencode.exe"),
    path.join(base, "opencode-cli.exe"),
    path.join(base, "opencode.exe"),
  ];
}

export function resolveOpencodeBinary(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): ResolvedBinary {
  const override = env.OPENCODE_BIN?.trim().replace(/^"(.*)"$/, "$1");
  if (override) {
    const candidate = path.resolve(expandedHome(override, env));
    if (!fileExists(candidate)) {
      throw new ToolError(
        `OPENCODE_BIN does not point to an existing file: ${candidate}`,
        "Set OPENCODE_BIN to the opencode-cli executable (for example %APPDATA%\\ai.opencode.desktop\\cli\\<version>\\opencode-cli.exe)."
      );
    }
    const ext = path.extname(candidate).toLowerCase();
    if (ext === ".js" || ext === ".mjs" || ext === ".cjs") {
      return fromNodeScript(candidate, "OPENCODE_BIN");
    }
    if (platform === "win32" && (ext === ".cmd" || ext === ".bat")) {
      const unwrapped = unwrapWindowsShim(candidate);
      if (!unwrapped) {
        throw new ToolError(
          `Could not unwrap the Windows shim at ${candidate}.`,
          "Point OPENCODE_BIN directly at opencode-cli.exe or a .js entrypoint instead of a .cmd/.bat shim."
        );
      }
      return unwrapped;
    }
    return fromNative(candidate, "OPENCODE_BIN");
  }

  // Native executables on PATH.
  const pathNames = platform === "win32"
    ? ["opencode.exe", "opencode-cli.exe"]
    : ["opencode", "opencode-cli"];
  for (const dir of pathDirs(env)) {
    for (const name of pathNames) {
      const candidate = path.join(dir, name);
      if (fileExists(candidate) && (platform === "win32" || canExecute(candidate))) {
        return fromNative(candidate, "PATH");
      }
    }
  }

  if (platform === "win32") {
    const installs = installedDesktopInstalls(env);
    if (installs.length > 0) {
      const best = installs[0]!;
      return fromNative(best.binPath, "OpenCode Desktop install", best.versionDir);
    }
    for (const candidate of localAppDataCandidates(env)) {
      if (fileExists(candidate)) {
        return fromNative(candidate, "OpenCode Desktop program files");
      }
    }
  } else {
    const home = env.HOME ?? os.homedir();
    for (const candidate of [
      path.join(home, ".opencode", "bin", "opencode"),
      path.join(home, ".local", "bin", "opencode"),
    ]) {
      if (fileExists(candidate) && canExecute(candidate)) {
        return fromNative(candidate, "user install");
      }
    }
  }

  if (platform === "win32") {
    for (const dir of pathDirs(env)) {
      for (const name of ["opencode.cmd", "opencode-cli.cmd", "opencode.bat", "opencode-cli.bat"]) {
        const shim = path.join(dir, name);
        if (!fileExists(shim)) continue;
        const unwrapped = unwrapWindowsShim(shim);
        if (unwrapped) return unwrapped;
      }
    }
  }

  throw new ToolError(
    "Could not find an OpenCode CLI executable.",
    platform === "win32"
      ? "Set OPENCODE_BIN to %APPDATA%\\ai.opencode.desktop\\cli\\<version>\\opencode-cli.exe, or install OpenCode so opencode.exe is on PATH."
      : "Install OpenCode or set OPENCODE_BIN to the opencode executable path."
  );
}

export function parseCliVersion(output: string): string | null {
  const match = output.match(/(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/);
  return match ? match[1]! : null;
}
