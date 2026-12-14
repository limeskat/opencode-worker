import type { AppContext } from "../app.js";
import type { AgentInfo } from "../types.js";

export interface AgentsInput {
  include_hidden?: boolean;
}

export async function agentsTool(
  ctx: AppContext,
  input: AgentsInput
): Promise<{ agents: AgentInfo[] }> {
  return { agents: await ctx.agents.list(input.include_hidden === true) };
}
