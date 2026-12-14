#!/usr/bin/env node
/* Fake OpenCode CLI used by the test suite. It mimics the v2.5.1 surface
 * the MCP server depends on: run NDJSON, api session/interrupt, session list,
 * models, debug agents/paths, service status. */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const args = process.argv.slice(2);
const stateDir = process.env.FAKE_OPENCODE_STATE || path.join(process.cwd(), ".fake-opencode");
fs.mkdirSync(stateDir, { recursive: true });

function statePath(name) {
  return path.join(stateDir, name);
}

function readText(name, fallback = "") {
  try {
    return fs.readFileSync(statePath(name), "utf8");
  } catch {
    return fallback;
  }
}

function readJson(name, fallback) {
  try {
    return JSON.parse(readText(name));
  } catch {
    return fallback;
  }
}

function append(name, text) {
  fs.appendFileSync(statePath(name), text);
}

function exitWith(code, stderr = "") {
  if (stderr) process.stderr.write(stderr.endsWith("\n") ? stderr : `${stderr}\n`);
  process.exit(code);
}

function printMaybeBom(text) {
  if (process.env.FAKE_OPENCODE_BOM === "1") process.stdout.write("\uFEFF");
  process.stdout.write(text);
}

if (args[0] === "--version") {
  printMaybeBom(`${process.env.FAKE_OPENCODE_VERSION || "opencode"} v${process.env.FAKE_OPENCODE_SEMVER || "2.5.1"}\n`);
  process.exit(0);
}

if (args[0] === "service" && args[1] === "status") {
  const status = readText("service-status.txt", "http://127.0.0.1:28894\n").trim();
  if (status.toLowerCase() === "stopped") {
    exitWith(1, "service not running");
  }
  printMaybeBom(`${status}\n`);
  process.exit(0);
}

if (args[0] === "debug" && args[1] === "paths") {
  printMaybeBom(readText("paths.txt", "home       /tmp/home\ndata       /tmp/data\ncache      /tmp/cache\nconfig     /tmp/config\nstate      /tmp/state\ntmp        /tmp/tmp\nlog        /tmp/log\ndb         /tmp/opencode.db\n"));
  process.exit(0);
}

if (args[0] === "debug" && args[1] === "agents") {
  if (process.env.FAKE_OPENCODE_AGENTS_ERROR === "1") exitWith(1, "agents unavailable");
  printMaybeBom(readText("agents.json", "[]"));
  process.exit(0);
}

if (args[0] === "models") {
  if (process.env.FAKE_OPENCODE_MODELS_ERROR === "1") exitWith(1, "models unavailable");
  printMaybeBom(readText("models.txt", "opencode/deepseek-v4.1-flash-free\nopencode-go/glm-5.4\n"));
  process.exit(0);
}

if (args[0] === "session" && args[1] === "list") {
  printMaybeBom(readText("session-list.json", "[]"));
  process.exit(0);
}

if (args[0] === "api") {
  const method = (args[1] || "").toUpperCase();
  const apiPath = args[2] || "";
  if (method === "GET" && apiPath.startsWith("/api/session")) {
    if (process.env.FAKE_OPENCODE_API_ERROR === "1") {
      exitWith(1, "UnauthorizedError: missing bearer token");
    }
    const q = apiPath.split("?").slice(1).join("?");
    const cursor = q ? new URLSearchParams(q).get("cursor") : null;
    if (cursor) {
      const pages = readJson("api-sessions-pages.json", null);
      if (pages && pages[cursor]) {
        printMaybeBom(JSON.stringify(pages[cursor]));
        process.exit(0);
      }
      printMaybeBom(JSON.stringify({ data: [], cursor: { previous: null, next: null } }));
      process.exit(0);
    }
    printMaybeBom(readText("api-sessions.json", JSON.stringify({ data: [], cursor: { previous: null, next: null } })));
    process.exit(0);
  }
  if (method === "GET" && apiPath === "/api/info") {
    printMaybeBom(readText("api-info.json", JSON.stringify({ version: process.env.FAKE_OPENCODE_SEMVER || "2.5.1" })));
    process.exit(0);
  }
  const interruptMatch = apiPath.match(/^\/api\/session\/([^/]+)\/interrupt$/);
  if (method === "POST" && interruptMatch) {
    const sessionId = decodeURIComponent(interruptMatch[1]);
    append("interrupts.log", `${sessionId}\n`);
    fs.writeFileSync(statePath(`interrupt-${sessionId}`), "1");
    printMaybeBom(JSON.stringify({ interrupted: true }));
    process.exit(0);
  }
  exitWith(1, `HTTP 404 Not Found: ${method} ${apiPath}`);
}

if (args[0] === "run") {
  let input = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    input += chunk;
  });
  process.stdin.on("end", () => runCommand(input));
  process.stdin.on("error", () => runCommand(input));
} else {
  exitWith(1, `fake opencode: unsupported command: ${args.join(" ")}`);
}

function flag(name) {
  const prefix = `--${name}=`;
  const found = args.find((value) => value.startsWith(prefix));
  return found ? found.slice(prefix.length) : null;
}

function hasFlag(name) {
  return args.includes(`--${name}`);
}

