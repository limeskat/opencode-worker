# opencode-worker

A lean, brain-only Model Context Protocol (MCP) server that lets an
orchestrator model (for example, Google Antigravity or Gemini) delegate
autonomous codebase work to OpenCode subagents. The orchestrator plans and
synthesizes; OpenCode models explore, edit, build, and test.

- **Six tools only** — no file-read, grep, glob, symbol, or config-mutation tools
  leakage into the orchestrator context.
- **Strict workspace scoping** — `cwd` is mandatory and verified. The server never
  falls back to `process.cwd()`, a home directory, or a default workspace.
- **Explicit session control** — discover workspace sessions, continue one, fork
  one, or start fresh.
- **Async by design** — wait up to 150s, return `status: "running"`, collect by
  `job_id` or batch, read spilled logs without host file tools, cancel cleanly.
- **Full-access subagents by default** (`--auto`), with `worktree` isolation for
  parallel writes in one repository.
- **Windows + Linux**, OpenCode v2.5.1+.

## Requirements

- Node.js 20+ (tested on Node 24)
- OpenCode v2.5.1 or newer
- Windows (including OpenCode Desktop) or Linux (macOS is not currently
  supported or tested)

On Windows, OpenCode Desktop installs the CLI outside `PATH` at:

```
%APPDATA%\ai.opencode.desktop\cli\<version>\opencode-cli.exe
```

The server discovers it automatically (highest installed version), or you can
pin it with `OPENCODE_BIN`.

## Install

```bash
git clone https://github.com/limeskat/opencode-worker.git
cd opencode-worker
npm install
npm run build
```

The MCP entrypoint is `dist/index.js`. You can also install it globally:

```bash
npm install -g .
```

Then use either the installed `opencode-worker` command or
`node /absolute/path/to/opencode-worker/dist/index.js` in your MCP config.

## MCP configuration

Antigravity reads MCP servers from:

- Workspace: `<project>/.agents/mcp_config.json`
- Global: `~/.gemini/config/mcp_config.json`

### Windows

```json
{
  "mcpServers": {
    "opencode-worker": {
      "command": "node",
      "args": ["D:\\path\\to\\opencode-worker\\dist\\index.js"],
      "env": {
        "OPENCODE_BIN": "C:\\Users\\<you>\\AppData\\Roaming\\ai.opencode.desktop\\cli\\2.5.1-x64\\opencode-cli.exe",
        "OPENCODE_MCP_DEFAULT_MODEL": "opencode-go/deepseek-v4.1-flash"
      }
    }
  }
}
```

`OPENCODE_BIN` is optional. Without it the server checks `PATH`, then the newest
Windows Desktop install, then `%LOCALAPPDATA%\Programs\ai.opencode.desktop`, then
unwraps a `.cmd` shim as a last resort.

### Linux

```json
{
  "mcpServers": {
    "opencode-worker": {
      "command": "node",
      "args": ["/opt/opencode-worker/dist/index.js"],
      "env": {
        "OPENCODE_BIN": "/home/<you>/.opencode/bin/opencode",
        "OPENCODE_MCP_DEFAULT_MODEL": "opencode-go/deepseek-v4.1-flash"
      }
    }
  }
}
```

Restart the conversation/agent after changing MCP configuration.

## Companion skill

The skill teaches the orchestrator to stay in its lane, pass `cwd`, reuse or
reset sessions intentionally, fan out safely, and read logs through the MCP
server. Install the whole folder, not just the file.

**Workspace scope (recommended; commit it):**

```text
<your-project>/.agents/skills/opencode-worker/SKILL.md
```

```powershell
# Windows PowerShell
New-Item -ItemType Directory -Force "<project>\.agents\skills\opencode-worker"
Copy-Item "D:\path\to\opencode-worker\skill\opencode-worker\SKILL.md" "<project>\.agents\skills\opencode-worker\SKILL.md"
```

```bash
# Linux
mkdir -p <project>/.agents/skills/opencode-worker
cp /opt/opencode-worker/skill/opencode-worker/SKILL.md <project>/.agents/skills/opencode-worker/
```

**Global scope (all projects):**

- App/IDE: `~/.gemini/config/skills/opencode-worker/SKILL.md`
- Antigravity IDE legacy: `~/.gemini/antigravity/skills/opencode-worker/SKILL.md`
- Antigravity CLI: `~/.gemini/antigravity-cli/skills/opencode-worker/SKILL.md`
- Antigravity CLI shared: `~/.gemini/skills/opencode-worker/SKILL.md`

Antigravity requires `SKILL.md` directly inside the skill folder and only scans
one level deep.

## Tool surface

