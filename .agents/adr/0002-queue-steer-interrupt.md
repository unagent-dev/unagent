# 2. Queue, steer and interrupt while a turn is running

Status: Accepted (2026-12-19)

## Context

unAgent previously accepted user input only into a single `Session.inbox` that is
spliced wholesale when a turn starts. A message sent while a turn was running
therefore always waited for the whole turn to finish and started a new turn — a
coarse queue with no way to redirect the active work.

Research on Codex, Claude Code and DeepSeek Harness (see
`docs/research/steer-*.md`) showed a shared constraint: no product can insert
text into an already-emitted model stream. A mid-turn message can only affect
the next model request, and the only safe injection point is after the previous
model message's tool calls have all logged results and before the next request
is built. The products distinguish three semantics — `steer` (same turn, next
step), `queue` (next turn) and `interrupt` (abort the current step/turn) — and
they differ on default keys and on what happens to pending input after stop.

unAgent is event-sourced: model history is projected from the JSONL log, and
resume reconstructs state from durable events. Any steer semantics must therefore
be expressible as logged events with a clear consumed/unconsumed distinction.

## Decision

Adopt three explicit semantics and implement the boundary steer in P1:

- **queue** — existing `turn.submit` / `Session.inbox` behavior; claimed at turn
  start and bound by `turn/started`.
- **steer** — canonical wire form is `turn.submit` with
  `delivery: 'steer'` (default `delivery: 'followUp'`), advertised by the
  `turn.steer` capability (issue #4; wire `PROTOCOL_VERSION` stays 1). The
  standalone `turn.steer` method and `session.steer` capability remain as aliases.
  The kernel records `input/accepted { intent: 'steer' }` and, while a turn is
  active and not aborting, parks the id in a per-turn `SteerQueue`
  (`packages/kernel/src/session/steer-inbox.ts`). The bundled `loop-default`
  calls the optional `TurnHandle.drainSteers()` at the top of each step and
  before returning a no-tool-call answer; the kernel appends durable
  `turn/steered { turnId, inputIds }`, which `deriveMessages` projects at that
  log position inside the same turn. Headless clients fold `turn/steered` ids
  into the active turn so the submission settles on the shared completion.
- **interrupt** — unchanged cooperative per-turn `AbortController`. Steers left
  unclaimed when the turn ends are flushed into the next-turn inbox, so Esc /
  interrupt never drops them (the DSH "parked but silent" failure mode).

Additional decisions from review:

- Esc/interrupt auto-continues with leftover steers as a new turn (D1).
- Steer messages get a projection-only anchoring envelope by default to avoid
  the "steer read as a new primary task" problem (Codex #29582); the log text is
  unchanged and `[steer] envelope = false` / `SessionConfig.steerEnvelope`
  disables it (D2).
- TUI keys while running: **Enter = steer**, **Tab = queue**, **Esc =
  interrupt**; Enter falls back to `turn.submit` without the capability (D3).
- The session log format bumps **1 → 2** with an additive migration that only
  advances the header (`turn/steered` and optional `intent`/`clientMessageId`
  are new). Old builds reject v2 with `log_version_unsupported`; daemon and TUI
  ship together (D4).
- `clientMessageId` idempotency is durable in P1: the `input/accepted` event is
  the index, so retries and daemon restarts return the same `inputId` (D6).

Preemptive step-scoped abort / send-now (Ctrl+Enter), interrupt-and-send and an
editable queue dock are deferred to P2; P1 steer is deliberately non-preemptive
and takes effect at the next safe boundary.

## Considered options

- Reuse the single inbox and only change timing — rejected because it cannot
  express same-turn injection, order relative to tool results, or idempotent
  replay.
- Abort the in-flight model request to inject immediately — rejected for P1:
  one `AbortController` currently means "end the turn"; a step-scoped cancel is a
  larger state-machine change and the boundary behavior already matches Claude
  Code/DSH defaults.
- Keep idempotency in daemon memory — rejected because it does not survive
  restart and the review chose durable idempotency from day one.
- Additive events without a format bump — rejected by review (D4) in favor of an
  explicit v2 migration so older binaries cannot misread the new boundary
  event.

## Consequences

- New durable event `turn/steered` and optional `input/accepted` fields;
  `SESSION_FORMAT_VERSION = 2` plus the first real `MIGRATIONS` entry. Recovery
  treats `turn/steered` input ids as consumed.
- Third-party `agent-loop@1` plugins that do not implement `drainSteers` keep
  working and degrade steers to next-turn queue.
- The TUI gains capability-gated key routing, a pending-steer projection and
  draft restore on send failure.
- Tests cover tool-boundary injection, envelope on/off, idempotent replay,
  interrupt continuation, v1→v2 migration and the RPC contract.
