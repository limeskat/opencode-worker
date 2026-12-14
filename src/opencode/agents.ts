import type { AgentInfo } from "../types.js";
import { OpencodeCli, type AgentPermission, type AgentRecord } from "./cli.js";

const CACHE_MS = 30_000;

function permissionsOf(agent: AgentRecord): AgentPermission[] {
  if (Array.isArray(agent.permissions)) return agent.permissions;
  if (Array.isArray(agent.permission)) return agent.permission;
  return [];
}

function matchesAction(ruleAction: string | undefined, action: string): boolean {
  if (!ruleAction) return false;
  if (ruleAction === "*" || ruleAction === action) return true;
  if ((action === "shell" || action === "bash") && (ruleAction === "shell" || ruleAction === "bash")) {
    return true;
  }
  return false;
}

/**
 * An action is denied for every resource only when the last matching rule
 * (later rules override earlier ones) is a workspace-wide (`resource: "*"`)
 * deny. Any later allow/ask — including a resource-scoped one — or a final
 * scoped-only deny leaves some resource writable. `ask` counts as allowed
 * because subagents run with --auto, which auto-approves anything not denied.
 */
function actionDeniedEverywhere(permissions: AgentPermission[], action: string): boolean {
  let last: AgentPermission | null = null;
  for (const rule of permissions) {
    if (matchesAction(rule.action, action)) last = rule;
  }
  if (!last) return false;
  return last.effect === "deny" && (last.resource === "*" || last.resource === undefined);
}

export function classifyAgentReadOnly(agent: AgentRecord, configuredReadonly: string[]): boolean {
  const id = agent.id.toLowerCase();
  if (configuredReadonly.some((value) => value.toLowerCase() === id)) return true;

  const permissions = permissionsOf(agent);
  if (permissions.length === 0) return false;
  return actionDeniedEverywhere(permissions, "edit") && actionDeniedEverywhere(permissions, "shell");
}

export class AgentCatalog {
  private readonly cli: OpencodeCli;
  private readonly configuredReadonly: string[];
  private cache: { at: number; agents: AgentRecord[] } | null = null;

  constructor(cli: OpencodeCli, configuredReadonly: string[]) {
    this.cli = cli;
    this.configuredReadonly = configuredReadonly.map((value) => value.toLowerCase());
  }

  invalidate(): void {
    this.cache = null;
  }

  async records(): Promise<AgentRecord[]> {
    if (this.cache && Date.now() - this.cache.at < CACHE_MS) return this.cache.agents;
    const agents = await this.cli.agentRecords();
    this.cache = { at: Date.now(), agents };
    return agents;
  }

  async list(includeHidden: boolean): Promise<AgentInfo[]> {
    const agents = await this.records();
    return agents
      .filter((agent) => includeHidden || !agent.hidden)
      .map((agent) => ({
        id: agent.id,
        name: agent.name ?? agent.id,
        mode: agent.mode ?? "unknown",
        read_only: classifyAgentReadOnly(agent, this.configuredReadonly),
        description: agent.description ?? null,
      }));
  }

  async isReadOnly(agentId: string): Promise<boolean> {
    const normalized = agentId.toLowerCase();
    if (this.configuredReadonly.includes(normalized)) {
      return true;
    }
    try {
      const agents = await this.records();
      const agent = agents.find((entry) => entry.id.toLowerCase() === normalized);
      if (!agent) return false;
      return classifyAgentReadOnly(agent, this.configuredReadonly);
    } catch {
      // Conservative: uncertain custom agents are treated as write-capable so
      // the write-conflict guard cannot be bypassed by a discovery failure.
      return false;
    }
  }
}
