import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { BusyError, ToolError } from "../src/errors.js";
import { JobManager } from "../src/jobs/manager.js";
import { OpencodeCli } from "../src/opencode/cli.js";
import { jobTool } from "../src/tools/job.js";
import { runTool } from "../src/tools/run.js";
import { sessionsTool } from "../src/tools/sessions.js";
import {
  gitOutput,
  makeRepo,
  makeWorkspace,
  readRuns,
  readState,
  sleep,
  waitUntil,
  writeStateJson,
  type TestWorkspace,
} from "./helpers.js";

async function withWorkspace(
  env: NodeJS.ProcessEnv,
  fn: (workspace: TestWorkspace) => Promise<void>
): Promise<void> {
  const workspace = makeWorkspace(env);
  try {
    await fn(workspace);
  } finally {
    await workspace.cleanup();
  }
}

function projectDir(workspace: TestWorkspace, name = "project"): string {
  const dir = path.join(workspace.root, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

describe("opencode_run", () => {
  it("runs a quick task in an explicit workspace and returns the frozen payload", async () => {
    await withWorkspace({}, async (workspace) => {
      const cwd = projectDir(workspace);
      const result = await runTool(workspace.app, {
        task: "MODE:tool hello",
        cwd,
        wait_seconds: 30,
      });

      expect(result.status).toBe("completed");
      expect(result.job_id).toMatch(/^job_/);
      expect(result.session_id).toMatch(/^ses_fake_/);
      expect(result.cwd).toBe(fs.realpathSync.native(cwd));
      expect(result.agent).toBe("build");
      expect(result.model).toBe("default");
      expect(result.events_seen).toBeGreaterThanOrEqual(3);
      expect(result.last_activity).toBe("event:step_finish");
      expect(result.exit_code).toBe(0);
      expect(result.output).toContain("TOOL_DONE");
      expect(result.truncated).toBe(false);
      expect(result.log_path).toBeNull();
      expect(result.error).toBeNull();
      expect(result.git_summary).not.toBeNull();
    });
  });

  it("rejects a missing or non-existent cwd without falling back", async () => {
    await withWorkspace({}, async (workspace) => {
      await expect(
        runTool(workspace.app, { task: "hi", cwd: path.join(workspace.root, "nope"), wait_seconds: 0 })
      ).rejects.toThrow(/does not exist/);
      await expect(
        runTool(workspace.app, { task: "hi", cwd: "", wait_seconds: 0 })
      ).rejects.toThrow(ToolError);
    });
  });

  it("passes a >32KB prompt over stdin without truncation", async () => {
    await withWorkspace({ OPENCODE_MCP_MAX_OUTPUT_BYTES: "65536" }, async (workspace) => {
      const cwd = projectDir(workspace);
      const task = `MODE:echo ${"A".repeat(40000)}`;
      const result = await runTool(workspace.app, { task, cwd, wait_seconds: 30 });
      expect(result.status).toBe("completed");
      expect(result.output).toBe(task);
      expect(result.truncated).toBe(false);
      const run = readRuns(workspace).at(-1)!;
      expect(run.promptLength).toBe(task.length);
      expect(run.prompt).toBe(task);
    });
  });

  it("reports an OpenCode error event as a failed job", async () => {
    await withWorkspace({}, async (workspace) => {
      const cwd = projectDir(workspace);
      const result = await runTool(workspace.app, { task: "MODE:error", cwd, wait_seconds: 30 });
      expect(result.status).toBe("failed");
      expect(result.exit_code).toBe(1);
      expect(result.error).toContain("Model unavailable");
      expect(result.output).toBe("");
    });
  });

  it("redacts secrets from output and errors", async () => {
    await withWorkspace({ TEST_API_KEY: "supersecretvalue123" }, async (workspace) => {
      const cwd = projectDir(workspace);
      const ok = await runTool(workspace.app, {
        task: "MODE:echo supersecretvalue123",
        cwd,
        wait_seconds: 30,
      });
      expect(ok.output).toContain("[REDACTED]");
      expect(ok.output).not.toContain("supersecretvalue123");

      const failed = await runTool(workspace.app, {
        task: "MODE:fail",
        cwd,
        wait_seconds: 30,
      });
      expect(failed.status).toBe("failed");
      expect(failed.error).toContain("[REDACTED]");
      expect(failed.error).not.toContain("supersecretvalue123");
    });
  });

  it("redacts secrets from spilled logs", async () => {
    await withWorkspace(
      {
        TEST_API_KEY: "supersecretvalue123",
        OPENCODE_MCP_MAX_OUTPUT_BYTES: "1024",
        FAKE_OPENCODE_LARGE_BYTES: "5000",
        FAKE_OPENCODE_LARGE_UNIT: "é🙂supersecretvalue123",
      },
      async (workspace) => {
        const cwd = projectDir(workspace);
        const result = await runTool(workspace.app, { task: "MODE:large", cwd, wait_seconds: 30 });
        expect(result.truncated).toBe(true);
        expect(result.log_path).toBeTruthy();
        const slice = await jobTool(workspace.app, {
          job_id: result.job_id,
          read_log: true,
          log_limit: 65536,
        });
        if (!("log_slice" in slice)) throw new Error("expected log slice");
        expect(slice.log_slice).toContain("[REDACTED]");
        expect(slice.log_slice).not.toContain("supersecretvalue123");
      }
    );
  });

  it("passes --standalone and omits --auto when auto_approve is false", async () => {
    await withWorkspace({ OPENCODE_MCP_STANDALONE: "1" }, async (workspace) => {
      const cwd = projectDir(workspace);
      const result = await runTool(workspace.app, {
        task: "MODE:default",
        cwd,
        auto_approve: false,
        wait_seconds: 30,
      });
      expect(result.status).toBe("completed");
      const run = readRuns(workspace).at(-1)!;
      expect(run.args).toContain("--standalone");
      expect(run.args).not.toContain("--auto");
    });
  });

  it("honors archived and default-model env settings", async () => {
    await withWorkspace(
      {
        OPENCODE_MCP_ARCHIVED: "1",
        OPENCODE_MCP_DEFAULT_MODEL: "opencode/default-model",
      },
      async (workspace) => {
        const cwd = projectDir(workspace);
        const result = await runTool(workspace.app, { task: "MODE:default", cwd, wait_seconds: 30 });
        expect(result.status).toBe("completed");
        expect(result.model).toBe("opencode/default-model");
        const run = readRuns(workspace).at(-1)!;
        expect(run.args).toContain("--archived");
        expect(run.args).toContain("--model=opencode/default-model");
      }
    );
  });

  it("confines --file attachments to cwd and blocks secret files", async () => {
    await withWorkspace({}, async (workspace) => {
      const cwd = projectDir(workspace);
      const allowed = path.join(cwd, "allowed.ts");
      fs.writeFileSync(allowed, "export {};\n");
      const outside = path.join(workspace.root, "outside.txt");
      fs.writeFileSync(outside, "outside\n");
      const envFile = path.join(cwd, ".env");
      fs.writeFileSync(envFile, "SECRET=1\n");
      fs.mkdirSync(path.join(cwd, ".ssh"), { recursive: true });
      const key = path.join(cwd, ".ssh", "id_rsa");
      fs.writeFileSync(key, "key\n");
      const auth = path.join(cwd, "auth.json");
      fs.writeFileSync(auth, "{}\n");
      const envrc = path.join(cwd, ".envrc");
      fs.writeFileSync(envrc, "export SECRET=1\n");
      const envLocal = path.join(cwd, ".env-local");
      fs.writeFileSync(envLocal, "SECRET=1\n");
      const ecdsaKey = path.join(cwd, "id_ecdsa");
      fs.writeFileSync(ecdsaKey, "key\n");
      const dsaKey = path.join(cwd, "id_dsa");
      fs.writeFileSync(dsaKey, "key\n");

      await expect(
        runTool(workspace.app, { task: "hi", cwd, files: [outside], wait_seconds: 0 })
      ).rejects.toThrow(/escapes cwd/);
      for (const blocked of [envFile, key, auth, envrc, envLocal, ecdsaKey, dsaKey]) {
        await expect(
          runTool(workspace.app, { task: "hi", cwd, files: [blocked], wait_seconds: 0 })
        ).rejects.toThrow(/sensitive file|inside \.ssh/);
      }

      const result = await runTool(workspace.app, {
        task: "MODE:echo attachment",
        cwd,
        files: [allowed],
        wait_seconds: 30,
      });
      expect(result.status).toBe("completed");
      const run = readRuns(workspace).at(-1)!;
      expect(run.args).toContain("--file");
      expect(run.args).toContain(fs.realpathSync.native(allowed));
    });
  });

  it("rejects a relative cwd instead of resolving it against the server process cwd", async () => {
    await withWorkspace({}, async (workspace) => {
      projectDir(workspace);
      await expect(
        runTool(workspace.app, { task: "hi", cwd: ".", wait_seconds: 0 })
      ).rejects.toThrow(/absolute/);
      await expect(
        runTool(workspace.app, { task: "hi", cwd: "project", wait_seconds: 0 })
      ).rejects.toThrow(/absolute/);
    });
  });

  it("resolves relative --file entries against the validated job cwd", async () => {
    await withWorkspace({}, async (workspace) => {
      const cwd = projectDir(workspace);
      const allowed = path.join(cwd, "allowed.ts");
      fs.writeFileSync(allowed, "export {};\n");
      const outside = path.join(workspace.root, "outside.txt");
      fs.writeFileSync(outside, "outside\n");

      const result = await runTool(workspace.app, {
        task: "MODE:echo attachment",
        cwd,
        files: ["allowed.ts"],
        wait_seconds: 30,
      });
      expect(result.status).toBe("completed");
      const run = readRuns(workspace).at(-1)!;
      expect(run.args).toContain(fs.realpathSync.native(allowed));

      await expect(
        runTool(workspace.app, { task: "hi", cwd, files: ["../outside.txt"], wait_seconds: 0 })
      ).rejects.toThrow(/escapes cwd/);
    });
  });

  it("rejects worktree_name without worktree:true", async () => {
    await withWorkspace({}, async (workspace) => {
      const cwd = projectDir(workspace);
      await expect(
        runTool(workspace.app, { task: "hi", cwd, worktree_name: "feature", wait_seconds: 0 })
      ).rejects.toThrow(/worktree_name requires worktree:true/);
    });
  });

  it("waits until output and git summary are populated before reporting a terminal job", async () => {
    await withWorkspace({}, async (workspace) => {
      const repo = projectDir(workspace, "repo");
      makeRepo(repo);
      // Many untracked files make the post-run git summary slow enough that
      // publishing terminal status before it ran would be observable.
      const manyDir = path.join(repo, "many");
      fs.mkdirSync(manyDir, { recursive: true });
      for (let i = 0; i < 3000; i++) {
        fs.writeFileSync(path.join(manyDir, `f${i}.txt`), "x\n");
      }

      const job = await workspace.app.jobs.start({ task: "MODE:default", cwd: repo });
      let observed = workspace.app.jobs.snapshot(job);
      while (observed.status === "running") {
        await sleep(5);
        observed = workspace.app.jobs.snapshot(job);
      }
      expect(observed.status).toBe("completed");
      expect(observed.output).toContain("FAKE_DONE");
      expect(observed.git_summary).not.toBeNull();
      expect(observed.git_summary!.preexisting_dirty.length).toBeGreaterThan(0);
    });
  });
});

describe("waiting, batches, logs", () => {
  it("returns running after wait_seconds, then collects and cancels", async () => {
    await withWorkspace({}, async (workspace) => {
      const cwd = projectDir(workspace);
      const started = await runTool(workspace.app, {
        task: "MODE:slow",
        cwd,
        wait_seconds: 0,
      });
      expect(started.status).toBe("running");
      expect(started.output).toBeNull();
      expect(started.exit_code).toBeNull();
      expect(started.git_summary).toBeNull();

      const collected = await jobTool(workspace.app, { job_id: started.job_id, wait_seconds: 0 });
      expect(collected.status).toBe("running");
      await waitUntil(() => workspace.app.jobs.getJob(started.job_id)?.session_id !== null);

      const cancelled = await jobTool(workspace.app, {
        job_id: started.job_id,
        cancel: true,
      });
      expect(cancelled.status).toBe("cancelled");
      expect(cancelled.session_id).toMatch(/^ses_fake_/);
      expect(readState(workspace, "interrupts.log")).toContain(cancelled.session_id!);
    });
  });

  it("supports batch all/any waits and per-job not_found", async () => {
    await withWorkspace({}, async (workspace) => {
      const cwd = projectDir(workspace);
      const quick = await runTool(workspace.app, { task: "MODE:default", cwd, wait_seconds: 30 });
      const slow = await runTool(workspace.app, { task: "MODE:slow", cwd, wait_seconds: 0 });
      expect(quick.status).toBe("completed");
      expect(slow.status).toBe("running");

      const any = await jobTool(workspace.app, {
        job_ids: [quick.job_id, slow.job_id, "job_missing"],
        wait_mode: "any",
        wait_seconds: 5,
      });
      expect(any.wait_mode).toBe("any");
      expect(any.summary.completed).toBe(1);
      expect(any.summary.running).toBe(1);
      expect(any.summary.not_found).toBe(1);
      expect(any.still_running_ids).toEqual([slow.job_id]);
      expect(any.jobs.find((job) => job.job_id === "job_missing")?.status).toBe("not_found");

      const all = await jobTool(workspace.app, {
        job_ids: [quick.job_id, "job_missing"],
        wait_mode: "all",
        wait_seconds: 0,
      });
      expect(all.summary.completed).toBe(1);
      expect(all.summary.not_found).toBe(1);

      await workspace.app.jobs.cancelJob(slow.job_id);
    });
  });

  it("lists active slots and recent/running jobs", async () => {
    await withWorkspace({}, async (workspace) => {
      const cwd = projectDir(workspace);
      const started = await runTool(workspace.app, { task: "MODE:slow", cwd, wait_seconds: 0 });
      const list = await jobTool(workspace.app, { list: true });
      if (!("active_slots" in list)) throw new Error("expected list result");
      expect(list.active_slots).toBe(1);
      expect(list.max_concurrent).toBe(3);
      expect(list.jobs.some((job) => job.job_id === started.job_id && job.status === "running")).toBe(true);
      await workspace.app.jobs.cancelJob(started.job_id);
    });
  });

  it("spills truncated output and reads it in UTF-8-safe slices", async () => {
    await withWorkspace(
      {
        OPENCODE_MCP_MAX_OUTPUT_BYTES: "1024",
        FAKE_OPENCODE_LARGE_BYTES: "20000",
        FAKE_OPENCODE_LARGE_UNIT: "é🙂",
      },
      async (workspace) => {
        const cwd = projectDir(workspace);
        const result = await runTool(workspace.app, { task: "MODE:large", cwd, wait_seconds: 30 });
        expect(result.status).toBe("completed");
        expect(result.truncated).toBe(true);
        expect(result.log_path).toBeTruthy();
        expect(Buffer.byteLength(result.output ?? "", "utf8")).toBeLessThanOrEqual(1024);

        const fullLog = fs.readFileSync(result.log_path!, "utf8");
        expect(fullLog).not.toContain("\uFFFD");

        let offset = 0;
        let collected = "";
        for (let i = 0; i < 100; i++) {
          const slice = await jobTool(workspace.app, {
            job_id: result.job_id,
            read_log: true,
            log_offset: offset,
            log_limit: 1024,
          });
          if (!("log_slice" in slice)) throw new Error("expected log slice");
          expect(slice.spilled).toBe(true);
          expect(slice.log_slice).not.toContain("\uFFFD");
          collected += slice.log_slice;
          offset = slice.next_offset;
          if (!slice.has_more) break;
        }
        expect(collected).toBe(fullLog);
      }
    );
  });

  it("evicts the oldest terminal job metadata beyond the retention limit", async () => {
    await withWorkspace({}, async (workspace) => {
      const cwd = projectDir(workspace);
      const config = loadConfig(workspace.env);
      const manager = new JobManager({
        config,
        cli: new OpencodeCli(workspace.env),
        maxRetainedJobs: 2,
      });
      try {
        const first = await manager.start({ task: "MODE:default", cwd });
        await manager.waitForJob(first.job_id, 30);
        const second = await manager.start({ task: "MODE:default", cwd });
        await manager.waitForJob(second.job_id, 30);
        const third = await manager.start({ task: "MODE:default", cwd });
        await manager.waitForJob(third.job_id, 30);

        expect(manager.getJob(first.job_id)).toBeUndefined();
        expect(manager.getJob(second.job_id)?.status).toBe("completed");
        expect(manager.getJob(third.job_id)?.status).toBe("completed");
        await expect(manager.waitForJob(first.job_id, 0)).resolves.toMatchObject({
          status: "not_found",
        });
      } finally {
        await manager.shutdown();
      }
    });
  });

  it("returns stored output for non-spilled jobs and errors for a running empty log", async () => {
    await withWorkspace({}, async (workspace) => {
      const cwd = projectDir(workspace);
      const done = await runTool(workspace.app, {
        task: "MODE:echo small",
        cwd,
        wait_seconds: 30,
      });
      const slice = await jobTool(workspace.app, {
        job_id: done.job_id,
        read_log: true,
        log_limit: 1024,
      });
      if (!("log_slice" in slice)) throw new Error("expected log slice");
      expect(slice.spilled).toBe(false);
      expect(slice.log_slice).toBe(done.output);
      expect(slice.has_more).toBe(false);

      const running = await runTool(workspace.app, { task: "MODE:slow", cwd, wait_seconds: 0 });
      await expect(
        jobTool(workspace.app, { job_id: running.job_id, read_log: true })
      ).rejects.toThrow(/still running/);
      await workspace.app.jobs.cancelJob(running.job_id);

      const missing = await jobTool(workspace.app, {
        job_id: "job_missing",
        read_log: true,
      });
      expect(missing.status).toBe("not_found");
    });
  });

  it("applies log_offset/log_limit to non-spilled output in UTF-8-safe slices", async () => {
    await withWorkspace({}, async (workspace) => {
      const cwd = projectDir(workspace);
      const task = `MODE:echo ${"a".repeat(5000)}`;
      const done = await runTool(workspace.app, { task, cwd, wait_seconds: 30 });
      expect(done.truncated).toBe(false);
      const output = done.output!;
      expect(output).toBe(task);

      const slice = await jobTool(workspace.app, {
        job_id: done.job_id,
        read_log: true,
        log_offset: 10,
        log_limit: 1024,
      });
      if (!("log_slice" in slice)) throw new Error("expected log slice");
      expect(slice.spilled).toBe(false);
      expect(slice.log_slice).toBe(output.slice(10, 10 + 1024));
      expect(slice.offset).toBe(10);
      expect(slice.next_offset).toBe(10 + 1024);
      expect(slice.total_bytes).toBe(Buffer.byteLength(output, "utf8"));
      expect(slice.has_more).toBe(true);

      const tail = await jobTool(workspace.app, {
        job_id: done.job_id,
        read_log: true,
        log_offset: slice.next_offset,
        log_limit: 65536,
      });
      if (!("log_slice" in tail)) throw new Error("expected log slice");
      expect(tail.log_slice).toBe(output.slice(10 + 1024));
      expect(tail.has_more).toBe(false);
      expect(tail.next_offset).toBe(tail.total_bytes);

      // An offset inside a multi-byte character advances to its boundary.
      const unicode = await runTool(workspace.app, {
        task: "MODE:echo é🙂unicode-tail",
        cwd,
        wait_seconds: 30,
      });
      const unicodeOutput = unicode.output!;
      const midChar = await jobTool(workspace.app, {
        job_id: unicode.job_id,
        read_log: true,
        log_offset: Buffer.byteLength(unicodeOutput.slice(0, unicodeOutput.indexOf("é")), "utf8") + 1,
        log_limit: 65536,
      });
      if (!("log_slice" in midChar)) throw new Error("expected log slice");
      expect(midChar.log_slice).not.toContain("\uFFFD");
      expect(midChar.log_slice).toBe(unicodeOutput.slice(unicodeOutput.indexOf("é") + 1));
    });
  });
});

describe("concurrency and workspace locks", () => {
  it("fails fast with a Busy error when every concurrency slot is occupied", async () => {
    await withWorkspace({ OPENCODE_MCP_MAX_CONCURRENT: "1" }, async (workspace) => {
      const cwd = projectDir(workspace);
      const first = await runTool(workspace.app, {
        task: "MODE:slow",
        cwd,
        agent: "explore",
        wait_seconds: 0,
      });
      const started = Date.now();
      await expect(
        runTool(workspace.app, {
          task: "MODE:default",
          cwd,
          agent: "explore",
          wait_seconds: 0,
        })
      ).rejects.toThrow(/concurrency slots/);
      expect(Date.now() - started).toBeGreaterThanOrEqual(1900);
      await workspace.app.jobs.cancelJob(first.job_id);
    });
  });

  it("rejects concurrent writes anywhere in the same git repository", async () => {
    await withWorkspace({ OPENCODE_MCP_READONLY_AGENTS: "auditor" }, async (workspace) => {
      const repo = projectDir(workspace, "repo");
      makeRepo(repo);
      const nested = path.join(repo, "packages", "web");
      fs.mkdirSync(nested, { recursive: true });

      const first = await runTool(workspace.app, { task: "MODE:slow", cwd: repo, wait_seconds: 0 });
      await expect(
        runTool(workspace.app, { task: "MODE:default", cwd: nested, wait_seconds: 0 })
      ).rejects.toBeInstanceOf(BusyError);

      const readonly = await runTool(workspace.app, {
        task: "MODE:default",
        cwd: nested,
        agent: "auditor",
        wait_seconds: 30,
      });
      expect(readonly.status).toBe("completed");

      await workspace.app.jobs.cancelJob(first.job_id);
    });
  });

  it("rejects nested non-git writes and same-session concurrency", async () => {
    await withWorkspace({ OPENCODE_MCP_READONLY_AGENTS: "auditor" }, async (workspace) => {
      const root = projectDir(workspace, "plain");
      const nested = path.join(root, "sub");
      fs.mkdirSync(nested, { recursive: true });

      const first = await runTool(workspace.app, { task: "MODE:slow", cwd: root, wait_seconds: 0 });
      await waitUntil(() => workspace.app.jobs.getJob(first.job_id)?.session_id !== null);
      const sessionId = workspace.app.jobs.getJob(first.job_id)!.session_id!;

      await expect(
        runTool(workspace.app, { task: "MODE:default", cwd: nested, wait_seconds: 0 })
      ).rejects.toBeInstanceOf(BusyError);
      await expect(
        runTool(workspace.app, {
          task: "MODE:default",
          cwd: root,
          session_id: sessionId,
          wait_seconds: 0,
        })
      ).rejects.toThrow(/already running/);

      const forked = await runTool(workspace.app, {
        task: "MODE:default",
        cwd: root,
        session_id: sessionId,
        fork: true,
        // A fork only branches conversation context; parallel writes still
        // need worktree isolation, so use a read-only agent for this fork.
        agent: "auditor",
        wait_seconds: 30,
      });
      expect(forked.status).toBe("completed");
      expect(forked.session_id).not.toBe(sessionId);

      await workspace.app.jobs.cancelJob(first.job_id);
    });
  });

  it("rejects overlapping writes across mixed git/non-git and nested git trees", async () => {
    await withWorkspace({}, async (workspace) => {
      const parent = projectDir(workspace, "parent");
      const repo = path.join(parent, "repo");
      fs.mkdirSync(repo, { recursive: true });
      makeRepo(repo);

      // Non-git parent first, then the git repo inside it.
      const first = await runTool(workspace.app, { task: "MODE:slow", cwd: parent, wait_seconds: 0 });
      await expect(
        runTool(workspace.app, { task: "MODE:default", cwd: repo, wait_seconds: 0 })
      ).rejects.toBeInstanceOf(BusyError);
      await workspace.app.jobs.cancelJob(first.job_id);

      // Git repo first, then its non-git parent.
      const second = await runTool(workspace.app, { task: "MODE:slow", cwd: repo, wait_seconds: 0 });
      await expect(
        runTool(workspace.app, { task: "MODE:default", cwd: parent, wait_seconds: 0 })
      ).rejects.toBeInstanceOf(BusyError);
      await workspace.app.jobs.cancelJob(second.job_id);

      // Nested git repositories have distinct roots but overlapping trees.
      const outer = projectDir(workspace, "outer");
      makeRepo(outer);
      const inner = path.join(outer, "inner");
      fs.mkdirSync(inner, { recursive: true });
      makeRepo(inner);
      const third = await runTool(workspace.app, { task: "MODE:slow", cwd: outer, wait_seconds: 0 });
      await expect(
        runTool(workspace.app, { task: "MODE:default", cwd: inner, wait_seconds: 0 })
      ).rejects.toBeInstanceOf(BusyError);
      await workspace.app.jobs.cancelJob(third.job_id);
    });
  });

  it("resolves a created worktree path and summarizes inside it", async () => {
    await withWorkspace({ FAKE_OPENCODE_CREATE_WORKTREE: "1" }, async (workspace) => {
      const repo = projectDir(workspace, "repo");
      makeRepo(repo);
      const result = await runTool(workspace.app, {
        task: "MODE:worktree-write",
        cwd: repo,
        worktree: true,
        worktree_name: "wt-feature",
        wait_seconds: 30,
      });
      expect(result.status).toBe("completed");
      expect(result.worktree_name).toBe("wt-feature");
      expect(result.worktree_path).toBeTruthy();
      expect(result.worktree_path).toContain(path.join("worktrees", "wt-feature"));
      expect(result.git_summary).not.toBeNull();
      expect(result.git_summary!.preexisting_dirty).toEqual([]);
      expect(result.git_summary!.changed_files).toContain("worktree-change.txt");
    });
  });

  it("validates worktrees and scopes worktree-name locks to the repository", async () => {
    await withWorkspace({}, async (workspace) => {
      const plain = projectDir(workspace, "plain");
      await expect(
        runTool(workspace.app, { task: "hi", cwd: plain, worktree: true, wait_seconds: 0 })
      ).rejects.toThrow(/requires a git repository/);

      const repoA = projectDir(workspace, "repoA");
      const repoB = projectDir(workspace, "repoB");
      makeRepo(repoA);
      makeRepo(repoB);

      const first = await runTool(workspace.app, {
        task: "MODE:slow",
        cwd: repoA,
        worktree: true,
        worktree_name: "feature",
        wait_seconds: 0,
      });
      await expect(
        runTool(workspace.app, {
          task: "MODE:default",
          cwd: repoA,
          worktree: true,
          worktree_name: "feature",
          wait_seconds: 0,
        })
      ).rejects.toThrow(/already in use/);

      const otherRepo = await runTool(workspace.app, {
        task: "MODE:default",
        cwd: repoB,
        worktree: true,
        worktree_name: "feature",
        wait_seconds: 30,
      });
      expect(otherRepo.status).toBe("completed");

      await workspace.app.jobs.cancelJob(first.job_id);
    });
  });
});

describe("git summary", () => {
  it("separates preexisting dirt from files changed by the subagent", async () => {
    await withWorkspace({}, async (workspace) => {
      const repo = projectDir(workspace, "repo");
      makeRepo(repo);
      fs.appendFileSync(path.join(repo, "README.md"), "preexisting edit\n");

      const result = await runTool(workspace.app, {
        task: "MODE:writefile",
        cwd: repo,
        wait_seconds: 30,
      });
      expect(result.status).toBe("completed");
      const summary = result.git_summary!;
      expect(summary.branch).toBe(gitOutput(repo, ["branch", "--show-current"]).trim());
      expect(summary.preexisting_dirty).toContain("README.md");
      expect(summary.changed_files).toContain("fake-changed.txt");
      expect(summary.changed_files).not.toContain("README.md");
    });
  });
});

describe("cancellation", () => {
  it("interrupts a known session before killing the CLI", async () => {
    await withWorkspace({}, async (workspace) => {
      const cwd = projectDir(workspace);
      const started = await runTool(workspace.app, { task: "MODE:slow", cwd, wait_seconds: 0 });
      const id = started.job_id;
      await waitUntil(() => workspace.app.jobs.getJob(id)?.session_id !== null);
      const sessionId = workspace.app.jobs.getJob(id)!.session_id!;

      await workspace.app.jobs.cancelJob(id);
      const job = workspace.app.jobs.getJob(id)!;
      expect(job.status).toBe("cancelled");
      expect(readState(workspace, "interrupts.log")).toContain(sessionId);
      expect(job.child?.exitCode !== null || job.child?.signalCode !== null).toBe(true);
    });
  });

  it("kills directly when the session ID is still unknown", async () => {
    await withWorkspace({}, async (workspace) => {
      const cwd = projectDir(workspace);
      const started = await runTool(workspace.app, {
        task: "MODE:slow-no-session",
        cwd,
        wait_seconds: 0,
      });
      expect(started.session_id).toBeNull();
      await workspace.app.jobs.cancelJob(started.job_id);
      expect(workspace.app.jobs.getJob(started.job_id)!.status).toBe("cancelled");
      expect(readState(workspace, "interrupts.log")).toBe("");
    });
  });

  it("detaches a cancelled wait without killing the worker", async () => {
    await withWorkspace({}, async (workspace) => {
      const cwd = projectDir(workspace);
      const started = await runTool(workspace.app, { task: "MODE:slow", cwd, wait_seconds: 0 });
      await waitUntil(() => workspace.app.jobs.getJob(started.job_id)?.session_id !== null);

      const controller = new AbortController();
      const waiting = jobTool(
        workspace.app,
        { job_id: started.job_id, wait_seconds: 60 },
        controller.signal
      );
      await sleep(100);
      controller.abort();
      const result = await waiting;
      expect(result.status).toBe("running");
      const job = workspace.app.jobs.getJob(started.job_id)!;
      expect(job.child?.exitCode).toBeNull();
      expect(job.child?.signalCode).toBeNull();

      await workspace.app.jobs.cancelJob(started.job_id);
    });
  });

  it("enforces the hard timeout across the whole run", async () => {
    await withWorkspace({}, async (workspace) => {
      const cwd = projectDir(workspace);
      const started = Date.now();
      const result = await runTool(workspace.app, {
        task: "MODE:slow",
        cwd,
        wait_seconds: 20,
        timeout_seconds: 10,
      });
      expect(result.status).toBe("timed_out");
      expect(result.error).toMatch(/Timed out/);
      expect(Date.now() - started).toBeGreaterThanOrEqual(9000);
      expect(readState(workspace, "interrupts.log")).toContain(result.session_id!);
    });
  });

  it("terminates all workers on shutdown", async () => {
    await withWorkspace({}, async (workspace) => {
      const cwd = projectDir(workspace);
      const started = await runTool(workspace.app, { task: "MODE:slow", cwd, wait_seconds: 0 });
      await workspace.app.jobs.shutdown();
      const job = workspace.app.jobs.getJob(started.job_id)!;
      expect(job.status).toBe("cancelled");
      expect(job.child?.exitCode !== null || job.child?.signalCode !== null).toBe(true);
    });
  });

  it("cancels a batch by job_ids and reports unknown ids as not_found", async () => {
    await withWorkspace({}, async (workspace) => {
      const dirA = projectDir(workspace, "a");
      const dirB = projectDir(workspace, "b");
      const first = await runTool(workspace.app, { task: "MODE:slow", cwd: dirA, wait_seconds: 0 });
      const second = await runTool(workspace.app, { task: "MODE:slow", cwd: dirB, wait_seconds: 0 });

      const cancelled = await jobTool(workspace.app, {
        job_ids: [first.job_id, second.job_id, "job_missing"],
        cancel: true,
      });
      if (!("summary" in cancelled)) throw new Error("expected batch result");
      expect(cancelled.summary.cancelled).toBe(2);
      expect(cancelled.summary.not_found).toBe(1);
      expect(cancelled.still_running_ids).toEqual([]);
      expect(workspace.app.jobs.getJob(first.job_id)!.status).toBe("cancelled");
      expect(workspace.app.jobs.getJob(second.job_id)!.status).toBe("cancelled");
    });
  });

  it("does not spawn when shutdown lands before the worker starts", async () => {
    await withWorkspace({}, async (workspace) => {
      const cwd = projectDir(workspace);
      const starting = workspace.app.jobs.start({ task: "MODE:default", cwd });
      await workspace.app.jobs.shutdown();
      await expect(starting).rejects.toThrow(/shutting down/);
      expect(readRuns(workspace)).toHaveLength(0);
    });
  });

  it("does not spawn when cancelled during the pre-spawn dirty-paths capture", async () => {
    await withWorkspace({}, async (workspace) => {
      const repo = projectDir(workspace, "repo");
      makeRepo(repo);
      const manyDir = path.join(repo, "many");
      fs.mkdirSync(manyDir, { recursive: true });
      for (let i = 0; i < 8000; i++) {
        fs.writeFileSync(path.join(manyDir, `f${i}.txt`), "x\n");
      }

      const starting = workspace.app.jobs.start({ task: "MODE:default", cwd: repo });
      let job: ReturnType<JobManager["getJob"]> = workspace.app.jobs.activeJobs()[0];
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        job = workspace.app.jobs.activeJobs()[0];
        if (job && job.child === null) break;
        await sleep(1);
      }
      expect(job).toBeDefined();
      expect(job!.child).toBeNull();

      await workspace.app.jobs.cancelJob(job!.job_id);
      const started = await starting;
      expect(started.status).toBe("cancelled");
      expect(started.child).toBeNull();
      expect(readRuns(workspace)).toHaveLength(0);
    });
  });
});

describe("workspace sessions", () => {
  it("filters to cwd, applies limit after sorting, and merges pending jobs", async () => {
    await withWorkspace({}, async (workspace) => {
      const repo = projectDir(workspace, "repo");
      makeRepo(repo);
      const other = projectDir(workspace, "other");
      const now = Date.now();

      writeStateJson(workspace, "api-sessions.json", {
        data: [
          {
            id: "ses_target_old",
            title: "old",
            agent: "build",
            model: { id: "m", providerID: "p", variant: "max" },
            outcome: "succeeded",
            time: { created: 1, updated: now - 5000 },
            location: { directory: repo },
          },
          {
            id: "ses_unrelated",
            title: "other",
            agent: "build",
            model: { id: "m", providerID: "p" },
            outcome: "succeeded",
            time: { created: 1, updated: now },
            location: { directory: other },
          },
          {
            id: "ses_target_new",
            title: "new",
            agent: "explore",
            model: { id: "m2", providerID: "p", variant: "default" },
            outcome: "failed",
            time: { created: 2, updated: now - 1000 },
            location: { directory: repo },
          },
        ],
        cursor: { previous: null, next: null },
      });

      const pending = await runTool(workspace.app, {
        task: "MODE:slow-no-session",
        cwd: repo,
        wait_seconds: 0,
      });

      const result = await sessionsTool(workspace.app, { cwd: repo, limit: 2 });
      expect(result.cwd).toBe(fs.realpathSync.native(repo));
      expect(result.repo_root).toBe(fs.realpathSync.native(repo));
      expect(result.sessions).toHaveLength(2);
      expect(result.sessions.map((session) => session.session_id)).toContain(null);
      expect(result.sessions[0]!.running_job_id).toBe(pending.job_id);
      expect(result.sessions[0]!.status).toBe("running");
      expect(result.sessions.find((session) => session.session_id === "ses_target_new")!.model).toBe("p/m2");
      expect(result.sessions.find((session) => session.session_id === "ses_unrelated")).toBeUndefined();

      await workspace.app.jobs.cancelJob(pending.job_id);
    });
  });

  it("attaches a running job to an existing session and includes linked worktrees", async () => {
    await withWorkspace({ FAKE_OPENCODE_SESSION_ID: "ses_target" }, async (workspace) => {
      const repo = projectDir(workspace, "repo");
      makeRepo(repo);
      const worktree = path.join(workspace.root, "linked-wt");
      const add = await import("node:child_process").then(({ spawnSync }) =>
        spawnSync("git", ["worktree", "add", "--detach", worktree, "HEAD"], { cwd: repo, encoding: "utf8" })
      );
      expect(add.status).toBe(0);

      writeStateJson(workspace, "api-sessions.json", {
        data: [
          {
            id: "ses_target",
            title: "target",
            agent: "build",
            model: { id: "m", providerID: "p" },
            outcome: "succeeded",
            time: { created: 1, updated: 1 },
            location: { directory: repo },
          },
          {
            id: "ses_wt",
            title: "worktree session",
            agent: "build",
            model: { id: "m", providerID: "p" },
            outcome: "succeeded",
            time: { created: 2, updated: 2 },
            location: { directory: worktree },
          },
        ],
        cursor: { previous: null, next: null },
      });

      const running = await runTool(workspace.app, {
        task: "MODE:slow",
        cwd: repo,
        session_id: "ses_target",
        wait_seconds: 0,
      });
      await waitUntil(() => workspace.app.jobs.getJob(running.job_id)?.session_id === "ses_target");

      const result = await sessionsTool(workspace.app, { cwd: repo, limit: 20 });
      const target = result.sessions.find((session) => session.session_id === "ses_target")!;
      expect(target.running_job_id).toBe(running.job_id);
      expect(target.status).toBe("running");
      const wt = result.sessions.find((session) => session.session_id === "ses_wt")!;
      expect(wt.is_worktree).toBe(true);

      await workspace.app.jobs.cancelJob(running.job_id);
    });
  });

  it("includes main-root and linked-worktree sessions when queried from a subdirectory", async () => {
    await withWorkspace({}, async (workspace) => {
      const repo = projectDir(workspace, "repo");
      makeRepo(repo);
      const worktree = path.join(workspace.root, "linked-wt");
      const add = await import("node:child_process").then(({ spawnSync }) =>
        spawnSync("git", ["worktree", "add", "--detach", worktree, "HEAD"], { cwd: repo, encoding: "utf8" })
      );
      expect(add.status).toBe(0);
      const other = projectDir(workspace, "other");

      writeStateJson(workspace, "api-sessions.json", {
        data: [
          {
            id: "ses_main",
            title: "main",
            time: { created: 1, updated: 3 },
            location: { directory: repo },
          },
          {
            id: "ses_wt",
            title: "worktree",
            time: { created: 1, updated: 2 },
            location: { directory: worktree },
          },
          {
            id: "ses_unrelated",
            title: "other",
            time: { created: 1, updated: 4 },
            location: { directory: other },
          },
        ],
        cursor: { previous: null, next: null },
      });

      const subdir = path.join(repo, "packages", "web");
      fs.mkdirSync(subdir, { recursive: true });
      const fromSubdir = await sessionsTool(workspace.app, { cwd: subdir, limit: 20 });
      expect(fromSubdir.sessions.map((session) => session.session_id).sort()).toEqual(["ses_main", "ses_wt"]);

      const wtSubdir = path.join(worktree, "packages", "web");
      fs.mkdirSync(wtSubdir, { recursive: true });
      const fromWtSubdir = await sessionsTool(workspace.app, { cwd: wtSubdir, limit: 20 });
      expect(fromWtSubdir.sessions.map((session) => session.session_id).sort()).toEqual(["ses_main", "ses_wt"]);
    });
  });

  it("pages through the global API before filtering and slicing", async () => {
    await withWorkspace({}, async (workspace) => {
      const repo = projectDir(workspace, "repo");
      makeRepo(repo);
      writeStateJson(workspace, "api-sessions.json", {
        data: [
          {
            id: "ses_page_1",
            title: "one",
            time: { created: 1, updated: 2 },
            location: { directory: repo },
          },
        ],
        cursor: { previous: null, next: "page-two" },
      });
      writeStateJson(workspace, "api-sessions-pages.json", {
        "page-two": {
          data: [
            {
              id: "ses_page_2",
              title: "two",
              time: { created: 3, updated: 4 },
              location: { directory: repo },
            },
          ],
          cursor: { previous: "page-one", next: null },
        },
      });
      const result = await sessionsTool(workspace.app, { cwd: repo, limit: 20 });
      expect(result.sessions.map((session) => session.session_id).sort()).toEqual([
        "ses_page_1",
        "ses_page_2",
      ]);
    });
  });

  it("falls back to session list when the service API is unavailable", async () => {
    await withWorkspace({ FAKE_OPENCODE_API_ERROR: "1" }, async (workspace) => {
      const repo = projectDir(workspace, "repo");
      const other = projectDir(workspace, "other");
      writeStateJson(workspace, "session-list.json", [
        { id: "ses_a", title: "A", updated: 10, created: 1, directory: repo },
        { id: "ses_b", title: "B", updated: 20, created: 1, directory: other },
      ]);
      const result = await sessionsTool(workspace.app, { cwd: repo, limit: 20 });
      expect(result.sessions.map((session) => session.session_id)).toEqual(["ses_a"]);
      expect(result.sessions[0]!.agent).toBeNull();
    });
  });

  it("parses BOM-prefixed session payloads on Windows", async () => {
    await withWorkspace(
      { FAKE_OPENCODE_BOM: "1", FAKE_OPENCODE_API_ERROR: "1" },
      async (workspace) => {
        const cwd = projectDir(workspace);
        writeStateJson(workspace, "session-list.json", [
          { id: "ses_bom", title: "BOM", updated: 1, created: 1, directory: cwd },
        ]);
        const result = await sessionsTool(workspace.app, { cwd, limit: 20 });
        expect(result.sessions[0]!.session_id).toBe("ses_bom");
      }
    );
  });
});
