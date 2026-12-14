# OpenCode v2.5.1 CLI capture fixtures — Windows

Captured on Windows against OpenCode Desktop **v2.5.1**:

```
%APPDATA%\ai.opencode.desktop\cli\2.5.1-x64\opencode-cli.exe
```

These captures were scrubbed before publishing: usernames, local directory
paths, session/project/message IDs, and personal session titles were replaced
with placeholders. Event shapes, field names, and permission rules are
unchanged; regenerate them locally (see below) if you need raw captures.
One exception: `debug-agents.stdout.txt` is a synthetic, trimmed version —
agent names, modes, hidden flags, and permission rules are preserved, but the
prose prompt fields (`system`/`description`/`request`) from the raw capture
were removed, so the checked-in file is suitable for public redistribution and
for the test suite.

## What was verified

### 1. `opencode run --format json` exits cleanly

`run-events.json` (trivial prompt) and `run-tool-events.json` (write + read
tools) show the real NDJSON shape and, importantly, the CLI exits with code 0
immediately after the final `step_finish`. There is no idle hang.

**Conclusion:** the legacy SQLite recovery used with older CLI versions is not
needed for v2.5.1. `opencode_health.sqlite_recovery_enabled` is `false`.

Event shapes observed:

```json
{"type":"step_start","timestamp":...,"sessionID":"ses_...","part":{...}}
{"type":"text","timestamp":...,"sessionID":"ses_...","part":{"messageID":"...","type":"text","text":"..."}}
{"type":"tool_use","timestamp":...,"sessionID":"ses_...","part":{"type":"tool","tool":"write","state":{"status":"completed",...}}}
{"type":"step_finish","timestamp":...,"sessionID":"ses_...","part":{"type":"step-finish","reason":"stop"|"tool-calls",...}}
{"type":"error","timestamp":...,"sessionID":"ses_...","error":{"type":"provider.no-route","message":"..."}}
```

Malformed model IDs produce the `error` event and exit code 1
(`run-error-events.json`).

### 2. Cancellation

`run-cancel-events.json`: an in-flight shell tool was interrupted with
`opencode api POST /api/session/<id>/interrupt`, which returned
`{"interrupted":true}`. The CLI emitted an `aborted` error event and a
`step_finish` with reason `error`, then exited code 1 within ~0.6s.

This confirms the interrupt-first cancellation order in the server.

### 3. Sessions and pagination

- `session-list.stdout.txt`: `opencode session list --format json` is
  **project-scoped** (includes sessions from linked worktrees of the same
  project), and includes `id`, `title`, `updated`, `created`, `projectId`,
  `directory`.
- `api-session.stdout.txt`: `opencode api GET /api/session` is **global**, with
  `location.directory` on every record and a `cursor` object. Passing
  `?cursor=<next>` works; `--param cursor=...` is ignored by the v2.5.1 CLI.
  The fixture contains sessions from several unrelated directories, which is why
  the MCP server filters strictly before slicing.
- `api /api/session` records add `agent`, `model`, `outcome`, and
  `time.updated`/`time.idle` metadata not present in `session list`.

### 4. Models and agents

- `models.stdout.txt`: one `provider/model` per line.
- `debug-agents.stdout.txt`: JSON array with `permissions` rule lists. Rule order
  matters (later rules override earlier ones). In v2.5.1:
  - `explore` denies `*` then allows `shell`/grep/glob/read: `edit` is denied but
    `shell` is allowed.
  - `plan` denies `edit` globally but allows writes under the plan directory;
    `shell` remains allowed.
  - `build` allows everything except browser/skill restrictions.
  - Hidden agents include `compaction`, `summary`, and `title`.

The server treats an agent as read-only only when it is configured via
`OPENCODE_MCP_READONLY_AGENTS` or when both `edit` and `shell`/`bash` are
effectively denied for every resource (later rules override earlier ones;
resource-scoped allow/ask rules disqualify). Built-in `explore`/`plan` are
therefore **not** read-only in the server: `explore` allows `shell`, and
`plan` allows edits under the plan directory. (They were previously forced
read-only; that exemption was removed because the real rules can write.)

### 5. Worktrees

`run-worktree.stdout.txt` plus `git worktree list --porcelain` showed
`opencode run --worktree=<name>` creating a detached worktree under:

```
%USERPROFILE%\.local\share\opencode\worktree\<repo-hash>\<name>
```

The session's `location.directory` is the worktree path. The server resolves
`worktree_path` by diffing `git worktree list --porcelain` against the pre-spawn
baseline and never deletes worktrees.

### 6. Service and paths

- `service-status.stdout.txt`: URL only (loopback; the port is dynamic, so the
  checked-in capture uses a `<dynamic-port>` placeholder).
- `opencode api GET /api/info` (discovered during implementation) returns
  `{"version":"2.5.1","pid":...,"hostname":...,"urls":[...]}`. The MCP health
  tool uses this to compare the running service version with the selected CLI.
- `debug-paths.stdout.txt`: `home`, `data`, `cache`, `config`, `state`, `tmp`,
  `bin`, `log`, `repos`, `db`.
- Desktop `serve --service` uses a dynamic port with internal authentication;
  direct unauthenticated HTTP calls fail. All control calls go through
  `opencode api`, and all work goes through `opencode-cli`.

## Fixture files

| File | Contents |
| --- | --- |
| `version.stdout.txt` | `opencode v2.5.1` |
| `service-status.stdout.txt` | Running service URL |
| `debug-paths.stdout.txt` | OpenCode path map |
| `debug-agents.stdout.txt` | Synthetic agent/permission JSON (prose prompts trimmed) |
| `models.stdout.txt` | Available model IDs |
| `session-list.stdout.txt` | Project-scoped session list JSON |
| `api-session.stdout.txt` | Global API session page with cursor |
| `run-events.json` | Trivial run: timestamped stdout/stderr + exit |
| `run-tool-events.json` | Run with `tool_use` events |
| `run-error-events.json` | Invalid model error event |
| `run-cancel-events.json` | Interrupt during a shell tool |
| `run-continue.stdout.txt` | Continuation with `--session` |
| `run-fork.stdout.txt` | Fork with `--session ... --fork` (new ID) |
| `run-worktree.stdout.txt` | `--worktree=m0-wt` |

## Reproduce

On Windows, with the Desktop CLI path above:

```powershell
$cli = "$env:APPDATA\ai.opencode.desktop\cli\2.5.1-x64\opencode-cli.exe"
& $cli --version
& $cli service status
& $cli debug paths
& $cli debug agents
& $cli models
& $cli session list --format json
& $cli api GET /api/session
```

For `run`, spawn the CLI with stdin piped, write the prompt, and close stdin
immediately. Do not pass the prompt as a positional argument; the MCP server
always uses stdin to avoid Windows command-line length limits and quoting bugs.
