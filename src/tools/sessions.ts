import type { AppContext } from "../app.js";
import type { SessionsResult } from "../opencode/sessions.js";

export interface SessionsInput {
  cwd: string;
  limit?: number;
}

export async function sessionsTool(ctx: AppContext, input: SessionsInput): Promise<SessionsResult> {
  const limit = Math.min(100, Math.max(1, input.limit ?? 20));
  return ctx.sessions.list(input.cwd, limit);
}
