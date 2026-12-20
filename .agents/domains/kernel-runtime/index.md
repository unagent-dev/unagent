# Kernel runtime

The session runtime core: the shared `@unagent/contracts` vocabulary, the `@unagent/kernel` engine (plugin host, command bus, sessions, agent tree, turns, model calls, event log, script runtime), and the typed `@unagent/protocol` RPC surface that exposes it.

## Capabilities

- Compose a daemon profile from plugins through typed `Services` and `PluginContext` registrations.
- Create, submit, interrupt, resume and close sessions; project logged events into model context and UI snapshots.
- Run model turns with streamed deltas, tool-pipeline gates, approval and interruption handling.
- Spawn and supervise subagents and bounded team agents as a tree of child sessions.
- Expose `run_script` sandboxes and code-mode tool presentation.
- Persist every session as an append-only event log and recover crashed runs from it.
- Guard all client actions behind one grant-checked command bus and one typed RPC method table.

## Canonical packages

| Package | Role | Start files |
| --- | --- | --- |
| `packages/contracts` | Shared types and contract-version constants for events, commands, tools, plugins, services, stores, model and loop | `packages/contracts/src/index.ts`, `packages/contracts/src/plugin.ts`, `packages/contracts/src/events.ts`, `packages/contracts/src/commands.ts` |
| `packages/kernel` | Runtime engine; depends only on `@unagent/contracts` at runtime | `packages/kernel/src/kernel.ts`, `packages/kernel/src/index.ts` |
| `packages/protocol` | `PROTOCOL_VERSION`, typed `Methods`/`Notifications`, newline-JSON RPC peer, param readers, socket/path/build helpers | `packages/protocol/src/methods.ts`, `packages/protocol/src/peer.ts`, `packages/protocol/src/index.ts` |

Persistence implementations and default behaviors live outside these packages: JSONL storage in `plugins/store-jsonl/src/jsonl-store.ts` (`LOG_FILE = 'events.jsonl'`), the agent loop in `plugins/loop-default`, context projection in `plugins/context-default`, prompt defaults in `plugins/prompt-default`, and profile wiring in `apps/daemon/src/profile.ts`.

## How the pieces connect

