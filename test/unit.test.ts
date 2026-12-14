import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { ToolError } from "../src/errors.js";
import {
  canonicalizeExistingDir,
  canonicalizeExistingFile,
  isSameOrAncestor,
  pathsRelated,
  relativeInside,
} from "../src/util/paths.js";
import { createRedactor } from "../src/util/redact.js";
import { utf8PrefixLength, utf8SlicePrefix } from "../src/util/utf8.js";
import { classifyAgentReadOnly } from "../src/opencode/agents.js";
import { EventAccumulator, LineSplitter } from "../src/opencode/events.js";
import { parseCliVersion, resolveOpencodeBinary, unwrapWindowsShim } from "../src/opencode/bin.js";
import fixtureAgents from "../fixtures/debug-agents.stdout.txt?raw";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-worker-unit-"));

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("configuration clamping", () => {
  it("clamps output and concurrency bounds", () => {
    const tiny = loadConfig({
      OPENCODE_MCP_MAX_OUTPUT_BYTES: "10",
      OPENCODE_MCP_MAX_CONCURRENT: "99",
    });
    expect(tiny.maxOutputBytes).toBe(1024);
    expect(tiny.maxConcurrent).toBe(5);

    const huge = loadConfig({
      OPENCODE_MCP_MAX_OUTPUT_BYTES: "999999",
      OPENCODE_MCP_MAX_CONCURRENT: "0",
    });
    expect(huge.maxOutputBytes).toBe(65536);
    expect(huge.maxConcurrent).toBe(1);
  });
});

describe("path canonicalization", () => {
  it("requires an existing directory and never falls back to process.cwd", () => {
    expect(() => canonicalizeExistingDir("")).toThrow(ToolError);
    expect(() => canonicalizeExistingDir(path.join(root, "missing"))).toThrow(/does not exist/);
    const file = path.join(root, "file.txt");
    fs.writeFileSync(file, "x");
    expect(() => canonicalizeExistingDir(file)).toThrow(/not a directory/);
  });

  it("rejects a relative cwd instead of resolving it against process.cwd", () => {
    expect(() => canonicalizeExistingDir(".")).toThrow(/absolute/);
    expect(() => canonicalizeExistingDir("some/relative/dir")).toThrow(/absolute/);
  });

  it("resolves relative files against an explicit base dir, and rejects them without one", () => {
    const dir = path.join(root, "files");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "a.ts"), "x");
    expect(() => canonicalizeExistingFile("a.ts")).toThrow(/absolute/);
    expect(canonicalizeExistingFile("a.ts", "file", dir).path).toBe(fs.realpathSync.native(path.join(dir, "a.ts")));
    expect(canonicalizeExistingFile(path.join(dir, "a.ts")).path).toBe(fs.realpathSync.native(path.join(dir, "a.ts")));
  });

  it("treats a legitimate ..foo filename as inside, but a real parent escape as outside", () => {
    const dir = path.join(root, "dotdot");
    fs.mkdirSync(dir, { recursive: true });
    expect(relativeInside(dir, path.join(dir, "..foo.ts"))).toBe("..foo.ts");
    expect(relativeInside(dir, path.join(dir, ".."))).toBeNull();
    expect(relativeInside(dir, path.join(root, "outside.ts"))).toBeNull();
    expect(relativeInside(dir, dir)).toBeNull();
  });

  it("canonicalizes real paths and compares nested paths by separator boundary", () => {
    const dir = path.join(root, "workspace");
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    const resolved = canonicalizeExistingDir(dir);
    expect(resolved.path.endsWith("workspace")).toBe(true);
    expect(isSameOrAncestor(resolved.key, `${resolved.key}/src`)).toBe(true);
    expect(isSameOrAncestor(resolved.key, `${resolved.key}-other`)).toBe(false);
    expect(pathsRelated(`${resolved.key}/src`, resolved.key)).toBe(true);
    expect(relativeInside(dir, path.join(dir, "src", "a.ts"))).toBe(path.join("src", "a.ts"));
    expect(relativeInside(dir, path.join(root, "outside.ts"))).toBeNull();
  });
});

describe("redaction", () => {
  it("redacts secret-like env values of length >= 8 and always OPENCODE_API_KEY", () => {
    const redactor = createRedactor({
      SOME_API_KEY: "supersecretvalue123",
      GITHUB_TOKEN: "fake-token-value-123",
      SHORT_TOKEN: "short",
      OPENCODE_API_KEY: "tiny",
      NORMAL_VALUE: "hello",
    });
    const output = redactor.redact("a supersecretvalue123 b fake-token-value-123 c tiny d short e hello");
    expect(output).not.toContain("supersecretvalue123");
    expect(output).not.toContain("fake-token-value-123");
    expect(output).toContain("[REDACTED]");
    expect(output).not.toContain("tiny");
    expect(output).toContain("short");
    expect(output).toContain("hello");
  });
});

