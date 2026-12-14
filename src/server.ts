import fs from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { AppContext } from "./app.js";
import { errorPayload } from "./errors.js";
import { agentsTool } from "./tools/agents.js";
import { healthTool } from "./tools/health.js";
import { jobTool } from "./tools/job.js";
import { modelsTool } from "./tools/models.js";
import { runTool } from "./tools/run.js";
import { sessionsTool } from "./tools/sessions.js";

function readPackageVersion(): string {
  try {
    const raw = fs.readFileSync(new URL("../package.json", import.meta.url), "utf8");
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === "string" && parsed.version ? parsed.version : "0.1.0";
  } catch {
    return "0.1.0";
  }
}

const PACKAGE_VERSION = readPackageVersion();

function jsonResult(payload: unknown, isError = false): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

async function guarded(
  ctx: AppContext,
  fn: () => Promise<unknown>
): Promise<CallToolResult> {
  try {
    return jsonResult(await fn());
  } catch (error) {
    const payload = errorPayload(error);
    payload.error = ctx.jobs.redactor.redact(payload.error);
    payload.hint = ctx.jobs.redactor.redact(payload.hint);
    return jsonResult(payload, true);
  }
}

export function createServer(ctx: AppContext): McpServer {
  const server = new McpServer(
    { name: "opencode-worker", version: PACKAGE_VERSION },
    {
      instructions:
        "Delegate all codebase work to OpenCode subagents. Always pass the active project's canonical cwd. " +
        "Use opencode_sessions to find reusable sessions, opencode_run to dispatch work, and opencode_job to wait, " +
        "collect logs, list active jobs, or cancel. Never fall back to a default workspace.",
    }
  );

  server.registerTool(
    "opencode_run",
    {
      title: "Run an OpenCode subagent",
      description:
        "Start a new OpenCode subagent task, or continue/fork an existing session in a required workspace. " +
        "Returns immediately with status=running if wait_seconds expires; collect it later with opencode_job. " +
        "cwd is mandatory and must already exist. Subagents run with --auto by default.",
      inputSchema: {
        task: z.string().min(1).describe("Scoped prompt for the OpenCode subagent."),
        cwd: z.string().min(1).describe("Existing workspace directory. Never defaults to process.cwd()."),
        session_id: z.string().optional().describe("Existing ses_... session to continue (or fork with fork:true)."),
        fork: z.boolean().default(false).describe("Fork session_id before running. Requires session_id; incompatible with worktree."),
        model: z.string().optional().describe("provider/model or provider/model#variant. Discover with opencode_models."),
        agent: z.string().default("build").describe("Agent to run (build, explore, plan, or a custom agent)."),
        auto_approve: z.boolean().default(true).describe("Pass --auto so the subagent does not block on permission prompts."),
        worktree: z.boolean().default(false).describe("Start a fresh session in an isolated git worktree. Incompatible with session_id/fork."),
        worktree_name: z.string().optional().describe("Deterministic worktree name when worktree:true. Defaults to job_id."),
        files: z.array(z.string()).optional().describe("Files to attach via --file. Must resolve inside cwd and must not be secrets."),
        title: z.string().optional().describe("Session title when starting a fresh session."),
        wait_seconds: z.number().int().min(0).max(150).default(120).describe("Max seconds to wait before returning status=running."),
        timeout_seconds: z.number().int().min(10).max(900).default(300).describe("Hard subprocess timeout across all polls."),
      },
      annotations: { openWorldHint: true },
    },
    async (args, extra) => guarded(ctx, () => runTool(ctx, args, extra.signal))
  );

  server.registerTool(
    "opencode_job",
    {
      title: "Wait, collect, cancel, list, or read OpenCode jobs",
      description:
        "Collect one job (job_id), a batch (job_ids with wait_mode all/any), cancel jobs, list active/recent jobs, " +
        "or read a spilled output log in UTF-8-safe slices. Unknown jobs return status=not_found without failing the batch.",
      inputSchema: {
        job_id: z.string().optional().describe("Single job ID."),
        job_ids: z.array(z.string()).optional().describe("Multiple job IDs. Mutually exclusive with job_id."),
        wait_mode: z.enum(["all", "any"]).default("all").describe("For job_ids: wait for all jobs or the first terminal job."),
        wait_seconds: z.number().int().min(0).max(150).default(120).describe("Max seconds to wait."),
        cancel: z.boolean().default(false).describe("Cancel job_id or job_ids."),
        list: z.boolean().default(false).describe("List active concurrency slots and recent/running jobs. Use alone."),
        read_log: z.boolean().default(false).describe("Read the spilled log for job_id in slices."),
        log_offset: z.number().int().min(0).default(0).describe("Byte offset for read_log."),
        log_limit: z.number().int().min(1024).max(65536).default(16384).describe("Max bytes to read for read_log."),
      },
    },
    async (args, extra) => guarded(ctx, () => jobTool(ctx, args, extra.signal))
  );

  server.registerTool(
    "opencode_sessions",
    {
      title: "Discover workspace OpenCode sessions",
      description:
        "List sessions belonging strictly to cwd and its linked git worktrees, including active MCP jobs that have not emitted a session_id yet. " +
        "Use this before opencode_run to decide whether to reuse, fork, or start a fresh session.",
      inputSchema: {
        cwd: z.string().min(1).describe("Existing workspace directory. Required; never defaults to process.cwd()."),
        limit: z.number().int().min(1).max(100).default(20).describe("Max sessions after filtering and sorting."),
      },
    },
    async (args) => guarded(ctx, () => sessionsTool(ctx, args))
  );

  server.registerTool(
    "opencode_models",
    {
      title: "List OpenCode models",
      description: "Discover available provider/model IDs. Optionally filter with a case-insensitive substring.",
      inputSchema: {
        filter: z.string().optional().describe("Case-insensitive substring filter."),
      },
    },
    async (args) => guarded(ctx, () => modelsTool(ctx, args))
  );

  server.registerTool(
    "opencode_agents",
    {
      title: "List OpenCode agents",
      description:
        "Discover available agents. Hidden agents are filtered unless include_hidden is true. read_only is derived from built-ins, " +
        "OPENCODE_MCP_READONLY_AGENTS, and dynamic permission inspection.",
      inputSchema: {
        include_hidden: z.boolean().default(false).describe("Include hidden agents."),
      },
    },
    async (args) => guarded(ctx, () => agentsTool(ctx, args))
  );

  server.registerTool(
    "opencode_health",
    {
      title: "OpenCode MCP health",
      description:
        "Diagnostics: resolved CLI binary, CLI version, background service status/URL, version mismatch warning, active slots, " +
        "OpenCode paths, and SQLite recovery state.",
      inputSchema: {},
    },
    async () => guarded(ctx, () => healthTool(ctx))
  );

  return server;
}
