#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createApp } from "./app.js";
import { createServer } from "./server.js";

async function main(): Promise<void> {
  const app = createApp();
  const server = createServer(app);
  const transport = new StdioServerTransport();

  let shuttingDown = false;
  const shutdown = async (reason: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.error(`[opencode-worker] shutting down (${reason})`);
    const deadline = setTimeout(() => process.exit(0), 12_000);
    deadline.unref?.();
    try {
      await app.jobs.shutdown();
    } catch (error) {
      console.error(`[opencode-worker] worker cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      await server.close();
    } catch {
      // transport may already be closed
    }
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.stdin.on("end", () => void shutdown("stdin end"));
  process.stdin.on("close", () => void shutdown("stdin close"));
  process.stdin.on("error", () => void shutdown("stdin error"));
  process.stdout.on("error", () => void shutdown("stdout error"));
  process.on("unhandledRejection", (reason) => {
    console.error(`[opencode-worker] unhandled rejection: ${reason instanceof Error ? reason.stack ?? reason.message : String(reason)}`);
  });

  await server.connect(transport);

  let binary = "not found";
  try {
    binary = app.cli.displayPath() ?? binary;
  } catch (error) {
    binary = error instanceof Error ? error.message : String(error);
  }
  console.error(`[opencode-worker] ready (opencode: ${binary})`);
}

main().catch((error) => {
  console.error(`[opencode-worker] fatal: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
  process.exit(1);
});
