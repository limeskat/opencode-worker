import type { AppContext } from "../app.js";
import { ToolError } from "../errors.js";
import type { BatchResult, JobSnapshot, LogSlice, NotFoundJob } from "../types.js";

export interface JobToolInput {
  job_id?: string;
  job_ids?: string[];
  wait_mode?: "all" | "any";
  wait_seconds?: number;
  cancel?: boolean;
  list?: boolean;
  read_log?: boolean;
  log_offset?: number;
  log_limit?: number;
}

export type JobToolResult =
  | BatchResult
  | JobSnapshot
  | NotFoundJob
  | LogSlice
  | ReturnType<AppContext["jobs"]["list"]>;

export async function jobTool(
  ctx: AppContext,
  input: JobToolInput,
  signal?: AbortSignal
): Promise<JobToolResult> {
  const hasSingle = typeof input.job_id === "string" && input.job_id.length > 0;
  const hasMany = Array.isArray(input.job_ids) && input.job_ids.length > 0;

  if (input.list) {
    if (hasSingle || hasMany || input.cancel || input.read_log) {
      throw new ToolError(
        "list cannot be combined with job_id, job_ids, cancel, or read_log.",
        "Call opencode_job({ list: true }) on its own."
      );
    }
    return ctx.jobs.list();
  }

  if (input.read_log) {
    if (!hasSingle || hasMany || input.cancel) {
      throw new ToolError(
        "read_log requires exactly one job_id and cannot be combined with job_ids or cancel.",
        "Call opencode_job({ job_id, read_log: true, log_offset, log_limit })."
      );
    }
    const offset = input.log_offset ?? 0;
    const limit = Math.min(65536, Math.max(1024, input.log_limit ?? 16384));
    if (offset < 0) {
      throw new ToolError("log_offset must be >= 0.", "Pass a byte offset returned as next_offset.");
    }
    return ctx.jobs.readLog(input.job_id!, offset, limit);
  }

  if (input.cancel) {
    if (hasSingle && hasMany) {
      throw new ToolError("Provide job_id or job_ids, not both.", "Cancel one or many jobs per call.");
    }
    if (!hasSingle && !hasMany) {
      throw new ToolError("cancel requires job_id or job_ids.", "Pass the job(s) to cancel.");
    }
    const ids = hasSingle ? [input.job_id!] : input.job_ids!;
    await ctx.jobs.cancelJobs(ids);
    if (hasSingle) {
      const job = ctx.jobs.getJob(input.job_id!);
      return job ? ctx.jobs.snapshot(job) : ctx.jobs.notFound(input.job_id!);
    }
    return ctx.jobs.waitForJobs(ids, 0, "all", signal);
  }

  if (hasSingle && hasMany) {
    throw new ToolError("Provide job_id or job_ids, not both.", "Collect one job or a batch per call.");
  }

  const waitSeconds = Math.min(150, Math.max(0, input.wait_seconds ?? ctx.config.defaultWaitSeconds));
  const waitMode = input.wait_mode ?? "all";

  if (hasSingle) {
    return ctx.jobs.waitForJob(input.job_id!, waitSeconds, signal);
  }
  if (hasMany) {
    return ctx.jobs.waitForJobs(input.job_ids!, waitSeconds, waitMode, signal);
  }

  throw new ToolError(
    "Provide job_id, job_ids, list:true, read_log:true, or cancel:true.",
    "Use list:true to see active and recent jobs."
  );
}
