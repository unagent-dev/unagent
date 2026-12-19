# Daemon RPC, profile, and process lifecycle

This domain owns the headless daemon (`apps/daemon`), its JSON-RPC contract and transport (`packages/protocol`), `settings.toml`/plugin-profile wiring, and the unix-socket and restart-safety machinery. The TypeScript TUI (`apps/tui`) was removed; the Rust client (`apps/tui-rs`) owns the boundary client: `src/rpc.rs` (JSON-RPC), `src/transport.rs` (Unix socket / Windows pipe), `src/daemon.rs` (ensure/start the daemon) and `src/session_picker.rs`; see the TUI domain doc. The build/settings stale-probe and TTY confirmation restart flow is not ported, but the Rust bootstrap now performs a release-version upgrade restart: after `initialize` it compares `ServerInfo.version` with the compile-time `UNAGENT_CLI_VERSION`; on mismatch (including a missing `version` field from pre-0.1.2 daemons) it sends a non-forced `daemon.shutdown`, waits for the fixed socket/pipe to close, and respawns the bundled entry once. Dev/local builds leave `UNAGENT_CLI_VERSION` unset and never auto-restart; if another TUI is attached the server declines shutdown and the client keeps using the running daemon.

## Capabilities

- Serve kernel sessions, turns, slash commands and approvals over newline-framed JSON-RPC 2.0 on a user-only unix socket.
- Build the default plugin profile from `settings.toml`, or load a trusted JSON profile file.
- Report source/settings staleness and live attached-client counts so a launcher restarts a shared daemon safely.
- Replay or snapshot sessions on attach, resume stored sessions after a daemon restart, and relay subagent events/approvals.

## Entry points and startup

| File / symbol | Responsibility |
| --- | --- |
| `apps/daemon/src/main.ts` | Executable entry. Root `package.json` maps `pnpm daemon` to `node apps/daemon/src/main.ts`; `apps/daemon/package.json` and `packages/cli/package.json` expose bin `unagent-daemon` (and `./main`). Parses `--version` (prints `resolveCliVersion()` and exits 0), `--data-dir`, `--socket`, `--profile`, `--settings`; loads settings/profile; calls `createKernel` then `startServer`; SIGTERM/SIGINT run `server.close()` + `kernel.dispose()`. Default settings that are missing or fail model config start in setup mode instead of exiting (see below). |
| `apps/daemon/src/setup.ts` | First-run setup controller: `setup.status` draft/status, OpenAI-compatible `/chat/completions` probe, validated TOML draft merge, `0600` temp-file + atomic rename save. |
| `apps/daemon/src/setup-model.ts`, `setup-profile.ts` | Fail-closed `unagent-setup-model` provider and the minimal kernel profile (`store-jsonl`, `loop-default`, `context-default`, `workspace-local`, setup model) used while setup RPC is served. |
| `apps/daemon/src/server.ts` | `startServer` / `DaemonServer`. Creates the socket dir (`0700`), refuses when `canConnect(socketPath)` already succeeds, removes only a stale socket path, `chmod 0600` the listener, and owns one shared `AttachmentRegistry`. Each socket gets `LineDecoder` -> `RpcPeer` -> `ClientConnection`. |
| `apps/daemon/src/connection.ts` | `ClientConnection`: the per-connection method table, `initialize` handshake, session subscriptions and subagent relays, attach replay/snapshot, `daemon.status`/`daemon.shutdown` gate, and setup-mode method guard/dispatch. Exports `SERVER_CAPABILITIES`, `RESYNC_THRESHOLD` (`1_000`), `DaemonControl`, `DEFAULT_CONTROL`. |
| `apps/daemon/src/profile.ts` | `defaultProfile(dataDir, settings)`, `BUILTIN_PLUGINS`, `loadProfileFile`, `modelEntries`. |
| `apps/daemon/src/settings.ts` | `Settings`, `loadSettings`, `parseSettings`, `applyEnvOverrides`. Writes the settings template on first run (`0600`), migrates a legacy `settings.json`, and emits mode/`allow-all` warnings. A created template, invalid model/settings config, or a model plugin that fails to resolve its key/env is surfaced to `main.ts` as setup mode; the TUI wizard can repair the model section and the daemon restarts. |
| `apps/daemon/src/model-settings.ts` | `selectedModel(settings)`, `readModels`, `ModelEntry`, `DEFAULT_CONTEXT_WINDOW` (`1_000_000`), `PLACEHOLDER_KEY`. |
| `apps/daemon/src/settings-policy.ts` | Classifies which settings keys do **not** require a restart and computes the restart hash (below). Exported to the TUI via the `@unagent/daemon/settings-policy` subpath. |
| `apps/daemon/src/attachments.ts` | `AttachmentRegistry`: counts connections attached to sessions (below). |

