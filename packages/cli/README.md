# @unagent/cli

`unagent` is a local-first, plugin-based terminal coding agent. This package is
the installable CLI: it ships the **Rust/Ratatui TUI** (the interactive client)
and a bundled **Node daemon** (kernel, contracts/protocol and all built-in
plugins) that the TUI talks to over a newline-delimited JSON-RPC socket.

> Status: early. The npm artifact currently ships the native TUI binary for the
> platform it was built on (used here to simulate packaging locally).
>
> **ACP support is being prepared on `feat/acp-agent`.** The working tree now
> routes `unagent acp` to an in-process ACP backend; `unagent acp --socket
> <path>` bridges a shared daemon. This is unreleased work-in-progress. See the
> [ACP Agent guide](../../.agents/domains/acp-agent.md) for protocol mapping,
> limitations and client setup.

## Install

```sh
npm install -g @unagent/cli
unagent
```

Requirements: Node.js >= 20.3.0. Keep optional dependencies enabled: Sharp
uses platform-specific native packages for image decoding and encoding. By default the TUI ensures the **shared background
daemon** is running (starting the bundled daemon detached on first run or
after `unagent daemon stop`) and connects to its socket; it needs the runtime
third-party dependencies installed by npm. Pass `--no-daemon` for an
independent, ephemeral app server that exits with the TUI.

## Usage

```sh
unagent [options] [session-id]
unagent resume [session-id]
unagent daemon start [--socket <path>] [--data-dir <path>]
unagent daemon stop [--force] [--socket <path>] [--data-dir <path>]
unagent daemon restart [--force] [--socket <path>] [--data-dir <path>]
unagent acp [--socket <path>]
unagent update [--source auto|github|package-manager] [--version <version>] [--force-restart]
unagent-daemon [--version] [--data-dir <path>] [--socket <path>] [--settings <path>] [--profile <path>]
```

Run `unagent --help` for the built-in summary. For headless or embedded clients (including Linux hosts without a bundled native TUI binary), run `unagent-daemon` directly and connect over the JSON-RPC 2.0 socket.

## CLI parameters

| Parameter | Type | Default | What it does |
| --- | --- | --- | --- |
| `--cwd <path>` | path | current working directory | Working directory (workspace root) for a **new session**. Relative paths are resolved against the current shell directory. Also determines which project `AGENTS.md` and project skills are loaded. Ignored when resuming a session (the session keeps its original cwd). |
| `--socket <path>` | path | `$UNAGENT_HOME/daemon.sock` (Unix) or the Win32 named pipe | Override the daemon RPC endpoint. Usually not needed; set it to run a private/second daemon. On Windows x64 the default is the named pipe matching `packages/protocol/src/paths.ts`. |
| `--session <id>` | string | none (creates a new session) | Resume a specific session by id instead of creating one. The session's stored cwd/history are restored. |
| `--pick-session` | flag | off | Before entering the TUI, show a numbered list of resumable sessions for the current cwd (`session.list`) and choose one. Typing a number, an id prefix, or pressing Enter (newest) selects it. |
| `--no-daemon` | flag | off | Run an **independent ephemeral** app server over stdio instead of the shared daemon. The server is private to this TUI and exits when it exits; it does not use or start `$UNAGENT_HOME/daemon.sock`. Without this flag (default), the TUI ensures the shared daemon is running and connects to it. |
| `--server-mode <auto\|stdio\|shared>` | string | `auto` | Routing override. `auto` ensures the shared daemon and connects directly (the default); `stdio` is the same ephemeral server as `--no-daemon`; `shared` connects only to an already-running daemon and errors if none is reachable. Also honored via `UNAGENT_SERVER_MODE` for the standalone `app-proxy`. |
| `acp [--socket <path>]` | subcommand | — | **Work in progress.** Run the ACP v1 stdio JSON-RPC server for Zed, JetBrains and other ACP clients. Default mode hosts a local kernel; `--socket <path>` bridges an already-running shared daemon. The server writes only ACP frames to stdout and diagnostics to stderr. |
| `--yolo` | flag | off | Start a new session in **sandboxed autonomy**: `approval.mode = "allow-all"` (no prompts) with the shell OS sandbox **on** and file tools confined to the workspace (`fsScope = "workspace"`). Network follows `[sandbox].network` (default off). The critical-path `rm` guard still asks. Ephemeral; does not edit settings. This is the Claude-recommended yolo inside a boundary. |
| `--yolo-full`, `--dangerously-skip-permissions` | flag | off | Full bare-metal yolo: `allow-all` with no shell sandbox and whole-machine file/shell access (Claude `bypassPermissions` parity). Use only in a container/VM or trusted host. |
| `-h`, `--help` | flag | — | Print usage and exit. |
| `[session-id]` (positional) | string | — | Bare session id: equivalent to `--session <id>`. |
| `resume [session-id]` | subcommand | — | `unagent resume` opens the session chooser; `unagent resume <id>` resumes that id directly. |
| `daemon start` | subcommand | — | Start the shared daemon detached if it is not already listening; idempotent (`already running` exits 0). Supports `--socket` and `--data-dir`. |
| `daemon stop` | subcommand | — | Ask the running daemon to shut down gracefully. If no daemon is listening, exits successfully. Attached TUI clients and active turns block stopping unless `--force`; a forced stop interrupts running turns (they resume as interrupted) and attached TUIs reconnect to their session. |
| `daemon restart` | subcommand | — | Stop the running daemon when needed, then start the current CLI's bundled daemon and wait until it accepts RPC connections. Also starts a stopped daemon. Supports `--force`, `--socket`, and `--data-dir`. |
| `update` | subcommand | — | Update through the original install channel. `auto` uses the postinstall manifest and saved `~/.unAgent/install.json`, then falls back to PATH/shim detection; package-manager installs call npm/pnpm/yarn/bun, while standalone installs download the GitHub Release. Supports `--source github|package-manager`, `--version`, `--force-restart`, and `--wait`. |

