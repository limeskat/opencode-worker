import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { agentsTool } from "../src/tools/agents.js";
import { healthTool } from "../src/tools/health.js";
import { modelsTool } from "../src/tools/models.js";
import { makeWorkspace, writeState, writeStateJson } from "./helpers.js";
import fixtureAgents from "../fixtures/debug-agents.stdout.txt?raw";

async function withWorkspace(
  env: NodeJS.ProcessEnv,
  fn: (workspace: ReturnType<typeof makeWorkspace>) => Promise<void>
): Promise<void> {
  const workspace = makeWorkspace(env);
  try {
    await fn(workspace);
  } finally {
    await workspace.cleanup();
  }
}

describe("opencode_models", () => {
  it("lists and filters models case-insensitively", async () => {
    await withWorkspace({}, async (workspace) => {
      writeState(workspace, "models.txt", "alpha/model-one\nbeta/glm-5.4\nbeta/GLM-5.3\n");
      const all = await modelsTool(workspace.app, {});
      expect(all.total).toBe(3);
      const filtered = await modelsTool(workspace.app, { filter: "GlM" });
      expect(filtered.models).toEqual(["beta/glm-5.4", "beta/GLM-5.3"]);
      expect(filtered.total).toBe(2);
    });
  });

  it("parses BOM-prefixed model output", async () => {
    await withWorkspace({ FAKE_OPENCODE_BOM: "1" }, async (workspace) => {
      writeState(workspace, "models.txt", "p/m\n");
      const result = await modelsTool(workspace.app, {});
      expect(result.models).toEqual(["p/m"]);
    });
  });
});

describe("opencode_agents", () => {
  it("filters hidden agents and exposes read-only classification", async () => {
    await withWorkspace({}, async (workspace) => {
      writeState(workspace, "agents.json", fixtureAgents);
      const visible = await agentsTool(workspace.app, {});
      const ids = visible.agents.map((agent) => agent.id);
      expect(ids).toContain("build");
      expect(ids).toContain("explore");
      expect(ids).not.toContain("compaction");
      expect(visible.agents.find((agent) => agent.id === "build")!.read_only).toBe(false);
      // Real v2.5.1 rules: explore allows shell, plan allows plan-dir edits.
      expect(visible.agents.find((agent) => agent.id === "explore")!.read_only).toBe(false);
      expect(visible.agents.find((agent) => agent.id === "plan")!.read_only).toBe(false);

      const all = await agentsTool(workspace.app, { include_hidden: true });
      expect(all.agents.map((agent) => agent.id)).toContain("compaction");
    });
  });

  it("honors OPENCODE_MCP_READONLY_AGENTS for custom agents", async () => {
    await withWorkspace({ OPENCODE_MCP_READONLY_AGENTS: "auditor" }, async (workspace) => {
      writeStateJson(workspace, "agents.json", [
        {
          id: "auditor",
          name: "Auditor",
          mode: "subagent",
          hidden: false,
          permissions: [{ action: "*", resource: "*", effect: "allow" }],
        },
      ]);
      const result = await agentsTool(workspace.app, {});
      expect(result.agents[0]!.read_only).toBe(true);
    });
  });
});

describe("opencode_health", () => {
  it("reports binary, version, service, paths, concurrency, and sqlite state", async () => {
    await withWorkspace({}, async (workspace) => {
      const health = await healthTool(workspace.app);
      expect(health.opencode_bin).toBe(fs.realpathSync.native(path.resolve(workspace.env.OPENCODE_BIN!)));
      expect(health.cli_version).toBe("2.5.1");
      expect(health.service_status).toBe("running");
      expect(health.service_url).toBe("http://127.0.0.1:28894");
      expect(health.active_slots).toBe(0);
      expect(health.max_concurrent).toBe(3);
      expect(health.paths.home).toBeTruthy();
      expect(health.sqlite_recovery_enabled).toBe(false);
    });
  });

  it("warns when the running service version differs from the selected CLI", async () => {
    await withWorkspace({}, async (workspace) => {
      writeStateJson(workspace, "api-info.json", { version: "2.4.0" });
      const health = await healthTool(workspace.app);
      expect(health.service_status).toBe("running");
      expect(health.version_mismatch_warning).toContain("2.4.0");
      expect(health.version_mismatch_warning).toContain("2.5.1");
    });
  });

  it("reports a stopped service without failing diagnostics", async () => {
    await withWorkspace({}, async (workspace) => {
      writeState(workspace, "service-status.txt", "stopped\n");
      const health = await healthTool(workspace.app);
      expect(health.service_status).toBe("stopped");
      expect(health.service_url).toBeNull();
    });
  });
});