Supporting settings modules: `settings-template.ts` (TOML template), `settings-write.ts` (`writeSelectedModel`, `selectedModelTarget`), `agent-settings.ts` (`agentCatalog`), `provider-settings.ts`, `mcp-settings.ts`. `apps/daemon/src/index.ts` is the library/test export barrel; it does not start a listener.

## Home, dataDir, and socket paths

`packages/protocol/src/paths.ts` defines `unagentHome()` (`$UNAGENT_HOME`, else `~/.unAgent` via `HOME_DIR_NAME`), `settingsPath(home)` = `home/settings.toml`, and `defaultSocketPath(dataDir)` = `dataDir/daemon.sock`.

In `apps/daemon/src/main.ts`: `home = unagentHome()`; `dataDir = resolve(--data-dir ?? home)`; socket = `resolve(--socket ?? defaultSocketPath(dataDir))`; settings file = `resolve(--settings ?? settingsPath(home))`. The settings file always resolves from `home`, while sessions/plugins/socket use `dataDir`. The Rust TUI (`apps/tui-rs/src/daemon.rs`) computes the same default socket from `unagentHome()`, spawns the daemon entry with `--socket <path>`, and appends daemon output to `<home>/daemon.log`.

## First-run setup mode

Default daemon startup (`--profile` is excluded) now stays alive when no valid model exists:

1. `loadSettings()` creates the commented template and returns `created`, or parsing/selected-model validation throws `config_invalid`; `main.ts` enters setup mode. A normal profile/kernel creation failure that is a structured `config_invalid` (for example `api_key_env` points at an unset variable) also falls back to setup mode after the failed kernel disposes itself.
2. Setup mode creates `setupProfile(dataDir)`, not `defaultProfile`: JSONL store, loop, context, workspace and `setupModelPlugin`. The setup model is fail-closed and throws `setup_required` if a session reaches it.
3. `initialize` returns `setupRequired: true` and advertises only `setup`/`daemon.control`. `setup.status` returns a non-secret draft (`apiKey` is always blank; `hasInlineKey`/`hasApiKeyEnv` indicate saved credentials). `setup.test` performs one non-streaming `POST {baseUrl}/chat/completions` with `max_tokens: 1`, a 15s abort timeout covering headers and body, and redacts the key from errors. `setup.save` validates the draft (the additive `kind: "model" | "provider"` defaults to `"model"` for older clients), then through `smol-toml` writes the chosen shape: `kind: "model"` merges `[models.setup]` + `selected_model = "setup"`, while `kind: "provider"` writes `[providers.setup]` (endpoint + credential only; the model id is not a provider key) plus `[selected_model] provider = "setup" model = <id>`; switching kinds deletes the wizard-owned twin under the other table. It deletes the legacy `[model]` table owned by the wizard, appends the canonical fully-commented `SETTINGS_REFERENCE_TEMPLATE` as a `FULL SETTINGS REFERENCE` manual after the live TOML (the parse/stringify round-trip drops comments, so the appendix is regenerated once per save and never stacks), validates the candidate with `parseSettings`, writes a `0600` temp file and atomically renames it over `settings.toml`.
4. `ClientConnection` allows `initialize`, `setup.*`, and `daemon.shutdown` in setup mode. Every other method returns RPC error kind `setup_required` (`-32018`). Save returns `restartRequired: true`; the daemon does not exit itself. The TUI sends `daemon.shutdown`, waits for the endpoint to close, respawns/connects and initializes again; it repeats the wizard if the restarted daemon still reports `setupRequired`.