describe("utf8 slicing", () => {
  it("never splits a multi-byte character", () => {
    const buffer = Buffer.from("aé🙂b", "utf8");
    const cut = buffer.length - 2;
    const length = utf8PrefixLength(buffer.subarray(0, cut), true);
    const text = buffer.subarray(0, length).toString("utf8");
    expect(text).toBe("aé");
    const sliced = utf8SlicePrefix(buffer, cut);
    expect(sliced.text).toBe("aé");
  });
});

describe("agent read-only classification", () => {
  const agents = JSON.parse(fixtureAgents) as Array<Record<string, unknown>>;
  const byId = (id: string) => agents.find((agent) => agent.id === id)!;

  it("classifies built-in build/explore/plan from the real v2.5.1 fixture", () => {
    // explore allows shell and plan allows edits under the plan directory in
    // the real fixture, so neither is read-only under the strict rule; only
    // an explicit OPENCODE_MCP_READONLY_AGENTS entry (or a deny-all custom
    // agent) exempts an agent from write locks.
    expect(classifyAgentReadOnly(byId("build") as never, [])).toBe(false);
    expect(classifyAgentReadOnly(byId("explore") as never, [])).toBe(false);
    expect(classifyAgentReadOnly(byId("plan") as never, [])).toBe(false);
    expect(classifyAgentReadOnly(byId("explore") as never, ["explore"])).toBe(true);
    // The hidden summary agent denies everything workspace-wide last.
    expect(classifyAgentReadOnly(byId("summary") as never, [])).toBe(true);
  });

  it("requires both edit and shell/bash to be denied for custom agents", () => {
    expect(
      classifyAgentReadOnly(
        {
          id: "custom-readonly",
          permissions: [
            { action: "*", resource: "*", effect: "allow" },
            { action: "edit", resource: "*", effect: "deny" },
            { action: "shell", resource: "*", effect: "deny" },
          ],
        },
        []
      )
    ).toBe(true);
    expect(
      classifyAgentReadOnly(
        {
          id: "custom-shell",
          permissions: [
            { action: "*", resource: "*", effect: "allow" },
            { action: "edit", resource: "*", effect: "deny" },
            { action: "shell", resource: "*", effect: "allow" },
          ],
        },
        []
      )
    ).toBe(false);
    expect(classifyAgentReadOnly({ id: "unknown" }, [])).toBe(false);
    expect(classifyAgentReadOnly({ id: "configured" }, ["configured"])).toBe(true);
  });

  it("disqualifies resource-scoped allow/ask rules after a workspace deny", () => {
    const scopedAllow = {
      id: "custom-scoped",
      permissions: [
        { action: "*", resource: "*", effect: "allow" },
        { action: "edit", resource: "*", effect: "deny" },
        { action: "edit", resource: "src/**", effect: "allow" },
        { action: "shell", resource: "*", effect: "deny" },
      ],
    };
    expect(classifyAgentReadOnly(scopedAllow as never, [])).toBe(false);

    const scopedShellAllow = {
      id: "custom-scoped-shell",
      permissions: [
        { action: "*", resource: "*", effect: "deny" },
        { action: "shell", resource: "git *", effect: "allow" },
      ],
    };
    expect(classifyAgentReadOnly(scopedShellAllow as never, [])).toBe(false);

    const askShell = {
      id: "custom-ask",
      permissions: [
        { action: "edit", resource: "*", effect: "deny" },
        { action: "shell", resource: "*", effect: "ask" },
      ],
    };
    expect(classifyAgentReadOnly(askShell as never, [])).toBe(false);
  });

  it("allows a scoped allow only when a later workspace deny overrides it", () => {
    const overridden = {
      id: "custom-overridden",
      permissions: [
        { action: "edit", resource: "src/**", effect: "allow" },
        { action: "*", resource: "*", effect: "deny" },
      ],
    };
    expect(classifyAgentReadOnly(overridden as never, [])).toBe(true);

    const bashDenied = {
      id: "custom-bash",
      permissions: [
        { action: "*", resource: "*", effect: "allow" },
        { action: "edit", resource: "*", effect: "deny" },
        { action: "bash", resource: "*", effect: "deny" },
      ],
    };
    expect(classifyAgentReadOnly(bashDenied as never, [])).toBe(true);

    const scopedOnlyDenies = {
      id: "custom-scoped-denies",
      permissions: [
        { action: "edit", resource: "src/**", effect: "deny" },
        { action: "shell", resource: "ls *", effect: "deny" },
      ],
    };
    expect(classifyAgentReadOnly(scopedOnlyDenies as never, [])).toBe(false);
  });
});

