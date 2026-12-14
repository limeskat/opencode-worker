import type { AppConfig } from "./config.js";
import { loadConfig } from "./config.js";
import { JobManager } from "./jobs/manager.js";
import { AgentCatalog } from "./opencode/agents.js";
import { OpencodeCli } from "./opencode/cli.js";
import { SessionService } from "./opencode/sessions.js";

export interface AppContext {
  config: AppConfig;
  cli: OpencodeCli;
  agents: AgentCatalog;
  jobs: JobManager;
  sessions: SessionService;
}

export function createApp(env: NodeJS.ProcessEnv = process.env): AppContext {
  const config = loadConfig(env);
  const cli = new OpencodeCli(env);
  const jobs = new JobManager({ config, cli });
  const sessions = new SessionService(cli, jobs, config);
  return {
    config,
    cli,
    agents: jobs.agents,
    jobs,
    sessions,
  };
}
