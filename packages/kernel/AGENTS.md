# AGENTS.md — `packages/kernel`

Local guidance for work inside the kernel package. The root
[`AGENTS.md`](../../AGENTS.md) still applies; the full module map, every change
surface and the complete targeted-test list live in the
[kernel runtime domain doc](../../.agents/domains/kernel-runtime/index.md).

## Purpose

`@unagent/kernel` is the session runtime engine: plugin host and scopes,
grant-checked command bus, the `Session` actor and agent tree, turn/model-call
flow, tool pipeline, event-log wiring, `run_script` host and runtime mounts.
Its only runtime workspace dependency is `@unagent/contracts`.

## Start here

- `src/kernel.ts` — `createKernel` and top-level wiring.
- `src/session/` — `turn.ts`, `turn-handle.ts`, `model-call.ts`, `agent-tree.ts`,
  `snapshot.ts`, `recovery.ts`, and the session split by responsibility:
  `manager.ts` (registry of live sessions), `session-starter.ts` (builds one
  session's scope and services), `session-init.ts` (`SessionInit`, `Lineage`),
  `session.ts` (what a conversation can do), `session-loop.ts` (inbox, running
  turn, interrupt), `context-limit.ts` (the `/autocompact` cap and threshold
  compaction).
- `src/bus/command-bus.ts` — single grant-checked client-action entry point.
- `src/host/plugin-host.ts`, `src/host/plugin-context.ts` — activation order,
  scopes and disposers.
- `src/tools/pipeline.ts`, `stages.ts` — tool execution and approval gates.
- `src/tools/deferral.ts` — which tool schemas a request carries; `tool_search` and the logged `tool/loaded` set.
- `src/scripts/` and `src/mounts/` — `run_script` host and runtime plugins.

Use the domain doc's **Change surfaces** table to find the owner file for an
event, command, tool, resume, subagent, prompt-section, script or RPC change.

## Local commands

The package manifest defines no scripts; run Vitest and workspace checks from
the repo root:

```sh
pnpm vitest run packages/kernel/test/session.test.ts
pnpm vitest run packages/kernel/test/subagent.test.ts
pnpm vitest run packages/kernel/test/mounts.test.ts
pnpm typecheck && pnpm lint
```

Tests are colocated in `packages/kernel/test/*.test.ts`; cross-process recovery
lives in the root `test/acceptance/crash-recovery.test.ts`.

## Boundaries and traps

- Zero-dependency core: only `@unagent/contracts` may appear under
  `dependencies` (`scripts/check-deps.ts` `ZERO_DEP_PACKAGES`), and lint bans
  other bare imports in `src`. Use `.ts` extensions on relative imports.
- State that must survive restart/resume must be a durable logged event
  (`DURABLE_EVENTS` in `@unagent/contracts`). Deltas are transport-only
  `SessionUpdate`s. Bump `SESSION_FORMAT_VERSION` and the upgrade path when the
  log format changes.
- EventLog notifications are ordered by `seq`. A durable event is notified only
  after the batch containing it fsyncs; non-durable events may be notified
  before a later durable fsync finishes, but the serial notification chain keeps
  every subscriber-visible order equal to `seq`.
- Exactly one `turn/completed` is appended per `turn/started`. Command
  `SessionHandle`s revoke when the command returns and `TurnHandle` rejects
  after finish; never retain and call them past their scope.
- Child sessions cannot loosen approval or switch models. Agent depth and team
  caps (`MAX_AGENT_DEPTH`, `MAX_TEAM_AGENTS`) are contract constants; `planChild`
  withholds `AGENT_LAUNCH_TOOL_NAMES` from a session at the depth cap.
- Plugin packages must not be imported from kernel `src`; the plugin packages
  used here appear only in `devDependencies` for tests.
