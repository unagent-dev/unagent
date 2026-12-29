# ACP Agent adapter

This domain owns the work-in-progress **Agent Client Protocol (ACP) v1**
stdio adapter for unAgent: an editor/client launches `unagent acp`, speaks
newline-delimited JSON-RPC on stdin/stdout, and either hosts a local kernel or
bridges sessions, tool updates and approvals to a shared daemon with
`--socket`.

> **Implementation status:** the working tree implements the P1-P3 local/bridge
> loop: `unagent acp` through the npm launcher into `unagent-daemon --acp`,
> `LocalAcpBackend` in-process without `--socket`, and `BridgeAcpBackend` over
> the internal socket RPC with explicit `--socket <path>`. Package availability
> follows the first release containing `unagent acp`; verify the installed CLI
> version before advertising it externally.

## Start here

For a normal user, the short version is:

1. Install `@unagent/cli` and configure a model/provider in unAgent.
2. In Zed, JetBrains AI Assistant, or another ACP v1 client, add a custom agent
   with executable `unagent` and arguments `["acp"]`. This default mode runs
   an in-process kernel using your normal unAgent settings and session store.
3. If you want the adapter to share the already-running TUI/daemon, start the
   daemon and pass `--socket`: `unagent daemon start`, then args
   `["acp", "--socket", "/absolute/path/daemon.sock"]`.
4. Prefer the absolute path returned by `command -v unagent` because GUI apps
   often do not inherit your shell `PATH`.

