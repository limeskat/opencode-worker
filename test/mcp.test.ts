import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/server.js";
import { makeWorkspace, sleep, waitUntil, writeState } from "./helpers.js";

function textPayload(result: Awaited<ReturnType<Client["callTool"]>>): Record<string, unknown> {
  const content = result.content as Array<{ type: string; text?: string }>;
  const text = content.find((entry) => entry.type === "text")?.text;
  if (!text) throw new Error("missing text content");
  return JSON.parse(text) as Record<string, unknown>;
}

describe("MCP server wiring", () => {
  it("exposes exactly the six brain-only tools and serves calls", async () => {
    const workspace = makeWorkspace();
    writeState(workspace, "models.txt", "p/one\np/two\n");
    const server = createServer(workspace.app);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "1.0.0" });
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);

      const tools = await client.listTools();
      expect(tools.tools.map((tool) => tool.name).sort()).toEqual([
        "opencode_agents",
        "opencode_health",
        "opencode_job",
        "opencode_models",
        "opencode_run",
        "opencode_sessions",
      ]);

      const models = await client.callTool({ name: "opencode_models", arguments: { filter: "two" } });
      expect(models.isError).toBeFalsy();
      expect(textPayload(models)).toEqual({ models: ["p/two"], total: 1 });

      const invalid = await client.callTool({
        name: "opencode_run",
        arguments: { task: "hello", cwd: path.join(workspace.root, "missing") },
      });
      expect(invalid.isError).toBe(true);
      const payload = textPayload(invalid);
      expect(String(payload.error)).toMatch(/does not exist/);
      expect(payload.hint).toBeTruthy();
    } finally {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
      await workspace.cleanup();
    }
  });

  it("redacts secrets from successful tool payloads without breaking JSON structure", async () => {
    const workspace = makeWorkspace({ TEST_SECRET_TOKEN: "supersecretvalue123" });
    writeState(workspace, "models.txt", "provider/supersecretvalue123\nprovider/clean-model\n");
    const server = createServer(workspace.app);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "1.0.0" });
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const models = await client.callTool({ name: "opencode_models", arguments: {} });
      expect(models.isError).toBeFalsy();
      const payload = textPayload(models);
      expect(payload.total).toBe(2);
      expect(JSON.stringify(payload)).not.toContain("supersecretvalue123");
      expect(payload.models).toEqual(["provider/[REDACTED]", "provider/clean-model"]);
    } finally {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
      await workspace.cleanup();
    }
  });

  it("detaches a cancelled wait notification without killing the worker", async () => {
    const workspace = makeWorkspace();
    const cwd = path.join(workspace.root, "project");
    fs.mkdirSync(cwd, { recursive: true });
    const server = createServer(workspace.app);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "1.0.0" });
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const job = await workspace.app.jobs.start({ task: "MODE:slow", cwd });
      await waitUntil(() => workspace.app.jobs.getJob(job.job_id)?.session_id !== null);

      const controller = new AbortController();
      const call = client.callTool(
        { name: "opencode_job", arguments: { job_id: job.job_id, wait_seconds: 60 } },
        undefined,
        { signal: controller.signal }
      );
      await sleep(100);
      controller.abort();
      await expect(call).rejects.toThrow();

      const stillRunning = workspace.app.jobs.getJob(job.job_id)!;
      expect(stillRunning.status).toBe("running");
      expect(stillRunning.child?.exitCode).toBeNull();
      expect(stillRunning.child?.signalCode).toBeNull();
      await workspace.app.jobs.cancelJob(job.job_id);
    } finally {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
      await workspace.cleanup();
    }
  });
});
