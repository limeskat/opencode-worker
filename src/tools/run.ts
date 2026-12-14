import { ToolError } from "../errors.js";
import type { JobSnapshot } from "../types.js";
import type { AppContext } from "../app.js";

export interface RunInput {
  task: string;
  cwd: string;
  session_id?: string;
  fork?: boolean;
  model?: string;
  agent?: string;
  auto_approve?: boolean;
  worktree?: boolean;
  worktree_name?: string;
  files?: string[];
  title?: string;
  wait_seconds?: number;
  timeout_seconds?: number;
}

export type RunResult = JobSnapshot;

export async function runTool(
  ctx: AppContext,
  input: RunInput,
  signal?: AbortSignal
): Promise<RunResult> {
  const job = await ctx.jobs.start(input);
  const waitSeconds = input.wait_seconds ?? ctx.config.defaultWaitSeconds;
  const snapshot = await ctx.jobs.waitForJob(job.job_id, waitSeconds, signal);
  if (!snapshot || snapshot.status === "not_found") {
    throw new ToolError(
      `Job ${job.job_id} disappeared from the job table.`,
      "Check opencode_job({ list: true }) and retry."
    );
  }
  // If the client cancelled this RPC while waiting, return the current
  // running snapshot. The worker continues; explicit cancellation is a
  // separate opencode_job({ cancel: true }) call.
  return snapshot;
}