### Examples

```sh
# Start a new session in the current directory
cd ~/code/my-project
unagent

# Work on a specific project from anywhere
unagent --cwd ~/code/my-project

# Resume the newest session in this project via the chooser
unagent resume

# Resume a known session id
unagent resume a1b2c3d4-....
unagent --session a1b2c3d4-....

# Reuse a daemon you started manually (pnpm daemon, or the bundled daemon)
pnpm daemon            # in a source checkout, or run unagent-daemon
unagent                # default auto mode connects to the listening daemon

# Start a fully independent, ephemeral session (no shared daemon)
unagent --no-daemon

# Start, stop, or restart the shared background daemon
unagent daemon start
unagent daemon stop
unagent daemon restart
unagent daemon stop --force   # interrupts running turns; TUIs reconnect to their session

# One-command sandboxed autonomy (no prompts, shell/files stay in the workspace)
unagent --yolo

# Full unsandboxed yolo (whole machine; prefer a container/VM)
unagent --yolo-full

# Use a private socket/pipe
unagent --socket /tmp/my-unagent.sock

# Work-in-progress ACP v1 stdio server (for Zed/JetBrains/custom ACP clients)
unagent acp
unagent acp --socket /tmp/my-unagent.sock

# Update with the same package manager that installed unagent
unagent update

# Explicitly use the GitHub standalone release
unagent update --source github
```

The package postinstall records the installer in `dist/install.json`; the first
update copies that fact to `~/.unAgent/install.json`. Existing installs without
the marker still use runtime channel detection, and standalone layouts are
recognized under `~/.unAgent/standalone/current`. GitHub updates require npm on
PATH to install runtime dependencies into a private prefix; they do not use
the global npm prefix or run npm lifecycle hooks.

Without `--version`, "latest" is resolved on the channel that installs it: a
package-manager install reads its npm registry (`npm view @unagent/cli
version`, so mirrors and `.npmrc` apply), a standalone install reads GitHub
Releases. There is no cross-channel fallback, so a GitHub outage (rate limit,
missing proxy) never blocks an npm/pnpm/yarn/bun update, and a standalone
update fails instead of installing a version resolved somewhere else.

## ACP clients (Zed, JetBrains, SSH)

ACP lets an editor drive unAgent as a coding agent. It is different from MCP
(which connects an agent to tools/data) and from the internal unAgent daemon
socket (the versioned JSON-RPC used by the TUI). Default `unagent acp` hosts an
in-process kernel using your normal settings and session store. Passing
`--socket <path>` makes it a thin bridge to an already-running shared daemon.
Model calls, tools, JSONL history and approval policy remain inside unAgent.

First configure model access:

```sh
command -v unagent   # use this absolute path in GUI client configs
```

To share a running TUI/daemon, start it explicitly and pass its socket:

```sh
unagent daemon start
unagent acp --socket "$HOME/.unAgent/daemon.sock"
```

### Zed

Add a custom agent under **Agent Settings → External Agents → Add Custom
Agent**:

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

### JetBrains AI Assistant

Open **Settings | Tools | AI Assistant | Agents**, or AI Chat → **Add Custom
Agent**, which edits `~/.jetbrains/acp.json`:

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

### T3 Code / Mewtwo

In **Settings → Providers → Add provider → Show more → Local ACP command**, set
the executable to `unagent` (prefer its absolute path) and add one argument row
`acp`. T3 may send a hybrid ACP v2-versioned initialize request; unAgent
answers with its stable v1 response shape and T3 continues over v1 methods.
The model directory is exposed as an ACP model config option so T3 can show
the available unAgent models.

### Other clients and SSH

Any ACP v1 client that supports custom agents can usually be configured with
executable `unagent` and args `["acp"]`. On a remote host, configure the
remote absolute path if the editor runs there. If the client launches commands
locally, use SSH without a PTY:

```json
{
  "command": "ssh",
  "args": ["-T", "dev", "/absolute/remote/path/unagent acp"]
}
```

To bridge a remote shared daemon, add its socket argument:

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