| Tool | Purpose |
| --- | --- |
| `opencode_run` | Start a subagent, continue/fork a session, or start a worktree session. Returns a job payload, `status: "running"` after `wait_seconds`. |
| `opencode_job` | Wait/collect one or many jobs (`all`/`any`), cancel, list active slots/jobs, or read spilled output in UTF-8-safe slices. |
| `opencode_sessions` | List sessions for the project containing `cwd` (recorded at any of its worktree roots), merging active MCP jobs (including pending ones without a session ID). |
| `opencode_models` | Discover provider/model IDs, optional case-insensitive filter. |
| `opencode_agents` | Discover agents, hidden filtering, and dynamic `read_only` classification. |
| `opencode_health` | Resolved binary, CLI version, service URL/status, version mismatch warning, active slots, paths, SQLite recovery state. |

Typical flow:

```text
opencode_sessions({ cwd })
opencode_run({ task, cwd, session_id?, agent?, model?, wait_seconds: 120 })
opencode_job({ job_id, wait_seconds: 120 })       # if still running
opencode_job({ job_id, read_log: true })           # if truncated
opencode_job({ cancel: true, job_id })             # if abandoning
```

Parallel fan-out:

```text
opencode_run({ task, cwd, wait_seconds: 0 })
opencode_run({ task, cwd, wait_seconds: 0 })
opencode_job({ job_ids: [a, b], wait_mode: "any", wait_seconds: 120 })
```

Parallel writes in one repository require separate worktrees:

```text
opencode_run({ task, cwd, worktree: true, worktree_name: "feature-a", wait_seconds: 0 })
opencode_run({ task, cwd, worktree: true, worktree_name: "feature-b", wait_seconds: 0 })
```

Continue inside a worktree with `cwd: worktree_path` and the returned
`session_id` (`worktree: false`). The server **never deletes worktrees**, so
uncommitted edits are never lost.

## Environment variables

| Variable | Default | Meaning |
| --- | --- | --- |
| `OPENCODE_BIN` | auto-discover | Explicit OpenCode CLI path (`.exe`, executable, `.js`/`.mjs` entrypoint). |
| `OPENCODE_MCP_DEFAULT_MODEL` | OpenCode default | Fallback `provider/model` or `provider/model#variant`. |
| `OPENCODE_MCP_STANDALONE` | off | Pass `--standalone` to runs and session-list fallback. |
| `OPENCODE_MCP_ARCHIVED` | off | Pass `--archived` for fresh sessions so scripted runs stay out of session lists. |
| `OPENCODE_MCP_MAX_OUTPUT_BYTES` | `16384` | Inline output cap, clamped `1024..65536`; overflow spills to disk. |
| `OPENCODE_MCP_MAX_CONCURRENT` | `3` | Concurrency slots, hard cap `5`. |
| `OPENCODE_MCP_READONLY_AGENTS` | empty | Comma-separated extra read-only agent IDs. |

Job metadata is retained for 2 hours or 100 finished jobs (oldest terminal jobs
evicted first; running jobs are never evicted). Spilled logs live under
`%LOCALAPPDATA%\opencode-worker\jobs` on Windows or
`${XDG_CACHE_HOME:-~/.cache}/opencode-worker/jobs` on Linux, pruned to the latest
50 files. Configuration comes from the MCP host's `env` block (see above); the
server does not load `.env` files.

## Behavior details

