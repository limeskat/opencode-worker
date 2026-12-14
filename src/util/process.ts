import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";

export function spawnProcess(command: string, args: string[], options: SpawnOptions): ChildProcess {
  return spawn(command, args, {
    windowsHide: true,
    ...options,
  });
}

export function hasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

export function waitForChildExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (hasExited(child)) return Promise.resolve(true);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off("close", onClose);
      child.off("exit", onExit);
      resolve(value);
    };
    const onClose = () => finish(true);
    const onExit = () => finish(true);
    const timer = setTimeout(() => finish(hasExited(child)), Math.max(0, timeoutMs));
    timer.unref?.();
    child.once("close", onClose);
    child.once("exit", onExit);
  });
}

async function runTaskkill(pid: number, force: boolean): Promise<void> {
  const args = ["/PID", String(pid), "/T"];
  if (force) args.push("/F");
  await new Promise<void>((resolve) => {
    const killer = spawn("taskkill", args, {
      stdio: "ignore",
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      try {
        killer.kill();
      } catch {
        // ignore
      }
      resolve();
    }, 5000);
    timer.unref?.();
    killer.once("error", () => {
      clearTimeout(timer);
      resolve();
    });
    killer.once("close", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function signalPosixGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // already gone
    }
  }
}

async function hardKill(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (process.platform === "win32") {
    if (pid !== undefined) await runTaskkill(pid, true);
    else {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
  } else {
    signalPosixGroup(pid, "SIGKILL");
  }
  await waitForChildExit(child, 2500);
}

/**
 * Terminate a worker process and its descendants.
 *
 * POSIX: SIGINT to the process group, wait up to graceMs, then SIGKILL the group.
 * Windows: taskkill /T (graceful request), wait up to graceMs, then taskkill /T /F.
 */
export async function terminateProcessTree(
  child: ChildProcess,
  options: { graceMs?: number; forceImmediately?: boolean; sendInterrupt?: boolean } = {}
): Promise<void> {
  const { graceMs = 2500, forceImmediately = false, sendInterrupt = true } = options;
  if (hasExited(child)) return;

  if (forceImmediately) {
    await hardKill(child);
    return;
  }

  const pid = child.pid;
  if (process.platform === "win32") {
    if (pid !== undefined) {
      await runTaskkill(pid, false);
    } else if (sendInterrupt) {
      try {
        child.kill();
      } catch {
        // ignore
      }
    }
  } else if (sendInterrupt) {
    signalPosixGroup(pid, "SIGINT");
  }

  if (await waitForChildExit(child, graceMs)) return;
  await hardKill(child);
}

export async function runUtility(
  command: string,
  args: string[],
  options: { timeoutMs?: number; cwd?: string; env?: NodeJS.ProcessEnv } = {}
): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  const { timeoutMs = 10000, cwd, env } = options;
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd,
      env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      void hardKill(child);
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => err.push(chunk));
    child.once("error", (error) => {
      clearTimeout(timer);
      resolve({ code: null, stdout: Buffer.concat(out).toString("utf8"), stderr: `${err.length ? Buffer.concat(err).toString("utf8") : ""}${error.message}`, timedOut });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({
        code,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
        timedOut,
      });
    });
  });
}