The protocol changes are additive and do not bump `PROTOCOL_VERSION`: `setup.status`, `setup.test`, `setup.save`, `initialize.result.setupRequired`, the new `setup_required` error kind/code, and the `setup` capability. Existing `config_invalid` harness errors keep their prior wire mapping to `workspace_invalid` (`-32015`).

Embedding hosts may also pass optional ephemeral `systemPrompt` (`{ replace?, append? }`), `mcpServers` (`{ name, config }[]`), and `skillDirs` (`string[]` of absolute skill root paths) parameters to `session.create` and `session.resume` (advertised by capability `session.options`, without bumping `PROTOCOL_VERSION`). These options are validated by `readSessionHostOptions` in `packages/protocol/src/params.ts`, applied per session without mutating `settings.toml` or persisting into `session/created`; per-session MCP servers run in a session-scoped `McpHub` (`attachSessionMcpServers` in `apps/daemon/src/session-mcp.ts`) that closes when the session scope disposes, and `skillDirs` are exposed to that session's `# Skills` prompt section, commands, and `skill` tool via `packages-local`.

**Ephemeral host controls (issues #6/#7).** `session.create`/`session.resume` also accept `approval` (`{ mode: 'ask'|'read-only'|'allow-all', allowTools?: string[], denyTools?: string[] }`), `disabledTools` (`string[]`, a blacklist), `model` (a configured `[models.<name>]` string or `{ provider, model }` matched to a configured entry) and `reasoningEffort` (string), advertised by capability `session.hostControls`. A supplied `approval` policy replaces the settings-derived baseline wholesale for that session (omitted lists normalize to empty); the existing per-session `provideApprovalSession` shadow then enforces it. `disabledTools` is applied as a deny filter (`denyFilteredToolRegistry` in `packages/kernel/src/tools/registry.ts`) over the session tool layer, so names are absent from both model schemas and execution; registrations that happen afterward (session MCP/catalog tools) still pass through and are filtered by the same list. A host `model`/`reasoningEffort` is applied through `ModelSwitcher` (which logs `model/changed` for resume consistency but suppresses the `onChange` settings write-back); a model already pinned in the log wins on resume. The base prompt gates the `ask_human` guidance on the tool actually being present (`PromptBuilder.build(cwd, { toolNames })` → `buildBasePrompt`), so disabling `ask_human` also removes its instruction. These are ephemeral like the other host options and are re-supplied on resume; omitted fields keep the `settings.toml` behavior.

**Mid-turn steer (issue #4).** The canonical contract is an optional
`delivery: 'steer' | 'followUp'` on `turn.submit` (default `followUp`, which
keeps the historical queue-batching behavior). `delivery: 'steer'` is
advertised by capability `turn.steer`; the wire `PROTOCOL_VERSION` stays 1.
While a turn is active the input is parked in the per-turn `SteerQueue` and
injected at the next safe loop boundary via the durable `turn/steered` event;
it settles with the same single `turn/completed`. When idle (or the turn is
aborting) it degrades to the normal next-turn queue. The `turn.submit` result
additively echoes `delivery` and, for steer, `disposition: 'pending' |
'queued' | 'injected'`. `clientMessageId` is durable idempotency derived from
the log, so retries across restart return the same `inputId`. The standalone
`turn.steer` method and the `session.steer` capability are retained as aliases
for the earlier working shape; new clients should use `turn.submit` with
`delivery`. Headless clients must handle `turn/steered` by folding its
`inputIds` into the active turn so the submission settles on the shared
`turn/completed` (see the Dreamux integration notes).

## RPC method vertical slice

1. **Wire contract** — `packages/protocol/src/methods.ts`: the `Methods` map (params/result per request), the `Notifications` map, `MethodName`/`NotificationName`, `PROTOCOL_VERSION` (`1`) and `SUPPORTED_VERSIONS` (`readonly number[] = [1]`), `Capability`, `ServerInfo`, `AttachResult`. Add or change wire shapes here first.
2. **Framing / transport** — `packages/protocol/src/peer.ts`: `RpcPeer` is a symmetric JSON-RPC 2.0 endpoint writing one `JSON.stringify(message) + '\n'` frame; `LineDecoder` reassembles newline frames and buffers partial lines; `RemoteError` also lives here (`peer.ts:22`) and is re-exported from the barrel. `packages/protocol/src/errors.ts` defines `RpcError`, `toRpcError` and the wire `ErrorKind`/`ERRORS` kinds; `packages/protocol/src/client.ts` defines `typedClient`; `packages/protocol/src/socket.ts` defines `canConnect`. Barrel: `packages/protocol/src/index.ts`.
3. **Daemon handler** — `ClientConnection.methods` in `apps/daemon/src/connection.ts` has one entry per method. `handle` requires a successful `initialize` first (`not_initialized`), rejects unknown methods (`method_not_found`), and validates params with readers from `packages/protocol/src/params.ts`. `initialize` checks `protocolVersion` against `SUPPORTED_VERSIONS` and returns `server` (`ServerInfo`) plus `SERVER_CAPABILITIES`; setup mode adds `setupRequired`/the `setup` capability and gates non-setup methods. Setup params are validated by `parseSetupDraft` in `apps/daemon/src/setup.ts`.
4. **Kernel command/event** — handlers call `Kernel.bus`, the `CommandBus` from `packages/kernel/src/bus/command-bus.ts` (wired in `packages/kernel/src/kernel.ts`): `create`, `read`, `resume`, `submit`, `interrupt`, `listCommands`, `runCommand`, `status`, `canShutdown`, `approve`. `attach()` subscribes to a session and forwards updates as `session.event` / `session.delta` / `session.compact` / `session.reasoning`. Subagent tree changes and child-log relays become `agent.changed` / `agent.event` through `kernel.sessions.tree`.
5. **Projection / replay** — there is no separate protocol projection module. `attach()` returns logged events after `afterSeq`, or `snapshot: projectSnapshot(events, state)` from `packages/kernel/src/session/snapshot.ts` when `forceSnapshot` is set or `lastSeq - afterSeq > RESYNC_THRESHOLD`. The returned shape is the protocol `AttachResult`.
6. **TUI client boundary** — `apps/tui/src/session-client.ts` `SessionClient` owns the long session socket: `initialize`, then `session.create` or `session.resume`, auto-reconnect, seq-dedup exactly-once `apply`, buffering of notifications that race the attach reply, and typed callbacks (`onEvent`, `onSnapshot`, `onDelta`, subagents, commands). The short control/probe connection is `probeDaemon` in `apps/tui/src/daemon-probe.ts`. How these callbacks feed TUI state/rendering is owned by the TUI domain.

Method inventory is the `Methods` interface itself; current groups are setup status/test/save, session lifecycle/list, turn submit/interrupt, command list/run, daemon status/shutdown, `agent.history`, and `approval.respond`.

## `defaultProfile` plugin registration

`defaultProfile(dataDir, settings)` in `apps/daemon/src/profile.ts` returns an **ordered** `PluginEntry[]`: JSONL store at `join(dataDir, 'sessions')`, local plugin store at `join(dataDir, 'plugins')`, node plugin runner, optional model-source discovery, `mainModel(settings)`, `approvalClient` with `settings.approval`, validator, fs/shell/web/plan tools, `commandsCore`, `mcpClient`, `packagesLocal`, `loopDefault`, `compaction`, `workspaceLocal`, `promptDefault`, `multiagentDefault`.

Cautions when registering a built-in plugin:

- Add the workspace dependency to `apps/daemon/package.json`, import the plugin, and add it to `BUILTIN_PLUGINS` (the name -> definition map used by profile JSON `use` and settings model references). Add it to `defaultProfile` too if it should be on by default, in the correct order.
- Order is load-bearing: the file explicitly places `mcpClient` before `packagesLocal` because a package's `.mcp.json` servers are handed to the MCP hub during apply.
- Respect layering from `AGENTS.md`: plugins depend on `@unagent/contracts`, never on `@unagent/kernel` or another plugin package.
- `--profile <file>` uses `loadProfileFile` (`{ "plugins": [{ "use": "name" | "./mod.ts", "config": {} }] }`) instead of settings and `defaultProfile`. Named entries resolve through `BUILTIN_PLUGINS`; path entries are trusted operator code imported relative to the profile. Profile mode reports `ServerInfo.settings = null` and leaves the startup model/session config empty.

## Settings reload vs restart hash

`settings.toml` keys are snake_case on disk and camelCase on the `Settings` type. `loadSettings` parses/validates through the focused modules above; `applyEnvOverrides` honors `UNAGENT_MODEL_BASE_URL`, `UNAGENT_MODEL`, and `UNAGENT_API_KEY_ENV` for one-off runs. `/model` switches are written back to `[selected_model]` by `writeSelectedModel(file, target, effort?)`, which rewrites model identity and `reasoning_effort` in one atomic write: a non-empty string sets it; `null` (`/model … --default`) or omitted `undefined` (a model switch with no effort choice) both remove any existing effort line. That matches `ModelSwitcher.commit` assigning `effortValue = effort` on every switch, so a restart cannot re-pin the previous model's level onto the new one. Never write effort into a standalone `[model]` table on the provider/new format: an effort-only stub there fails `readModel` with `model.base_url is required` and bricks daemon startup. `main.ts` passes the parsed `selectedEffort` as kernel `initialEffort`, which seeds the `ModelSwitcher` state of fresh depth-0 sessions only when their log has no `model/changed` event (a logged switch, including an explicit `null` reset, wins on resume; child sessions do not inherit it); then `rememberModel` recomputes both hashes so the daemon does not flag its own write as an external change.

- **Build hash** — `computeBuildId(repoRoot)` in `packages/protocol/src/build.ts` returns a 16-char sha256 over sorted `.ts` files plus `package.json` under `packages`, `plugins`, `apps/daemon` (skipping `node_modules`, `test`, `.git`) and `pnpm-lock.yaml`. The daemon reports it in `ServerInfo.build`; the TUI computes it from the same checkout and compares in `staleReasons`.
- **Settings hash** — `hashText` (same file) is a 16-char sha256 of the whole settings file for `ServerInfo.settings.hash`. `restartRequiredSettingsHash(path)` in `apps/daemon/src/settings-policy.ts` hashes `restartRequiredSettingsText`, which deletes the keys in `SESSION_RELOADABLE_SETTING_PATHS` (`agent.max_script_calls`, `agent.script_hint_after`) and stable-stringifies the rest, so TOML comments/order do not affect it. It returns `null` when the file cannot be read/parsed. Other keys, including `agent.max_steps` and approval/model config, stay restart-required.
- **Session-reloadable script limits** — `main.ts` passes `session: resolveSessionConfig` to `createKernel`; this thunk re-reads settings for each **new** session and maps `max_script_calls` -> `maxScriptCalls` and `script_hint_after` -> `scriptHintEvery`. Already-running sessions keep `startupSessionConfig` (which also carries `maxContextTokens` from the selected model). The values are captured in the `session/created` event's `runtimeConfig`.
- **Release version** — `apps/daemon/src/version.ts` resolves `@unagent/cli`’s version (`../package.json` from the bundled `dist/daemon.mjs`, or `../../../packages/cli/package.json` in a source checkout) and reports it as `ServerInfo.version` (`dev` when no CLI manifest exists). CI builds the Rust TUI with `UNAGENT_CLI_VERSION=<package.json version>`; `apps/tui-rs/src/daemon.rs` exposes `CLIENT_VERSION`, `server_version`, `needs_upgrade_restart` and `wait_until_down`. This is the upgrade-restart signal; it is independent of `PROTOCOL_VERSION`.
- **Client comparison** — the removed TypeScript TUI had a `staleReasons` build/settings comparison; the build/settings-hash comparison itself is not ported to the Rust client yet (only the release-version gate above). The daemon still reports `build` and `settings.hash` in `ServerInfo`; a client can fall back to re-hashing the settings file against `ServerInfo.settings.hash` when `restartHash` is absent.

## Attachments and launcher restart safety

`AttachmentRegistry` (`apps/daemon/src/attachments.ts`) maps `connectionId -> Set<SessionId>` with `attach`, `detachConnection`, `clientCount` (distinct connections attached to at least one session) and `attachmentCount`. `server.ts` constructs one registry and passes the incrementing socket id into `ClientConnection`. A connection is counted only when `attach()` creates its first session subscription; `ClientConnection.close()` calls `detachConnection`. Short control probes that never attach to a session are therefore not counted.

Server-side gate in `connection.ts`:

- `daemon.status` returns `kernel.bus.status(...)` plus `attachedClients: attachments.clientCount`.
- `daemon.shutdown` without `force: true` declines (`{ accepted: false, activeTurns, attachedClients }`) when `clientCount > 0`. If accepted, it calls `kernel.bus.canShutdown` and runs `control.shutdown` after a `20 ms` delay so the reply reaches the socket first.

Client orchestration boundary: the Rust TUI (`apps/tui-rs/src/daemon.rs`) ensures a reachable daemon (spawns it detached with output to `daemon.log`), performs the one-shot version upgrade restart described above, and calls `daemon.shutdown`. It does not implement the removed TypeScript TUI's build/settings stale-probe, attached-client/busy restart prompts, or pid/SIGTERM planning; the upgrade restart is non-forced and relies on the server gate. The server-side `daemon.shutdown` check in `connection.ts` remains the enforcement boundary. See the TUI domain doc for the client side.

## Tests

- Daemon package tests live in `apps/daemon/test/`; run the protocol vertical slice with `pnpm vitest run apps/daemon/test/daemon.test.ts`. Sibling files cover `setup` (draft validation, TOML preservation and atomic permissions, secret retention and redaction, injected connection probe, and setup RPC guard), `settings`, `settings-policy`, `settings-write`, `model-entries`, `provider-settings`, `agent-settings`, `mcp-settings`, and `session-list`.
- `daemon.test.ts` boots the real `startServer` through `startTestDaemon` in `test/support/daemon.ts` on a temp socket, but builds the kernel from a small test plugin set with `FakeModel` and `MemorySessionStore` — **not** `defaultProfile`. It covers socket mode `0600`, initialize/version gating, attached-client counting and shutdown protection, streaming/interrupt, disconnect-survives-turn plus seq replay, concurrent approval responses, subagent `agent.changed`, and restart resume/resync snapshots.
- `settings-policy.test.ts` pins which TOML keys are ignored by the restart hash (`max_script_calls`, `script_hint_after`) versus retained (`max_steps`, approval).
- Launcher/probe orchestration and confirmation behavior were tested on the removed TypeScript TUI side in `apps/tui/test/daemon-launcher.test.ts` (that tree and its tests no longer exist); the Rust client now owns the boundary under `apps/tui-rs` (see its README, including the rendering/caret section). The Daemon RPC domain owns timeout and shutdown safety semantics, including attachment counts, `canShutdown`, force shutdown, and the server-side enforcement boundary; the TUI domain owns confirmation copy, TTY behavior, and prompt/menu UX.

## Change surfaces

| Scene | Read / touch when |
| --- | --- |
| Change first-run setup draft, save semantics, or setup RPC | `packages/protocol/src/methods.ts` setup types, `apps/daemon/src/setup.ts`, `setup-model.ts`, `setup-profile.ts`, `connection.ts` gate, `main.ts` mode fallback, `apps/tui-rs/src/setup.rs`; run `apps/daemon/test/setup.test.ts`. |
| Add or change an RPC method or notification | `packages/protocol/src/methods.ts`, then `apps/daemon/src/connection.ts` handler -> `Kernel.bus` / session events, then `apps/tui-rs/src/rpc.rs` + `model.rs`; add a `Capability` if old clients must gate on it. |
| Change framing, errors, or protocol version | `packages/protocol/src/peer.ts`, `errors.ts`, `methods.ts` version constants; both daemon and TUI peers share this package. |
| Change startup flags, `ServerInfo`, or control hooks | `apps/daemon/src/main.ts`, `server.ts`, `connection.ts` (`initialize`/`DaemonControl`), `methods.ts` `ServerInfo`; client consume side in `apps/tui-rs/src/rpc.rs`. |
| Add a built-in/default plugin or reorder the profile | `apps/daemon/src/profile.ts` (`BUILTIN_PLUGINS` + `defaultProfile`) and `apps/daemon/package.json`. |
| Add or validate a `settings.toml` key | `apps/daemon/src/settings.ts` or the matching `settings-*.ts` / `*-settings.ts`, `settings-template.ts`; touch `settings-policy.ts` and `main.ts` `resolveSessionConfig` if the key is session-reloadable. |
| Change build/settings staleness or restart prompts | `packages/protocol/src/build.ts`, `apps/daemon/src/settings-policy.ts` + `main.ts` info assembly. The Rust client does not yet implement the stale-probe/restart prompt. |
| Change attachment counting or shutdown safety | `apps/daemon/src/attachments.ts`, `connection.ts` `daemon.status`/`daemon.shutdown`, `server.ts` wiring; the Rust client calls `daemon.shutdown` through `apps/tui-rs/src/rpc.rs`. |
| Change home/dataDir/socket/log locations | `packages/protocol/src/paths.ts`, `apps/daemon/src/main.ts`, `apps/tui-rs/src/daemon.rs`. |
| Change snapshot projection or replay threshold | `packages/kernel/src/session/snapshot.ts`, `connection.ts` `attach` / `RESYNC_THRESHOLD`, `SessionClient` snapshot handling. |

## Update triggers

Update this document when:

- a method, notification, capability, error kind, or the protocol version changes in `packages/protocol/src/methods.ts`;
- a new daemon entry module or CLI flag is added, or `ServerInfo`/`DaemonControl` changes;
- a plugin is added to or reordered in `defaultProfile` / `BUILTIN_PLUGINS`;
- a settings key is added, renamed, or reclassified between restart-required and session-reloadable in `settings-policy.ts`;
- the build-id source roots or hash inputs in `packages/protocol/src/build.ts` change;
- attachment semantics or the `daemon.shutdown` / launcher confirmation / signal fallback flow changes;
- `UNAGENT_HOME`, dataDir, socket, or log path rules change in `packages/protocol/src/paths.ts`.

For a vertical-slice change, run the targeted daemon file plus `pnpm typecheck` and `pnpm lint`; cross-process/protocol changes should finish with `pnpm check` per `AGENTS.md`.