- **Workspace validation:** every `cwd` must be an absolute path to an existing
  directory; it is realpath-resolved (relative values are rejected, never
  resolved against the server's `process.cwd()`). Relative `files` entries are
  resolved against the validated `cwd` before realpath confinement. On
  Windows, full-path comparisons are lowercased.
- **Concurrency:** a slot wait of up to 2 seconds, then a `Busy` error listing
  active jobs. The orchestrator decides whether to wait or cancel.
- **Write locks:** write-capable non-worktree runs conflict when their cwds or
  git roots are equal/ancestor/descendant, so concurrent writes to `D:\repo`
  and `D:\repo\packages\web` conflict — including mixed git/non-git trees
  (non-git `D:\projects` vs git `D:\projects\repo`) and nested git
  repositories. Read-only agents and worktree runs are exempt.
- **Read-only classification:** an agent is read-only only when listed in
  `OPENCODE_MCP_READONLY_AGENTS` or when every `edit`/`shell` permission —
  including resource-scoped rules, with `ask` counting as allow under
  `--auto` — effectively denies it. Built-in `explore` (shell allowed) and
  `plan` (plan-directory edits allowed) are therefore write-capable for
  locking and git summaries unless configured as read-only.
- **Cancellation:** interrupt the active OpenCode turn via
  `opencode api POST /api/session/<id>/interrupt`, wait for a clean exit, then
  escalate to the process tree. Slots and locks release only after exit.
- **MCP cancellation:** cancelling an in-flight wait detaches the RPC wait and
  leaves the worker running; explicit `opencode_job({ cancel: true })` is needed
  to stop it.
- **Secrets:** environment values ending in `_API_KEY`, `_TOKEN`, `_SECRET`
  (length >= 8) and `OPENCODE_API_KEY` are redacted from outputs, errors, and
  logs. `files` attachments are realpath-confined to `cwd` and blocked for
  `.env*`, `.ssh`, `.aws`, `.docker`, `.kube`, `.gnupg`, `auth.json`, private
  keys/certs, `.netrc`, `.npmrc`, `.pypirc`, `.git-credentials`, and
  `.git/config`.
- **Git summary:** pre-run status is captured before spawn; post-run status/diff
  runs in `cwd`, or in `worktree_path` for worktree runs (preexisting dirt is
  `[]` there).
- **Broken/stale CLI:** `opencode_health` reports the resolved binary, service
  URL/status/version, paths, and a mismatch warning against the running service
  or installed Desktop CLI versions.

## Security

This server runs locally over stdio and assumes a **trusted orchestrator**: the
MCP host launches it, and every tool caller is trusted to dispatch arbitrary
tasks. Treat the connection boundary accordingly — do not point untrusted
clients or prompts at it.

- Subagents run with `--auto` by default, i.e. they can read, edit, and execute
  commands inside `cwd` without interactive permission prompts. Pass
  `auto_approve: false`, prefer an agent classified `read_only` by
  `opencode_agents` (built-in `explore`/`plan` are not read-only; see Behavior
  details), or use `worktree: true` when you need tighter gating or isolation.
- Child OpenCode processes inherit the server's environment (provider API keys
  must reach them). Values of env vars ending in `_API_KEY`, `_TOKEN`, or
  `_SECRET` (length >= 8), plus `OPENCODE_API_KEY`, are redacted from outputs,
  errors, and spilled logs — but redaction only matches exact env values, so
  never paste secrets into task text itself.
- `files` attachments are realpath-confined to `cwd` and blocked for `.env*`,
  `.ssh`, `.aws`, `.docker`, `.kube`, `.gnupg`, `auth.json`, private
  keys/certs, `.netrc`, `.npmrc`, `.pypirc`, `.git-credentials`, and
  `.git/config` (see Behavior details).
- `opencode_health` returns the resolved binary path, service URL, and OpenCode
  paths to the connected MCP client. That is intended diagnostics for a local
  tool; keep the server on your own machine.

## Development

```bash
npm run typecheck
npm run lint
npm test
npm run build
```

The test suite uses a fake OpenCode CLI and covers missing/invalid `cwd`,
nested git/non-git write conflicts, workspace session filtering and pending-job
merging, >32KB stdin prompts, wait/collect (`all`/`any`), log spilling and
UTF-8-safe slices, eviction/not_found, cancellation notifications/wait detach,
interrupt + process-tree cancellation, shutdown cleanup, secret redaction, file
confinement, pre/post git summaries, worktree resolution, and MCP wiring.

Real v2.5.1 CLI captures are checked in under `fixtures/`
(scrubbed of local paths and session IDs); see
`fixtures/README.md` for what was verified. Notably, v2.5.1 exits immediately on
turn completion, so the legacy SQLite idle-hang recovery is **not enabled**
(`sqlite_recovery_enabled: false`).

## Troubleshooting

- **"OPENCODE_BIN does not point to an existing file" / binary not found:**
  install OpenCode so `opencode` is on `PATH`, or set `OPENCODE_BIN` to the
  `opencode-cli.exe` (Windows Desktop) or `opencode` executable. Call
  `opencode_health` to see what the server resolved.
- **Version mismatch warning:** a background OpenCode service from a different
  version is running. Restart OpenCode (or the service), then re-check
  `opencode_health`; the warning names both versions.
- **Sessions from another workspace are missing:** `opencode_sessions` is
  project-scoped — querying the repo root, any linked worktree, or a
  subdirectory of any of them returns sessions recorded at any worktree root
  of that project. Sessions from other projects are never included.
- **`status: "not_found"` for a job:** job metadata is retained for 2 hours or
  100 finished jobs. Collect results promptly with `opencode_job`; spilled logs
  are pruned to the latest 50 files.
- **Runs fail because the background service is unreachable:** start the
  OpenCode service, or set `OPENCODE_MCP_STANDALONE=1` to use a private server.

## License

MIT
