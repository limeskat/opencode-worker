import type { AppContext } from "../app.js";

export interface HealthResult {
  opencode_bin: string | null;
  cli_version: string | null;
  service_status: "running" | "stopped" | "unknown";
  service_url: string | null;
  version_mismatch_warning: string | null;
  active_slots: number;
  max_concurrent: number;
  paths: Record<string, string>;
  sqlite_recovery_enabled: boolean;
}

export async function healthTool(ctx: AppContext): Promise<HealthResult> {
  let binaryPath: string | null = null;
  let mismatch: string | null;
  let cliVersion: string | null = null;

  try {
    const binary = ctx.cli.binary(true);
    binaryPath = binary.displayPath;
    try {
      const version = await ctx.cli.version();
      cliVersion = version.version;
      mismatch = ctx.cli.versionMismatchWarning(cliVersion, binary);
    } catch (error) {
      mismatch = error instanceof Error ? error.message : String(error);
    }
  } catch (error) {
    mismatch = error instanceof Error ? error.message : String(error);
  }

  let serviceStatus: HealthResult["service_status"] = "unknown";
  let serviceUrl: string | null = null;
  if (binaryPath) {
    try {
      const status = await ctx.cli.serviceStatus();
      serviceStatus = status.running ? "running" : "stopped";
      serviceUrl = status.url;
      if (status.running) {
        const info = await ctx.cli.serviceInfo().catch(() => null);
        const serviceVersion = info?.version ?? null;
        if (cliVersion && serviceVersion && serviceVersion !== cliVersion) {
          mismatch = [
            mismatch,
            `Running OpenCode service reports version ${serviceVersion}, but the selected CLI reports ${cliVersion}.`,
          ]
            .filter(Boolean)
            .join(" ");
        }
      }
    } catch {
      serviceStatus = "stopped";
      serviceUrl = null;
    }
  }

  let paths: Record<string, string> = {};
  if (binaryPath) {
    try {
      paths = await ctx.cli.paths();
    } catch {
      paths = {};
    }
  }

  return {
    opencode_bin: binaryPath,
    cli_version: cliVersion,
    service_status: serviceStatus,
    service_url: serviceUrl,
    version_mismatch_warning: mismatch === null ? null : ctx.jobs.redactor.redact(mismatch),
    active_slots: ctx.jobs.activeCount,
    max_concurrent: ctx.jobs.maxConcurrent,
    paths,
    // OpenCode v2.5.1 exits promptly on turn completion, so the legacy
    // SQLite idle-hang recovery used with older CLI versions is not needed.
    sqlite_recovery_enabled: false,
  };
}