Use `ssh -T`, not `ssh -t`, because a PTY can corrupt JSON-RPC frames. The current
adapter does not map ACP `additionalDirectories` yet; approvals and sandbox
enforcement stay in unAgent. Full method mapping, limitations, security notes
and the Registry metadata draft are in the
[ACP Agent guide](../../.agents/domains/acp-agent.md) and
[`acp-agent.json`](../../acp-agent.json).

### cwd precedence

For a new session the working directory is resolved as:

1. `--cwd <path>` if provided;
2. `INIT_CWD` (set by pnpm/npm to the directory you ran the command from);
3. `process.cwd()` (your current shell directory).

Resumed sessions always use the cwd recorded in the session log.

## Environment variables

| Variable | Used by | Purpose |
| --- | --- | --- |
| `UNAGENT_HOME` | daemon + TUI | Per-user home for `settings.toml`, sessions, memory, packages and `daemon.log`. Defaults to `~/.unAgent`. |
| `UNAGENT_DAEMON_ENTRY` | Rust TUI bootstrap | Override the daemon entry the TUI spawns. The npm launcher sets this to the bundled `dist/daemon.mjs` automatically. |
| `UNAGENT_NODE` | Rust TUI bootstrap | Node binary used to spawn the daemon (default `node`). |
| `UNAGENT_TUI_BIN` | npm launcher / Rust | Override the native TUI binary path (for debugging or a platform not shipped in `vendor/`). |

## Configuration

The daemon reads `$UNAGENT_HOME/settings.toml` (model providers, API keys,
approval mode, MCP servers, memory, etc.). On first run it writes a commented
template and stays listening in setup mode; the TUI opens a guided wizard for
DeepSeek/OpenAI-compatible/Custom endpoints, inline keys or `api_key_env`, and
an optional connection test. Saving restarts the daemon into the normal TUI.
You can still edit `settings.toml` manually and restart `unagent`. The same home is
shared by every project, while sessions and project context are scoped per cwd.

User-global skills are auto-discovered from `$UNAGENT_HOME/skills` (default
`~/.unAgent/skills`) and appear as `user:<name>` commands in every session;
scaffold one with `/create-skill <name>` (add `--project` to create it under
the current project). Project skills are auto-discovered from
`<cwd>/skills`, `<cwd>/.agents/skills` and `<cwd>/.claude/skills` (and the
Git root) and appear as `project:<name>` slash commands in the session.

## Local packaging simulation (without publishing)

From the repository root, the fastest way is the packaged pnpm script:

```sh
pnpm cli:sim    # build + pack + install into a temp prefix + run `unagent --help` from /tmp
pnpm cli:pack   # build + pack only; prints the tarball path and install commands
```

`cli:sim` does not touch your global npm prefix; it prints the isolated install
path and a cleanup command. `cli:pack` leaves `packages/cli/unagent-cli-<version>.tgz`.

Manual steps (what the script runs):

From the repository root:

```sh
# 1. Build the Rust TUI for this platform (release is smaller)
cargo build --release --manifest-path apps/tui-rs/Cargo.toml

# 2. Build the CLI artifact (bundles daemon.mjs + child.mjs + launcher, copies the binary)
pnpm install --filter @unagent/cli
node packages/cli/scripts/build.ts

# 3. Pack a tarball
cd packages/cli && npm pack

# 4. Install the tarball into an isolated prefix (does not touch your global env)
npm install -g --prefix /tmp/unagent-global ./unagent-cli-0.1.0.tgz

# 5. Use it from another directory
cd /tmp
/tmp/unagent-global/bin/unagent --help
```

To install into your real global npm prefix instead, run
`npm install -g ./unagent-cli-0.1.0.tgz`; uninstall with
`npm uninstall -g @unagent/cli`.

`npm pack --dry-run` lists the files that would be published. The `dist/` and
`vendor/` directories are build outputs and are git-ignored.

## Layout

- `bin/unagent.ts` — cross-platform launcher source (TypeScript): selects
  `vendor/<platform>-<arch>/unagent-tui`, points `UNAGENT_DAEMON_ENTRY` at
  `dist/daemon.mjs`, forwards stdio/signals. Built to `dist/unagent.mjs`,
  which is the published `bin`.
- `scripts/build.ts` — esbuild bundle of `apps/daemon` into `dist/daemon.mjs`,
  `plugin-runner-node/src/child.ts` into `dist/child.mjs`, the launcher into
  `dist/unagent.mjs`, and copies the Rust binary into `vendor/`.
- `dist/` — generated bundles (not committed).
- `vendor/<platform>-<arch>/` — generated native TUI binary (not committed).

Multi-platform distribution ships one fat `@unagent/cli` package: every native
binary lives under `vendor/<platform>-<arch>/` and the launcher selects the
current platform. The local build copies the host binary; GitHub Actions builds
each target and aggregates the binaries into the release tarball. A separate
`@unagent/cli-<platform>-<arch>` optional-package split remains a possible future
optimization if the fat package becomes too large.