describe("NDJSON parsing", () => {
  it("splits chunks on newlines and preserves multi-byte characters", () => {
    const splitter = new LineSplitter();
    const lines = [
      JSON.stringify({ type: "text", sessionID: "ses_x", part: { messageID: "m", text: "hé🙂" } }),
      JSON.stringify({ type: "text", sessionID: "ses_x", part: { messageID: "m", text: "llo" } }),
    ];
    const bytes = Buffer.from(`${lines.join("\r\n")}\r\n`, "utf8");
    const middle = Math.floor(bytes.length / 2);
    const first = splitter.push(bytes.subarray(0, middle));
    const second = splitter.push(bytes.subarray(middle));
    expect([...first, ...second]).toEqual(lines);
  });

  it("caps retained text and releases it on clearText", () => {
    const accumulator = new EventAccumulator();
    const line = (text: string) =>
      JSON.stringify({ type: "text", sessionID: "ses_x", part: { messageID: "m", type: "text", text } });
    accumulator.ingestLine(line("a".repeat(600_000)));
    accumulator.ingestLine(line("b".repeat(600_000)));
    accumulator.ingestLine(line("c".repeat(600_000)));
    expect(accumulator.outputText().length).toBeLessThanOrEqual(1_000_000);
    expect(accumulator.outputText()).toContain("a".repeat(1000));
    accumulator.clearText();
    expect(accumulator.outputText()).toBe("");
  });
});

describe("binary discovery", () => {
  it("uses OPENCODE_BIN with .mjs through the Node executable", () => {
    const script = path.join(root, "opencode.js");
    fs.writeFileSync(script, "console.log('x')");
    const binary = resolveOpencodeBinary({ OPENCODE_BIN: script }, process.platform);
    expect(binary.displayPath).toBe(path.resolve(script));
    expect(binary.command).toBe(process.execPath);
    expect(binary.argsPrefix).toEqual([path.resolve(script)]);
  });

  it("unwraps Windows cmd shims without cmd.exe", () => {
    const dir = path.join(root, "shim");
    fs.mkdirSync(dir, { recursive: true });
    const exe = path.join(dir, "opencode.exe");
    fs.writeFileSync(exe, "binary");
    const shim = path.join(dir, "opencode.cmd");
    fs.writeFileSync(shim, '@ECHO off\r\n"%~dp0\\opencode.exe" %*\r\n');
    const binary = unwrapWindowsShim(shim);
    expect(binary?.command).toBe(exe);
    expect(binary?.argsPrefix).toEqual([]);
  });

  it("unwraps a real npm-style shim to its extensionless node entrypoint", () => {
    const dir = path.join(root, "npm-shim");
    fs.mkdirSync(path.join(dir, "node_modules", "pkg", "bin"), { recursive: true });
    const entry = path.join(dir, "node_modules", "pkg", "bin", "opencode");
    fs.writeFileSync(entry, "#!/usr/bin/env node\nconsole.log('x')\n");
    const shim = path.join(dir, "opencode.cmd");
    fs.writeFileSync(
      shim,
      '@ECHO off\r\nSETLOCAL\r\nCALL :find_dp0\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n)\r\n"%_prog%"  "%dp0%\\node_modules\\pkg\\bin\\opencode" %*\r\n'
    );
    const binary = unwrapWindowsShim(shim);
    expect(binary?.command).toBe(process.execPath);
    expect(binary?.argsPrefix).toEqual([entry]);
  });

  it.skipIf(process.platform !== "win32")("finds the newest Windows Desktop CLI install", () => {
    const appData = path.join(root, "appdata");
    for (const version of ["2.4.0-x64", "2.5.1-x64"]) {
      const dir = path.join(appData, "ai.opencode.desktop", "cli", version);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "opencode-cli.exe"), "bin");
    }
    const binary = resolveOpencodeBinary(
      { APPDATA: appData, LOCALAPPDATA: path.join(root, "missing-local"), PATH: "" },
      "win32"
    );
    expect(binary.displayPath).toContain("2.5.1-x64");
    expect(binary.source).toBe("OpenCode Desktop install");
  });

  it("parses the CLI version", () => {
    expect(parseCliVersion("opencode v2.5.1\n")).toBe("2.5.1");
    expect(parseCliVersion("nope")).toBeNull();
  });
});