function makeSessionId() {
  return process.env.FAKE_OPENCODE_SESSION_ID || `ses_fake_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function emit(event) {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

function runCommand(prompt) {
  const sessionArg = flag("session");
  const fork = hasFlag("fork");
  const worktree = flag("worktree");
  const modeMatch = prompt.match(/MODE:([a-z-]+)/);
  const mode = modeMatch ? modeMatch[1] : process.env.FAKE_OPENCODE_RUN_MODE || "default";
  const sessionId = sessionArg && !fork ? sessionArg : makeSessionId();
  const record = {
    at: Date.now(),
    pid: process.pid,
    args,
    cwd: process.cwd(),
    prompt,
    promptLength: prompt.length,
    sessionArg,
    fork,
    worktree,
    mode,
  };
  append("runs.jsonl", `${JSON.stringify(record)}\n`);

  if (worktree && process.env.FAKE_OPENCODE_CREATE_WORKTREE === "1") {
    const name = worktree === "true" ? `wt-${process.pid}` : worktree;
    const wtPath = path.join(stateDir, "worktrees", name);
    spawnSync("git", ["worktree", "add", "--detach", wtPath, "HEAD"], { cwd: process.cwd(), stdio: "ignore" });
    if (mode === "worktree-write") {
      try {
        fs.writeFileSync(path.join(wtPath, "worktree-change.txt"), "worktree\n");
      } catch {
        // ignore
      }
    }
  }

  const prefixDelay = Number(process.env.FAKE_OPENCODE_EVENT_DELAY_MS || "10");
  const startDelay = Number(process.env.FAKE_OPENCODE_START_DELAY_MS || "0");
  const messageId = `msg_fake_${process.pid}`;

  const start = () => {
    const includeSession = mode !== "slow-no-session" && mode !== "no-session";
    if (includeSession) {
      emit({
        type: "step_start",
        timestamp: Date.now(),
        sessionID: sessionId,
        part: { id: `prt_${process.pid}`, sessionID: sessionId, messageID: messageId, type: "step-start" },
      });
    }

    if (mode === "slow" || mode === "slow-no-session") {
      const marker = statePath(`interrupt-${sessionId}`);
      const tick = () => {
        if (fs.existsSync(marker)) {
          emit({
            type: "error",
            timestamp: Date.now(),
            ...(includeSession ? { sessionID: sessionId } : {}),
            error: { type: "aborted", message: "Session interrupted: user" },
          });
          emit({
            type: "step_finish",
            timestamp: Date.now(),
            ...(includeSession ? { sessionID: sessionId } : {}),
            part: { id: `prt_${process.pid}_finish`, messageID: messageId, type: "step-finish", reason: "error" },
          });
          process.exit(1);
        }
        setTimeout(tick, 100);
      };
      setTimeout(tick, 100);
      return;
    }

    const finish = (reason = "stop") => {
      emit({
        type: "step_finish",
        timestamp: Date.now(),
        ...(includeSession ? { sessionID: sessionId } : {}),
        part: { id: `prt_${process.pid}_finish`, sessionID: sessionId, messageID: messageId, type: "step-finish", reason },
      });
    };

    if (mode === "echo") {
      emit({
        type: "text",
        timestamp: Date.now(),
        sessionID: sessionId,
        part: { id: `prt_${process.pid}_text`, sessionID: sessionId, messageID: messageId, type: "text", text: prompt },
      });
      finish();
      process.exit(0);
    }

    if (mode === "large") {
      const size = Number(process.env.FAKE_OPENCODE_LARGE_BYTES || "50000");
      const unit = process.env.FAKE_OPENCODE_LARGE_UNIT || "é🙂";
      let text = "";
      while (Buffer.byteLength(text, "utf8") < size) text += unit;
      emit({
        type: "text",
        timestamp: Date.now(),
        sessionID: sessionId,
        part: { id: `prt_${process.pid}_text`, sessionID: sessionId, messageID: messageId, type: "text", text },
      });
      finish();
      process.exit(0);
    }

    if (mode === "tool") {
      emit({
        type: "tool_use",
        timestamp: Date.now(),
        sessionID: sessionId,
        part: {
          partID: `prt_${process.pid}_tool`,
          sessionID: sessionId,
          messageID: messageId,
          type: "tool",
          tool: "edit",
          state: { status: "completed", input: { path: "x" }, output: "ok" },
        },
      });
      emit({
        type: "text",
        timestamp: Date.now(),
        sessionID: sessionId,
        part: { id: `prt_${process.pid}_text`, sessionID: sessionId, messageID: messageId, type: "text", text: "TOOL_DONE" },
      });
      finish();
      process.exit(0);
    }

    if (mode === "writefile") {
      fs.writeFileSync(path.join(process.cwd(), "fake-changed.txt"), "changed\n");
      emit({
        type: "text",
        timestamp: Date.now(),
        sessionID: sessionId,
        part: { id: `prt_${process.pid}_text`, sessionID: sessionId, messageID: messageId, type: "text", text: "WROTE" },
      });
      finish();
      process.exit(0);
    }

    if (mode === "error") {
      emit({
        type: "error",
        timestamp: Date.now(),
        sessionID: sessionId,
        error: { type: "provider.no-route", message: "Model unavailable: no-such-provider/no-such-model" },
      });
      process.exit(1);
    }

    if (mode === "fail") {
      process.stderr.write("fake failure: auth token TEST_API_KEY=supersecretvalue123\n");
      process.exit(2);
    }

    emit({
      type: "text",
      timestamp: Date.now(),
      sessionID: sessionId,
      part: { id: `prt_${process.pid}_text`, sessionID: sessionId, messageID: messageId, type: "text", text: `FAKE_DONE ${prompt.slice(0, 40)}` },
    });
    finish();
    process.exit(0);
  };

  setTimeout(() => {
    if (prefixDelay > 0) setTimeout(start, prefixDelay);
    else start();
  }, startDelay);
}