- **Composition and `PluginContext`.** `createKernel` (`packages/kernel/src/kernel.ts`) builds scopes `root -> profile -> session` (`packages/kernel/src/host/scope.ts`). `loadPlugins` (`packages/kernel/src/host/plugin-host.ts`) applies each `PluginDefinition` against the `PluginContext` implemented in `packages/kernel/src/host/plugin-context.ts`. `Services` in `packages/contracts/src/plugin.ts` is the service map; plugins `provide`/`get` capabilities such as `model`, `agentLoop`, `context`, `store`, `tools`, `commands` and `prompt`. Every registration is a disposer undone on unload.
- **PromptBuilder and sections.** `PromptBuilder.build(cwd, options?)` is the `prompt` service (`packages/contracts/src/plugin.ts`); `options.toolNames` carries the final session tool names so tool-specific guidance (e.g. the `ask_human` hint) is omitted when that tool is disabled. `ctx.section(build)` registers a `prompt:section` hook. Per request, `buildRequest`/`withSections` in `packages/kernel/src/session/model-call.ts` calls the builder with the filtered tool names, then appends sections in registration order; a throwing section is skipped instead of failing the request.
- **Command bus.** `CommandBus` (`packages/kernel/src/bus/command-bus.ts`) is the single entry point for client actions and checks `Principal` grants (`session.read`, `session.command`, `session.approve`, `device.create`, `device.admin`; see `ALL_GRANTS`). Slash commands implement `CommandDefinition`/`CommandRegistry` in `packages/contracts/src/commands.ts`; the kernel registry is `packages/kernel/src/commands/registry.ts`, built-in commands live in `plugins/commands-core/src`. A command receives a one-shot, revocable `SessionHandle`; after the command returns, the handle throws `handle_revoked`. Bare `/model` awaits `SessionHandle.refreshModels()` before rendering: this re-runs `modelSource`, atomically updates the shared `ModelDirectory`, coalesces concurrent refreshes and keeps the last good entries on error. Switching provider tabs reuses that snapshot; see `packages/kernel/test/model-refresh.test.ts`.
- **SessionManager and Session.** `SessionManager` (`packages/kernel/src/session/manager.ts`) creates logs via `Services.store`, forks a session scope, composes subagent services, and implements `resume`. `Session` (`packages/kernel/src/session/session.ts`) is an actor: `submit` appends `input/accepted` and queues the input; an idle session drains its inbox into turns. Mid-turn `steer` uses the separate `SteerQueue` in `packages/kernel/src/session/steer-inbox.ts` (next-step vs next-turn); acceptance, durable `clientMessageId` idempotency and disposition projection live there. Interrupt is cooperative through one `AbortController` per turn. `Session.subscribe` emits `SessionUpdate` (defined in `session/session-update.ts`): logged events plus unlogged `delta`/`reasoning`/`compact` streams.
- **Turn and model call.** `runTurn` (`packages/kernel/src/session/turn.ts`) appends `turn/started`, and `TurnController` (`packages/kernel/src/session/turn-handle.ts`) gives the `AgentLoop` service a frozen `TurnHandle` (`history`, `callModel`, `runTool`, optional `drainSteers`). Exactly one `turn/completed` is appended for every start, and `finish` closes calls left without results. `runModelStep` in `packages/kernel/src/session/model-call.ts` builds the request from the `prompt` service, `ContextProvider.project(log.events, { steerEnvelope })` and registered tools, streams the model, and drives tool calls through `ToolPipeline` (`packages/kernel/src/tools/pipeline.ts`, stages in `packages/kernel/src/tools/stages.ts`). The bundled `loop-default` calls `drainSteers` at the top of each step and before declaring a no-tool-call answer complete, so a steer lands after the previous tool batch and inside the same turn.
- **Context pressure and empty replies.** The salvage trigger compares the high-water mark against `max(estimateRequestTokens(request), last model/usage.input)`: the `JSON.length/4` estimate under-counts dense code/CJK contexts (~10–15%), so the provider's real prompt count is authoritative once available (the estimate alone covers the first request). Salvage still runs at most once per turn via `TurnController.salvageState`. A terminal message with empty `text` and no tool calls (a reasoning-only fragment, the long-context provider failure) is recovered once: salvage + rebuilt retry when a `contextCompactor` exists, otherwise one identical retry; a second empty reply becomes a failed step with an actionable `/compact` error instead of a silent `completed` turn. The provider `finish` reason is consumed and persisted as optional `AssistantMessage.finishReason` for diagnosis (not replayed on the wire). Regression: `packages/kernel/test/empty-completion.test.ts`.
- **Agent tree.** `AgentTree` (`packages/kernel/src/session/agent-tree.ts`) and `planChild` (`packages/kernel/src/session/child-plan.ts`, re-exported from `agent-tree.ts`) track open child sessions and enforce `MAX_AGENT_DEPTH = 3` and `MAX_TEAM_AGENTS = 8` from `packages/contracts/src/multiagent.ts`. `SessionManager.compose` narrows the child tool table (`filteredToolRegistry`, allow-list) and applies host `disabledTools` via `denyFilteredToolRegistry` (blacklist; registrations pass through), loads catalog plugins, and wraps the prompt with the child role (`withRole`). Delegation tools come from the `MultiagentProvider` service; task/team mechanics are `packages/kernel/src/session/agent-task.ts` and `packages/kernel/src/session/team.ts`. A child cannot change its own approval policy or model.
- **Detached background tasks.** `subagent`/`start_agent` accept `background: true`; `BackgroundTaskRunner` (`packages/kernel/src/session/background-runner.ts`) starts the child with an independent `AbortController` and returns a `{ status:'running', taskId, agent, name }` receipt immediately. `BackgroundTaskRegistry` (`packages/kernel/src/session/background-tasks.ts`, owned by `AgentTree`/`SessionManager` lifetime) stores `bg-n` records and enforces `MAX_BACKGROUND_TASKS_PER_SESSION = 8` running slots; completion/failure is injected to the parent via `parent.submit(text, 'peer')` with the `[background agent "<name>" completed]` header (idle parent opens a turn, busy parent queues). `background_tasks`/`background_task_output`/`background_task_kill` live in `plugins/multiagent-default/src/background-tools.ts`. The registry is process-local: children stay durable JSONL sessions, but a daemon restart loses running supervision (the class is the persistence seam).
- **run_script and code-mode scripts.** The model-facing tool is `runScriptTool` (`packages/kernel/src/scripts/tool.ts`, symbol `RUN_SCRIPT`, source cap `MAX_SCRIPT_SOURCE`); the kernel registers it only when the profile provides `pluginRunner.runScript`. Its own `execute` is never used: `createScriptHost` (`packages/kernel/src/scripts/host.ts`) runs the source through `PluginRunner.runScript` and routes each script `call(...)` back through `ToolPipeline` with a scoped `ScriptGrant`, writing child results in issue order. Code presentation is rendered by `packages/kernel/src/scripts/code-mode.ts` (`renderCodeModeNote`, `isCodeDirectTool`), task routing by `packages/kernel/src/scripts/route.ts` (`routeTask`), result hints by `packages/kernel/src/scripts/hints.ts`, and `/workflow` guidance by `packages/kernel/src/scripts/workflow.ts`. The actual isolated runner is a plugin (`plugins/plugin-runner-node`).
- **Event log and store.** `EventLog` (`packages/kernel/src/log/event-log.ts`) is the single writer for one session: it assigns `seq`, notifies subscribers synchronously, batches writes, and resolves durable appends only after fsync; a write failure poisons the log. Persistence is behind `SessionStore`/`SessionLogHandle` (`packages/contracts/src/store.ts`); the JSONL implementation writes `events.jsonl` in `plugins/store-jsonl/src/jsonl-store.ts`. `SessionManager.resume` runs `upgradeLog` (`packages/kernel/src/log/format.ts`), `recoverLog` (`packages/kernel/src/session/recovery.ts`) and plugin recovery hooks, then re-enqueues accepted-but-unconsumed inputs. `projectSnapshot` (`packages/kernel/src/session/snapshot.ts`) projects events for resume/UI.
- **Steer vs queue.** A normal `turn.submit` is next-turn queue (`Session.inbox`, splice at turn start). `turn.steer` records `input/accepted { intent: 'steer' }`; while a turn is active it goes to `SteerQueue` and is claimed at a safe boundary by `drainSteers`, which appends durable `turn/steered { turnId, inputIds }`. `deriveMessages` renders those user messages at that log position (with the optional anchoring envelope). Steers left when a turn ends are flushed into the inbox, so interrupt/finish never drops them. Recovery treats both `turn/started` and `turn/steered` input ids as consumed.
- **Structured output (issue #5).** A turn's schema is resolved in `Session.drain` from the first `input/accepted.outputSchema` among its inputs, else the ephemeral session host schema (`resolveTurnOutputSchema` in `packages/kernel/src/session/structured-output.ts`); it is passed into `TurnEnv`/`TurnController` and into `ModelCallEnv` (which appends a JSON-only prompt note). At the loop's single no-tool-call stop point, `loop-default` calls the optional `TurnHandle.validateFinalOutput` (JSON extraction + the `validator`/AJV service) via `structuredOutputGuard`; success returns `TurnOutcome.completed.output`/`structured`, failure logs durable `output/repair` and retries up to `MAX_OUTPUT_REPAIR_ATTEMPTS` (2 repairs), then returns `failed` with code `output_schema_retries_exhausted`. `deriveMessages` projects `output/repair` as a correction user message, so the next request carries the AJV errors. `ModelRequest.outputSchema` also lets provider plugins emit native constraints (`model-openai-compat` maps to `response_format`, default `json_object` with opt-in strict `json_schema` and a 400 strip-and-retry; `model-anthropic` maps to `output_config.format` when opted in); this AJV gate is always the final check.

### One submitted turn

1. RPC `turn.submit` reaches `CommandBus.submit` in `apps/daemon/src/connection.ts`, which calls `Session.submit` after the `session.command` grant check.
2. `Session` logs `input/accepted`, enqueues the `InputId`, and starts `drain` when idle.
3. `runTurn` logs `turn/started`; the profile's `AgentLoop` runs against the frozen `TurnHandle`.
4. Each `handle.callModel()` runs `runModelStep`: prompt builder + sections + projected history + tool schemas, streaming text/reasoning as transport-only updates.
5. Each tool call passes `ToolPipeline` validation, stage gates and approval; `tool/started` and `tool/result` are logged in model-issue order. Script child calls traverse the same pipeline via `ScriptGrant`.
6. The loop returns a checked `TurnOutcome`; `TurnController.finish` closes open calls and `turn/completed` is logged exactly once.
7. Durable events reach `events.jsonl`; after a crash, `resume` replays them and requeues orphaned accepted inputs.

## Key invariants

- **Contracts are the shared vocabulary.** Daemon, TUI, kernel and plugins exchange only types from `@unagent/contracts`; the package barrel is `packages/contracts/src/index.ts`. Wire/event changes start there.
- **Zero runtime dependencies in the core layer.** `scripts/check-deps.ts` lists `packages/contracts`, `packages/kernel` and `packages/protocol` in `ZERO_DEP_PACKAGES` and allows only `@unagent/contracts` in `dependencies`. Do not add arbitrary runtime imports there; Node built-ins and relative `.ts` imports are fine.
- **Plugins depend on contracts, never on kernel or each other.** The same check rejects plugin `dependencies` on `@unagent/kernel` or any `@unagent/plugin-*`. Cross-package behavior goes through `Services`, hook/stage registrations and contract interfaces. Test-only imports belong in `devDependencies`.
- **The event log is the recovery boundary.** Durable types are enumerated in `DURABLE_EVENTS` (`packages/contracts/src/events.ts`); `SESSION_FORMAT_VERSION` (currently 4) plus `upgradeLog`/`MIGRATIONS` govern format changes. v1→v2 added `turn/steered` and optional `intent`/`clientMessageId` on `input/accepted`; v2→v3 adds `output/repair` and optional `outputSchema` on `input/accepted`; v3→v4 adds optional image `attachments` metadata (locators only; bytes live in the binary blob store). All migrations only advance the header. Any state that must survive restart/resume must be a logged event, not ad hoc in-memory state. Streaming deltas are explicitly transport-only `SessionUpdate`s.
- **Image bytes stay out of the log.** User content is `string | UserContentBlock[]`; `deriveMessages` builds ordered text+image blocks from `input/accepted.attachments`, and `resolveRequestMessages` (`packages/kernel/src/session/resolve-images.ts`, re-exported via `session/context.ts`) inlines base64 `data` through the session `attachments` `AttachmentReader` before the provider. Tool images follow the same model: a `ToolResult` ok variant may carry `images: readonly ToolImageRef[]` (locator/metadata only), `deriveMessages` projects them as a text block plus `ToolContentBlock` image blocks, and the same resolver fills `data` for `tool` messages. The kernel pipeline provides `ExecContext.storeImage` (writes via `log.putBlobBytes`); image-aware `read_file` (`plugins/tools-fs`) routes by extension, sniffs magic bytes with `sniffImageMediaType` (contracts), enforces `MAX_IMAGE_BYTES`, and falls back to plain text for non-image content. A missing reader with image blocks throws `contract_violation`; text-only history remains a plain string.
- **Model-visible means logged.** A model request is built from log events via `ContextProvider`, the prompt builder/sections and the tool registry (`buildRequest` comment in `packages/kernel/src/session/model-call.ts`). Do not inject side-channel history.
- **Handles and scopes are bounded.** Command `SessionHandle`s are revoked when the command returns; `TurnHandle` rejects calls after `TurnController.finish`; session-scoped services and plugin registrations are disposed with the session/scope.

## Change surfaces

| Change | Read first |
| --- | --- |
| Event type, payload or durability | `packages/contracts/src/events.ts` (`SessionEventMap`, `DURABLE_EVENTS`); emit via `EventLog.append`; update `recovery.ts`, `snapshot.ts`/projection and `packages/protocol/src/methods.ts` notifications |
| Slash or client command | `packages/contracts/src/commands.ts`, `packages/kernel/src/bus/command-bus.ts`, `packages/kernel/src/commands/registry.ts`; built-ins in `plugins/commands-core/src` |
| Tool schema, execution or approval stage | `packages/contracts/src/tool.ts`, `packages/contracts/src/plugin.ts` (`StageHooks`), `packages/kernel/src/tools/pipeline.ts`, `stages.ts`, `approval.ts`, `session-policy.ts` |
| Session lifecycle or resume | `packages/kernel/src/session/manager.ts`, `session.ts`, `packages/kernel/src/log/event-log.ts`, `session/recovery.ts`, `log/format.ts`, `packages/contracts/src/store.ts` |
| Subagents, catalog, team or background tasks | `packages/kernel/src/session/agent-tree.ts`, `child-plan.ts`, `agent-task.ts`, `team.ts`, `background-runner.ts`, `background-tasks.ts`, `catalog.ts`, `packages/contracts/src/multiagent.ts` |
| Turn loop, interrupt or model call | `packages/kernel/src/session/turn.ts`, `turn-handle.ts`, `model-call.ts`, `packages/contracts/src/loop.ts`, `packages/contracts/src/model.ts` |
| Prompt builder or `ctx.section` | `packages/contracts/src/plugin.ts`, `packages/kernel/src/host/plugin-context.ts`, `packages/kernel/src/session/model-call.ts` (`withSections`); defaults in `plugins/prompt-default/src/prompt.ts` |
| `run_script` or code mode | `packages/kernel/src/scripts/tool.ts`, `host.ts`, `code-mode.ts`, `route.ts`, `hints.ts`, `workflow.ts`, `packages/contracts/src/plugin-runner.ts` |
| Runtime/saved/mounted plugins, `plugin_list`/load/unload | `packages/kernel/src/mounts/` (`registry.ts` `MountRegistry`/`prepareMounts`, `stored.ts` saved-plugin resolution and `MAX_DYNAMIC_LOOP_STEPS`/`MAX_DYNAMIC_LOOP_TOKENS`, `table.ts`, `tools.ts`), `Session.restoreMounts` | tests `mounts.test.ts`, `saved-plugins.test.ts`, `plugin-store-tools.test.ts`; storage/runner packages and profile wiring are owned by the [plugins domain](../plugins-and-tools/index.md) |
| RPC methods, framing, socket paths | `packages/protocol/src/methods.ts`, `peer.ts` (`RpcPeer`, `LineDecoder`), `params.ts`; then the [daemon-rpc domain](../daemon-rpc/index.md) and `apps/daemon/src/connection.ts` |
| Tests for a surface | Colocated `packages/kernel/test/<area>.test.ts`; dependency layering in `test/check-deps.test.ts`; cross-process recovery in `test/acceptance/crash-recovery.test.ts` |

## Targeted tests

```sh
pnpm vitest run packages/kernel/test/session.test.ts
pnpm vitest run packages/kernel/test/subagent.test.ts
pnpm vitest run packages/kernel/test/background-tasks.test.ts
pnpm vitest run packages/kernel/test/subagent-catalog.test.ts packages/kernel/test/team.test.ts
pnpm vitest run packages/kernel/test/turn-handle.test.ts packages/kernel/test/session-handle.test.ts
pnpm vitest run packages/kernel/test/empty-completion.test.ts packages/kernel/test/compact-salvage.test.ts
pnpm vitest run packages/kernel/test/model-switch.test.ts packages/kernel/test/model-refresh.test.ts packages/kernel/test/reasoning.test.ts
pnpm vitest run packages/kernel/test/event-log.test.ts packages/kernel/test/recovery.test.ts
pnpm vitest run packages/kernel/test/commands.test.ts
pnpm vitest run packages/kernel/test/pipeline.test.ts packages/kernel/test/stages.test.ts
pnpm vitest run packages/kernel/test/prompt-sections.test.ts packages/kernel/test/context.test.ts
pnpm vitest run packages/kernel/test/scripts.test.ts packages/kernel/test/route.test.ts
pnpm vitest run packages/kernel/test/mounts.test.ts packages/kernel/test/saved-plugins.test.ts packages/kernel/test/plugin-store-tools.test.ts
pnpm vitest run packages/kernel/test/plugin-host.test.ts packages/kernel/test/plugin-events.test.ts
pnpm vitest run test/check-deps.test.ts
pnpm vitest run test/acceptance/crash-recovery.test.ts
```

Vitest includes `packages/*/test/**`, `plugins/*/test/**`, `apps/*/test/**` and root `test/**` (`vitest.config.ts`). There are no colocated `packages/contracts/test` or `packages/protocol/test` directories; exercise contract/protocol changes through kernel tests plus daemon/TUI tests. For cross-package or session-event changes, finish with `pnpm check` as described in `AGENTS.md`.

## Update triggers

- Add, remove or rename a kernel module or an export in `packages/kernel/src/index.ts`.
- Change `PluginContext`, `Services`, contract version constants or any `packages/contracts/src` event/command/tool type.
- Add a `SessionEvent` type, alter `DURABLE_EVENTS`, bump `SESSION_FORMAT_VERSION`, or change recovery/snapshot behavior.
- Add an RPC method or notification in `packages/protocol/src/methods.ts`; update the daemon-rpc domain as well.
- Change the dependency layering rules in `scripts/check-deps.ts` or package manifests.
- Change the turn handle surface, script host grants, code-mode routing, or the canonical targeted test files.

## See also

- [daemon-rpc domain](../daemon-rpc/index.md): RPC method wiring, framing on the wire, daemon connection and client/probe details.
- Root `AGENTS.md`: required commands, dependency boundaries and the event vertical-slice checklist.
- `.agents/CONTRIBUTING.md`: domain-index shape and verification checklist.