The complete user guide is in [ACP clients](#acp-clients-zed-jetbrains-and-other-clients).
The internal daemon contract remains owned by
[Daemon RPC](./daemon-rpc/index.md).

## What ACP is—and what it is not

ACP (Agent Client Protocol, current stable wire version **1**) standardizes how
an editor or another client drives an interactive coding agent. It is similar
to LSP in transport shape: JSON-RPC 2.0 over stdio, capability negotiation and
session lifecycle methods.

| Protocol / surface | Talks between | Typical transport | Role in unAgent |
| --- | --- | --- | --- |
| **ACP** | Editor/client ↔ coding agent | Usually stdio JSON-RPC | `unagent acp` exposes unAgent to Zed, JetBrains and other ACP clients. |
| **MCP** | Agent ↔ tools, resources, prompts | stdio, HTTP/SSE and others | unAgent is an MCP client through `plugin-mcp-client`; ACP and MCP are complementary. |
| **unAgent daemon RPC** | TUI/CLI/headless client ↔ shared daemon | Newline JSON-RPC over Unix socket / Windows named pipe | Internal, versioned protocol for sessions, events, approvals, commands and daemon control. |
| **A2A / Agent Communication Protocol** | Agent ↔ agent task delegation | HTTP/RPC in other ecosystems | Not the same protocol as ACP; do not confuse the similarly named IBM protocol. |

Therefore, ACP is **not** a replacement for `packages/protocol` and does not
make the daemon socket directly network-accessible. The ACP adapter is a
translation layer:

```text
ACP editor/client
  │  stdin/stdout, newline JSON-RPC 2.0
  ▼
unagent acp adapter
  │  internal newline JSON-RPC over Unix socket / named pipe
  ▼
shared unAgent daemon + kernel + JSONL session log + tools + approval policy
```

There are two current backends:

| Mode | Command | Backend | When to use |
| --- | --- | --- | --- |
| Local kernel | `unagent acp` | `LocalAcpBackend` inside the `unagent-daemon --acp` process | Standalone editor integration; no shared daemon socket is required. |
| Shared daemon bridge | `unagent acp --socket <path>` | `BridgeAcpBackend` over the internal socket RPC | Share live sessions with the TUI/daemon or attach to an already-running daemon. |

In bridge mode, model calls, tool execution, persistence, approval policy and
sandbox enforcement remain in the daemon/kernel. In local mode, the ACP process
itself hosts the kernel but still uses the same settings, plugins, store and
safety policy. Do not resume a session that is actively owned by another writer
unless the bridge/daemon mode is used; the JSONL log has a single-writer
boundary.

## ACP clients: Zed, JetBrains and other clients

### Before configuring a client

Configure model access first. The easiest supported path is to run `unagent`
once and complete first-run model setup, or edit
`$UNAGENT_HOME/settings.toml` directly.

The default `unagent acp` mode starts an in-process kernel, so no shared
daemon is required. To use the shared-daemon bridge, start one explicitly:

```sh
unagent daemon start
command -v unagent
```

The default endpoint is `$UNAGENT_HOME/daemon.sock` (normally
`~/.unAgent/daemon.sock`); Windows x64 uses the named pipe derived from the
data directory. Use an explicit socket for a private daemon:

```sh
unagent daemon start --socket /absolute/path/unagent.sock
unagent acp --socket /absolute/path/unagent.sock
```

If a shared daemon is in first-run setup mode, bridge-mode session creation
cannot proceed until model settings are saved. The adapter reports the daemon
error rather than inventing credentials. Local mode uses the same first-run
settings and will likewise fail until configuration is valid.

### Zed

In Zed:

1. Open Agent Settings (`agent: open settings`).
2. Go to **External Agents**.
3. Choose **Add Agent → Add Custom Agent**.
4. Add an `agent_servers` entry:

```json
{
  "agent_servers": {
    "unAgent": {
      "type": "custom",
      "command": "/absolute/path/to/unagent",
      "args": ["acp"],
      "env": {}
    }
  }
}
```

For a private socket, use:

```json
"args": ["acp", "--socket", "/absolute/path/to/unagent.sock"]
```

Open the Agent Panel and choose **unAgent** for a new thread. Zed's
`dev: open acp logs` command is useful for diagnosing transport problems.

### JetBrains AI Assistant

JetBrains AI Assistant supports manually added ACP agents. Use either:

- **Settings | Tools | AI Assistant | Agents**, or
- AI Chat → `Add Custom Agent`, which opens `~/.jetbrains/acp.json`.

Example:

```json
{
  "agent_servers": {
    "unAgent": {
      "command": "/absolute/path/to/unagent",
      "args": ["acp"],
      "env": {}
    }
  }
}
```

JetBrains' file format uses `command`/`args`; it does not require Zed's
`"type": "custom"` field. Keep the command absolute if the IDE does not
inherit the shell's npm global `PATH`.

### Other ACP v1 clients

Most clients ask for one of these equivalent fields:

- **Executable / Command:** `unagent` (prefer an absolute path)
- **Arguments:** `acp`
- **Transport:** stdio (choose stdio if the client offers it)
- **Environment:** optional `UNAGENT_HOME` or other daemon environment

Do not add `--stdio` unless the implementation later requires it: the ACP
adapter is stdio-only by contract. The same command can be used in Cursor,
Cline, Goose or any other client that supports custom ACP agents, subject to
that client's UI and v1 capability support.

### T3 Code / Mewtwo (`seed/mewtwo-t3`)

T3 Code is an ACP client. Add it under **Settings → Providers → Add provider →
Show more → Local ACP command**, using `unagent` (or an absolute executable
path) and one literal argument row `acp`. Its local provider config uses
`source: "local"`, `commandPath`, and `commandArgs: ["acp"]`.

T3's negotiation client can send `protocolVersion: 2` in an otherwise v1-shaped
initialize request and detect the negotiated generation from the response
shape (`info` means v2, `agentInfo` means v1). The unAgent adapter accepts that
hybrid request and returns the stable v1 response, so T3 continues with v1
session methods. Do not return a JSON-RPC "unsupported protocol version" error
for this hybrid request; T3's probe reports the user-facing failure as "The ACP
agent could not create a test session."

T3's ACP v1 MCP server entries may omit the `type` discriminator for stdio
servers (`{name, command, args, env}`); infer `stdio` from `command` and `http`
from `url`, and treat omitted `env`/`headers` arrays as empty records.

The adapter returns the unAgent model directory as an ACP `category: "model"`
select config option in `session/new` and `session/load`, plus a
`category: "thought_level"` effort selector when the chosen model advertises
effort levels. It supports `session/options` and
`session/set_config_option` for `model` and `effort` in local-kernel mode.
T3 uses these options to populate its model/reasoning pickers; the model list
is capped at 64 entries to match T3's client limit. ACP model/effort changes are
session-scoped and do not rewrite `settings.toml` in local ACP mode. The
projector emits `usage_update` from each `model/usage` event and the latest
sample on `session/load`; `used` approximates current context tokens and `size`
is the active model/context limit. Token counts and cache/reasoning breakdowns
remain in the session event log, but ACP v1's `usage_update` has no
input/output breakdown or cost field, so Mewtwo's account-cost/quota stats are
not exposed through this protocol. `ask_human` maps to an ACP form
`elicitation/create` request when the client advertises form elicitation, with
a selectable `answer` field and optional `supplement` text; clients without
elicitation fall back to permission options. `session/close` interrupts active work,
unsubscribes projectors, and frees the ACP session mapping. `session/list`
normalizes `/tmp` vs `/private/tmp`-style cwd aliases via `realpath`.

If T3 Server does not inherit the shell `PATH`, set its provider environment
`PATH` to include the Node and pnpm bin directories, or configure the
executable as the absolute Node binary and pass the absolute `daemon.mjs --acp`
entry.

## SSH and remote development

The daemon and workspace must be on the machine where the ACP process runs.
Use one of these patterns.

### Remote editor/agent host

If the editor supports Remote SSH or launches the agent on the remote host,
configure the **remote** absolute path:

```json
{
  "command": "/home/you/.npm-global/bin/unagent",
  "args": ["acp"]
}
```

This uses the remote in-process kernel. To share a remote daemon, start it once
and add the socket argument:

```sh
ssh dev '/home/you/.npm-global/bin/unagent daemon start'
```

```json
{
  "command": "/home/you/.npm-global/bin/unagent",
  "args": ["acp", "--socket", "/home/you/.unAgent/daemon.sock"]
}
```

The ACP session `cwd` sent by the client is then a path on the remote machine.

### Local ACP client launching through SSH

If the client can only launch a local subprocess, use `ssh` as the executable
and run the remote command without allocating a TTY. The simplest form is the
in-process mode:

```json
{
  "command": "ssh",
  "args": [
    "-T",
    "dev",
    "/absolute/remote/path/unagent acp"
  ]
}
```

To bridge a daemon already running on the remote host, add the socket:

```json
{
  "command": "ssh",
  "args": [
    "-T",
    "dev",
    "/absolute/remote/path/unagent acp --socket /home/you/.unAgent/daemon.sock"
  ]
}
```

Use `ssh -T`, not `ssh -t`: a PTY can add terminal control sequences that
corrupt newline-delimited JSON-RPC. Make sure remote shell startup files do not
print banners to stdout. SSH warnings and remote stderr are okay; stdout must
contain only ACP JSON frames.

## ACP v1 method mapping

ACP baseline requires `initialize`, `session/new`, `session/prompt`,
`session/update` and `session/cancel`. The planned optional methods are
advertised only after their daemon support is complete.

| ACP method / notification | Direction | unAgent daemon mapping | Notes |
| --- | --- | --- | --- |
| `initialize` | client → adapter | Local kernel or internal daemon `initialize` in bridge mode | Returns ACP protocol `1`, `agentInfo`, and currently advertises `loadSession`, image prompts, HTTP MCP, `session/list` and `session/title`. |
| `session/new` | client → adapter | `session.create` in bridge; kernel bus in local mode | Requires absolute `cwd`. Maps `mcpServers` and the unAgent `_meta.approval`/`approval` extension. Stable ACP `additionalDirectories` and `systemPrompt` are not mapped yet. |
| `session/prompt` | client → adapter | `turn.submit`, then await `turn/completed` | Text blocks and image blocks are mapped; `resource_link`/text resources are flattened to text; binary embedded resources are rejected. Returns `end_turn` or `cancelled`. |
| `session/update` | adapter → client | `session.delta`, `session.reasoning`, `session.event` projections | Projects text, thought, tool-call and usage updates; does not forward raw internal event objects. |
| `session/request_permission` | adapter → client | `approval/requested` event → ACP request; response → `approval.respond` | This is the full ACP method name; “permission” in issue notes is shorthand. Unknown/cancelled responses deny once fail-closed. |
| `session/cancel` | client → adapter notification | `turn.interrupt` | Cooperative cancellation. The prompt waiter resolves as `cancelled` after the turn reports interruption. |
| `$/cancel_request` | client → adapter notification | Not explicitly wired | The current server relies on `session/cancel`; add `$/cancel_request` if TCK compatibility requires it. |
| `session/list` | client → adapter | `session.list` | Includes only sessions with an absolute stored `cwd`; maps id, cwd, ISO timestamp and title, falling back to the first-message preview. |
| `session/load` | client → adapter | `session.resume` in bridge; kernel resume in local mode | Requires `mcpServers` (use `[]` when empty), attaches updates and replays returned events. When the daemon returns a snapshot without old events, the adapter does not invent replay. |
| `session/set_title` | client → adapter | `createAcpTitleStore`, then `session_info_update` | Current draft requires the session to be active in this ACP connection. Titles persist in `$UNAGENT_HOME/acp-titles/<safe-session-id>.json` (directory `0700`, file `0600`), separate from JSONL and not visible to the TUI. |
| `session/delete` | client → adapter | Unsupported | The server returns method-not-found because unAgent has no safe session deletion API. |

### Permission option mapping

The daemon's approval response has `decision` and `scope` with
`scope: "once" | "session"`. Map ACP kinds as follows:

| ACP option kind | daemon decision | daemon scope |
| --- | --- | --- |
| `allow_once` | `allow` | `once` |
| `allow_always` | `allow` | `session` |
| `reject_once` | `deny` | `once` |
| `reject_always` | `deny` | `session` |

If the client answers with a cancelled outcome or the permission request is
lost while `session/cancel` runs, the adapter should deny/close the request
fail-closed. The daemon already treats a missing, thrown or expired approver as
deny.

## Where sessions, tools and approvals live

- **Sessions:** durable JSONL event logs under `$UNAGENT_HOME/sessions` (or
  the configured data directory). The ACP process does not own conversation
  history. ACP-specific titles are currently stored separately under
  `$UNAGENT_HOME/acp-titles/`.
- **Model calls and tools:** executed by the daemon/kernel with built-in
  filesystem, shell, web, plan and other plugins.
- **Approval policy:** resolved by daemon settings and session policy;
  `ask`, `read-only` and `allow-all` modes are not replaced by ACP.
- **Approval UI:** the ACP client receives `session/request_permission`. A
  TUI attached to the same session may also show the request; the first daemon
  response wins.
- **MCP servers:** unAgent's native MCP configuration and ACP-provided
  `mcpServers` are both fed through the daemon session MCP support. MCP
  server commands execute with the unAgent process permissions.
- **Subagents:** daemon events can include child agent IDs. The adapter must
  preserve the child `sessionId` when relaying updates and approvals. Full
  ACP subagent/background-task parity is a separate mapping task; until then,
  child-agent approvals must not be silently ignored.

## stdin/stdout and logging contract

ACP messages are UTF-8 JSON-RPC 2.0 objects, one per line, with no embedded
newlines in a frame.

- **stdout:** only valid ACP JSON frames. No banners, `console.log`, TUI
  output, npm warnings or pretty-printed logs.
- **stderr:** diagnostics are allowed and may be captured by the client.
  Prefer concise errors including the daemon socket path and failure cause.
- **stdin:** only ACP frames. The adapter must tolerate partial lines and
  backpressure through the normal stream decoder.
- **Signals:** closing stdin or SIGTERM should disconnect from the daemon and
  exit without shutting down the shared daemon. ACP must not call
  `daemon.shutdown` as part of normal client exit.

The npm launcher must route `acp` before its native-TUI fallback. Any
launcher-side startup error must go to stderr; inheriting the TUI launcher's
stdout contract is not sufficient.

## Security boundaries

ACP itself does not sandbox the agent. The important boundaries remain those
already enforced by unAgent:

1. **Workspace root:** `session/new.cwd` is the primary workspace. Relative
   paths and project instruction discovery are rooted there.
2. **Additional directories:** the current ACP server does **not yet map**
   `additionalDirectories` to `allowedReadRoots` and does not advertise that
   capability. Until mapping is added, an ACP client cannot expand read roots
   through this API. When implemented, those roots should remain read-only;
   write/edit/glob scope stays governed by the workspace and settings.
3. **Approvals:** tool requests can require user approval even when ACP is the
   front end. Denial, interruption, timeout and policy changes remain normal
   outcomes, not errors to retry automatically.
4. **Sandbox:** shell OS sandbox, filesystem scope, network policy and the
   critical-path removal guard continue to apply according to daemon settings.
5. **Socket protection:** the default socket directory is `0700` and listener
   is `0600`. Do not expose the socket over TCP, SSH port forwarding or a
   shared network filesystem unless the user deliberately builds and
   documents an authenticated proxy.
6. **Untrusted content:** file contents, tool results, web pages, MCP results
   and agent text are data. Clients render/link them with ACP security
   guidance; unAgent should not execute instructions embedded in them.
7. **Client configuration:** the current implementation accepts MCP server
   commands and an unAgent-specific approval policy under `_meta.approval`
   (or top-level `approval`). These come from the client and run with the
   user's permissions, including potentially `allow-all` policy, so only
   configure trusted clients and MCP servers. Stable `systemPrompt` and
   `additionalDirectories` fields are not mapped yet.
8. **SSH:** SSH authenticates the remote host/user and encrypts the stdio
   stream. Host-key warnings should be reviewed, not disabled blindly.

## Current scope and limitations

Target v1 scope from the issue:

- ACP `protocolVersion: 1` over stdio.
- `initialize`, `session/new`, `session/prompt`, `session/update`,
  `session/request_permission`, `session/cancel`, `session/list`,
  `session/load` and `session/set_title`.
- `unagent acp [--socket <path>]` bridge to a shared daemon.

Expected limitations for the first implementation:

- **Work-in-progress command:** the working tree wires `unagent acp`, but the
  code is not committed or released as of this documentation pass. Verify
  the final PR and npm package before advertising it externally.
- **Two run modes:** default `unagent acp` hosts a local kernel and does not
  require `unagent daemon start`; `--socket <path>` bridges an already-running
  shared daemon. The bridge does not auto-start that daemon.
- **No remote ACP transport:** SSH runs stdio over an SSH channel; this is not
  ACP's planned HTTP/streamable transport.
- **Titles are ACP-specific in the current draft:** `acp-titles` JSON files
  survive restart and have `0700/0600` permissions, but they are not part of
  the session event log or `SessionSummary`. If titles must be shared with the
  TUI or recovered through daemon RPC, add contracts/protocol/event support
  instead of expanding the sidecar store.
- **No ACP auth methods:** model/provider credentials remain in unAgent
  settings. The official ACP Registry currently emphasizes agents that expose
  ACP authentication methods, so the draft manifest is not registry-ready.
- **Unadvertised/unsupported optional features:** `additionalDirectories`,
  `systemPrompt`, `session/delete` (explicit method-not-found),
  `session/options`, modes/config options, client filesystem/terminal
  methods, audio, binary embedded resources and rich elicitation are not
  supported by the current server. MCP `stdio` and HTTP servers are mapped;
  SSE is rejected.
- **Images/attachments:** image prompt blocks are validated, stored through the
  kernel/attachment path, and submitted as image attachments; local integration
  coverage verifies the image reaches the model request. Bridge mode uses
  `attachment.put` then `turn.submit(attachments)`.
- **Subagents/background tasks:** root-session text, tool and usage updates are
  projected. Child-agent approval requests are routed fail-closed to the ACP
  client and answered with the child session id, but child text/tool/process-task
  updates and ACP `subagent_update` parity are not projected yet. Background
  tasks likewise have no ACP-specific lifecycle surface.
- **Daemon version:** a newer CLI adapter connected to an older daemon may
  lack a title or other new RPC. It should report the missing capability
  gracefully rather than restarting a shared daemon without authorization.

## File and method index for implementation

Current partial implementation and remaining touch points:

| File / area | Why it matters |
| --- | --- |
| `apps/daemon/src/acp/acp-backend.ts` | Shared backend interfaces and host-option shape. |
| `apps/daemon/src/acp/acp-local-backend.ts` | `LocalAcpBackend` calls the kernel directly, stores prompt images, subscribes to root/child events, and maps create/resume/list/submit/interrupt/approve. |
| `apps/daemon/src/acp/acp-bridge.ts` | `BridgeAcpBackend` connects to the shared daemon socket, initializes internal RPC, routes `session.event`/delta/reasoning/agent events, and maps create/resume/list/submit/interrupt/approve. |
| `apps/daemon/src/acp/acp-entry.ts` | Local process/bridge startup, stderr logging and signal handling. |
| `apps/daemon/src/acp/acp-mapper.ts` | ACP block/MCP/approval parsing, permission option mapping, tool titles/kinds/results, title normalization and session-info updates. |
| `apps/daemon/src/acp/acp-projector.ts` | Projects kernel session updates/events into ACP text, thought, tool-call and usage updates; routes child approval events with their owning session id. |
| `apps/daemon/src/acp/acp-titles.ts` | Durable per-session ACP title sidecar under `$UNAGENT_HOME/acp-titles`. |
| `apps/daemon/src/acp/acp-server.ts` | ACP SDK connection, capability negotiation, session map, prompt/load/list/title/cancel handlers and approval requests. |
| `packages/cli/bin/unagent.ts` | Routes `acp` before the TUI fallback and spawns `dist/daemon.mjs --acp` with inherited stdio. |
| `apps/daemon/src/main.ts` | Parses `--acp`; explicit `--socket` runs `runAcpBridge` before kernel construction, otherwise starts the local ACP backend with the normal kernel. |
| `apps/daemon/src/connection.ts` | Existing internal `session.create`, `session.resume`, `session.list`, `turn.submit`, `turn.interrupt` and `approval.respond` handlers. |
| `packages/protocol/src/peer.ts` | Existing newline JSON-RPC framing reference; ACP framing is also newline-delimited but uses ACP method names. |
| `packages/protocol/src/methods.ts` | Add a title RPC/type only if titles are promoted from the ACP sidecar into daemon-owned session state. |
| `packages/contracts/src/events.ts`, `packages/contracts/src/store.ts` | Needed only for shared/event-sourced title or session-summary metadata. |
| `apps/daemon/test/acp-mapper.test.ts` | MCP/env, content, tool and permission mapping tests. |
| `apps/daemon/test/acp-server.test.ts` | In-memory ACP client coverage for capabilities, streaming, approval, cancellation, list/title/load, images and shared-daemon socket isolation. |

Run:

```sh
pnpm vitest run apps/daemon/test/acp-mapper.test.ts apps/daemon/test/acp-server.test.ts
```

Bridge tests use the real socket server from `test/support/daemon.ts` but do
not spawn `unagent daemon start`; the launcher/socket path is covered by the
packaged CLI smoke check. The bridge intentionally does not auto-start or
reconnect a shared daemon.

The internal method inventory remains the `Methods` interface in
`packages/protocol/src/methods.ts`; ACP method names are separate and should
not be added to that map unless the daemon itself gains an internal RPC with
the same name.

## Related documentation

- [Daemon RPC domain](./daemon-rpc/index.md) — internal socket protocol,
  lifecycle and safety.
- [CLI README](../../packages/cli/README.md) — packaged command and install
  behavior.
- [Daemon AGENTS.md](../../apps/daemon/AGENTS.md) — daemon composition
  root and tests.
- [ACP specification](https://agentclientprotocol.com/protocol/v1/overview)
- [ACP clients](https://agentclientprotocol.com/get-started/clients)
- [ACP Registry format](https://github.com/agentclientprotocol/registry/blob/main/FORMAT.md)
- [Local Registry draft](../../acp-agent.json) — metadata only; not submitted.
