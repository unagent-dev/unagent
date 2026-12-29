# TUI (Rust/Ratatui)

Scope: the sole terminal client `apps/tui-rs` (Rust + Ratatui) and its
boundary with the Node daemon over JSON-RPC. The run/CLI surface is documented
in `apps/tui-rs/README.md`; this page owns the render/state architecture and
non-obvious traps.

## Canonical files

| File | Owns |
| --- | --- |
| `apps/tui-rs/src/main.rs` | CLI parsing (`parse_args`), terminal setup, the `run` event loop (`run`), input key handling (`handle_key`, `handle_user_input_key`), reader/reconnect threads, clipboard/open-url. |
| `apps/tui-rs/src/ui.rs` | `draw` and every layout/widget: transcript, composer, plan, approval, ask_human slot, slash palette, command menu, status rows, agent panel/view. |
| `apps/tui-rs/src/model.rs` | `App` state and event projection: rows, tool/running sets, plans, approvals, agents, composer/input, shimmer targets. Largest module. |
| `apps/tui-rs/src/markdown.rs` | Markdown parsing/highlighting and width-aware wrapping for transcript rows. |
| `apps/tui-rs/src/cursor_backend.rs` | `CoalescedCursorBackend`: coalesces diff + final composer `MoveTo` into one flush and suppresses ratatui per-frame `Show`. |
| `apps/tui-rs/src/rpc.rs` | Typed JSON-RPC client and method/notification handling; request errors preserve the server `message`. |
| `apps/tui-rs/src/setup.rs` | Pre-TUI full-screen first-run wizard: `Config as` toggle (`Model entry` writes `[models.x]`, `Provider endpoint` writes `[providers.x]` + `[selected_model] provider/model`), vendor `Preset`/credential state, text/selector key handling, masked key display, `setup.status`/`setup.test`/`setup.save`, raw-mode/alternate-screen cleanup, pure state and render tests. |
| `apps/tui-rs/src/transport.rs` | Unix socket / Windows named-pipe connect and framed streams. On Windows the handle is opened `FILE_FLAG_OVERLAPPED` and each read/write completes through an event + `GetOverlappedResult`; never switch it back to synchronous I/O (see Windows trap below). Exports `test_pair()` for cross-platform in-process stream tests. |
| `apps/tui-rs/src/daemon.rs` | Socket-path resolution, daemon ensure/spawn, entry-candidate discovery. |
| `apps/tui-rs/src/host.rs` | `ServerMode` (`auto`/`stdio`/`shared`) parsing and `app-proxy` spawn/entry discovery for ephemeral stdio runs; the TS router is `packages/cli/src/app-proxy.ts`. |
| `apps/tui-rs/src/session_picker.rs`, `intro.rs` | Session chooser and first-run intro; `intro.rs` owns the shared half-block header grid renderer used by the built-in mascot and custom avatars. |
| `apps/tui-rs/src/avatar.rs` | Replacement-avatar loading/validation and the `avatar status/reset` CLI: `avatar.json` half-block frames plus the `kitty.json`/`avatar.png` HD asset. No image conversion. |
| `apps/tui-rs/src/kitty_img.rs` | Kitty graphics-protocol encoder: static PNG placement and native looping animation frames (`a=T`/`a=f` + `z` gaps + `a=a,s=3`), base64/chunking, Ghostty/Kitty capability detection. |

## Data flow

0. `main.rs` resolves `host::ServerMode` (`--no-daemon` → `stdio`, else `--server-mode`/`auto`) and calls `establish_runtime`, which for the default `auto` ensures a reachable shared daemon via `daemon::ensure_daemon` and connects directly, for `shared` connects only, and for `stdio` spawns the ephemeral app proxy. `ensure_daemon`/`establish_runtime` take a `progress` flag: the reconnect thread passes `false`, so launcher progress lines never land on a screen the TUI already owns, and a successful reattach clears the terminal before the repaint. It then initializes before the session picker or main terminal. While `initialize.result.setupRequired` is true, `setup::run_wizard` owns a separate raw-mode/alternate-screen terminal, calls `setup.status`/`setup.test`/`setup.save`, and returns saved/cancelled. On save, `main.rs` sends `daemon.shutdown`, waits for `wait_until_down`, runs `ensure_daemon` again, reinitializes and repeats the check; cancellation exits 0. The normal version-upgrade restart and session picker then run as before.
1. `main::run` polls crossterm events and drains `ConnectionEvent` from the
reader/reconnect threads into `App` (`model.rs`).
2. Server events are projected into `App` rows/state; streaming deltas update
transient text while durable events append rows.
3. Each dirty frame calls `ui::draw` into a `Terminal<CoalescedCursorBackend>`;
the diff is rendered, then the cursor is placed at the composer cell.
4. Input keys mutate `App` and send RPC commands; replies/events flow back
through the reader. The daemon domain owns the server side.

While a turn is running and the daemon advertises `session.steer`, **Enter**
sends `turn.steer` (next-step injection into the same turn) and **Tab** sends
`turn.submit` (explicit next-turn queue); without the capability Enter keeps
the historical `turn.submit` behavior. Pending inputs live in `App.pending_inputs`
(`PendingInput { kind: Steer|Queue|Notification, turn_id, text }`) and are rendered by
`draw_pending_dock` in the auxiliary stack above the composer: it is
backgroundless (pending text stays in the transcript layer until delivered),
with cyan `↳ steer · turn <id>` rows for the active turn and teal `⇥ queue ·
next turn` rows for the next turn; `pending_dock_height` reserves one trailing
blank row so the list is visually separated from the composer slab rather than
glued to it. The dock clears when `turn/steered` (steer injected; a cyan `↳
<text>` row plus a dim "已注入当前 turn …" tag is appended to the transcript)
or `turn/started` (queued item rendered as the normal `❯` user row) binds the id. Idle user input is
still echoed immediately and is not docked. The bottom status line shows
`Enter steer · Tab queue · Esc interrupt` plus `↳ N steer` / `⇥ N queue` counts.
Failed turn sends restore the draft via `pending_turn_sends`. The slash-palette
Tab completion arm and the approval/user-input modal key arms take precedence.

Multiline user echoes and delivered notices stay in one `Row`; the renderer's
inter-row spacer follows the complete message rather than each source newline,
so copied line breaks do not produce backgroundless blank gaps between lines.

Background task reports use `source: "peer"` **and** `intent: "notification"` on
`input/accepted`. Never classify the raw result/error `text` by prefix. Keep the
`inputId` in the dock (even when idle) until a `turn/steered` or `turn/started`
lists it. Both delivery paths append a `RowKind::Notification` row: only the
`◆ background task` header is purple/bold; long bodies (more than 3 lines or
180 chars) are collapsed behind a clickable `[+]` region and render in muted
gray when expanded. The delivered row is not a user echo or steer.
`notification.{taskId,agentName,status}` adds detail when present. Agent
history uses the same pending/delivered distinction.
For compact attach, `snapshot.pendingNotifications` restores unbound `{inputId,
text, notification?}` records; delivered `transcript` items have `kind:
"notification"`, `text`, and optional `notification`. Do not use
`pendingUserInputs`: that opens an editable `ask_human` prompt.

Model labels in the status line and intro use `model::display_model`: the kernel
key `provider/raw-id` is rendered as `[provider] raw-id`; attach info may also
supply `modelProvider` separately.

Thinking headers only appear for non-blank reasoning text. `ui::thinking_label`
marks estimates with `≈` (four UTF-8 bytes per token, based on the visible
summary, not hidden reasoning). `App.stream_reasoning_bytes` counts all deltas
before preview trimming. `model::thinking_row` pairs the `usage.reasoning`
field of `model/usage` with the next `model/message` for that
`(turnId, step)` during live updates and event replay. A reported count replaces
the estimate for that block; never use the session-wide footer total.
Thinking headers and status rows share `ui::format_compact`: plain counts below
1,000, then two decimal places with `k` or `M` (e.g. `1.28k`, `1.23M`).

## Image attachments (`/image`)

`/image <path> [path...]` stages local images (PNG/JPEG/WebP/GIF, ≤20 MiB each,
≤10 per message). The client reads and base64-encodes bytes (reusing
`kitty_img::base64_encode`), calls `attachment.put`, and stores the returned
`att_…` refs in `App.pending_attachments`; chips render in a tray above the
composer (`ui.rs`). `/image clear` drops all staged images and `/image remove <n>`
removes one. `submit_turn` sends `turn.submit { text, attachments:[{id}] }`
(text may be empty for image-only messages) and clears only the acked ids; RPC
failure keeps chips for retry. The daemon sniffs magic bytes and stores binary
blobs; the JSONL event keeps metadata/locator only. Feature capability is
`image-attachments`; older daemons return `unknown method attachment.put` and
the TUI shows an upgrade hint. Logic is in `apps/tui-rs/src/attachments.rs`
with unit tests; payload construction is pure/testable.

## Agent panel and background agents

The bottom agent panel/picker (`draw_agent_panel`, compact `draw_agent_strip`
when short) has `subagents` and `agents` top tabs and renders `App.agents`
from attach `subagents` and `agent.changed`; each row reads the shared
`AgentRef` (`reference = agent.subagent.unwrap_or(agent)`), and `kind` selects
the tab and `[sub]`/`[agent]` badge. It is a single full-width list with
inline activity; the former right-hand task-detail column was removed so the
agent panel and Task View stay decoupled. The panel reserves space only while
`App.has_agent_panel()` (`App.agents` is non-empty). Root-owned running tasks do not open it:
`main_running_tasks()` merges root `process_tasks` with running
`background_tasks` whose `parent_session_id` is the root session and feeds the
purple `draw_main_task_status` row above the composer. Tasks owned by nested
agents remain in that agent's Task View group.

The auxiliary stack order is plan, compaction strip, attachment tray, pending
dock, main-task status, then the code-mode badge. Therefore, when the named
statuses are present, the row nearest the composer is the code-mode tag,
followed by main-task status, then plan; `draw_presentation_badge` receives its
own bottom one-row rectangle instead of overlaying the plan header.

The Task View (`draw_task_view`) is a centered floating overlay painted after
the normal layout but before approval/confirmation modals. It opens with
`/task-view` or `o` while tasks are running. With the agent panel open, `o`
anchors the view to `selected_panel_agent_id()`; without an agent tree it opens
the unanchored/main task view without setting `agent_picker_open`. It groups `App.task_view_groups()` by
agent/session, shows only running tasks, and merges agent runs (`bg-n`, from
`background/task` events) with live shell/process tasks (`shell:bgN`, from
`ShellCapability.tasks()` / `session.processTasks` and `agent.processTasks`
relays). Group headers are not selectable; only task rows are. `j/k` selects
tasks, Enter opens agent history or non-destructive process output
(`processTask.output`), `x` kills via `processTask.kill` /
`backgroundTask.kill`, Esc/q closes, and the top-right `[x]` mouse region calls
the same close action. While open, `task_view_open` keeps the 60 ms tick redraw
active so ages/status refresh promptly. When no running tasks remain, the next
draw closes the view automatically. Opening with an agent anchor scrolls to and
selects that agent's first running task. Process tasks stream to append-only
`dataDir/tasks/logs/*.log`; `ProcessTaskInfo` carries `pid`/`logPath`, and
`processTask.output` tails that file. A `processes.json` journal lets a new
daemon list still-alive processes from the previous generation as `orphaned`
rows (rendered as `[orphan]`); they can be tailed/killed by pid but are not
adopted into the old in-memory process table. The bottom agent panel stays
visible only while an agent tree node exists; running root-owned tasks keep
the purple main-task row visible instead, and retained completed process
records alone do not keep either surface open. Rendering is covered by
`agent_panel_marks_background_agents_with_bg_badge`,
`main_task_status_sits_between_plan_and_code_mode_badge`, and
`task_view_renders_grouped_tasks` (the Task View test covers the centered
overlay, not the removed right column).

## Non-obvious rules

- Single hardware cursor. Do not draw a custom block caret in the buffer and
do not toggle `Show`/`Hide` per frame; both cause flicker. The visible caret is
the native blinking block with terminal default color.
- The cursor coordinate at the composer cell also anchors CJK IME candidate
windows, so keep `frame.set_cursor_position` on the composer geometry and keep
the final `MoveTo` in the same flush as the diff (see `cursor_backend.rs` and
the Rendering/caret section of `apps/tui-rs/README.md`).
- Frames are wrapped in synchronized output (`ESC[?2026h/l`) so supporting
terminals present the frame atomically; unsupported terminals ignore it.
- Shimmer is per-character color interpolation over running tool names; the
highlight target is the name span after the marker (nested rows have a `  | `
prefix). Keep the ramp wide/slow enough that per-frame channel steps stay small.
- Custom avatars loop from `avatar.json` frame delays. Do not turn the idle
  60 ms tick into a continuous redraw: `App::avatar_frame_changed` marks a
  frame dirty only on a boundary while `avatar_visible` (set from the
  transcript window) is true, so an avatar scrolled out of view stops
  repainting. The built-in mascot keeps its one-shot 1.8 s timeline.
- Width/wrapping must account for CJK wide glyphs and the 2-cell marker.
- Release binaries should be built with path remapping so build-machine paths
do not ship (documented in `apps/tui-rs/README.md`).
- The setup wizard is a separate pre-`Terminal` loop, not an `App` overlay. A RAII guard plus the early panic hook restore raw mode, leave the alternate screen and show the cursor on success/cancel/error/initialization failure/panic; its blocking RPC test/save calls are performed after drawing the busy state. It must not change `transport.rs` or the Windows named-pipe path.
- **Windows named-pipe I/O must stay overlapped.** The reader thread blocks on a duplicate handle while the main thread writes on the original; handles without `FILE_FLAG_OVERLAPPED` serialize synchronous I/O on the same kernel object and deadlock before the first frame (`command.list` is the write that blocks). The `transport::windows_concurrency_tests` regression covers this topology and runs on the `windows-latest` CI job.
- Windows startup calls `SetConsoleOutputCP/SetConsoleCP(CP_UTF8)` before writing UTF-8; clipboard copy uses `CF_UNICODETEXT` (the non-macOS branch is not a no-op on Windows); the debug keys log goes to `std::env::temp_dir()`.
- Setup secret input is masked in the buffer; the non-secret status response never contains the saved key. A blank inline key means “keep the existing saved key” on the daemon side.

## Tests

Rust unit/integration tests live alongside modules and are run with
`cargo test --manifest-path apps/tui-rs/Cargo.toml`; `cargo clippy` and
`cargo fmt --check` are the TUI gates. Many rendering/caret invariants are
asserted in `ui.rs`/`cursor_backend.rs` unit tests using `TestBackend`. The CI
`rust-tests` matrix runs the full suite on both `ubuntu-latest` and
`windows-latest`; Unix-only tests must be `#[cfg(unix)]`-gated or use
`transport::test_pair()` so the Windows compile stays green.

## Change scenes

| Scene | Start at |
| --- | --- |
| First-run setup wizard, fields/key bindings, setup RPC | `apps/tui-rs/src/setup.rs` + `main.rs` bootstrap; daemon contract in `.agents/domains/daemon-rpc/index.md` |
| Input/key handling, composer editing, key bindings | `apps/tui-rs/src/main.rs` (`handle_key`) + `model.rs` |
| Layout, widgets, overlays, approval/ask_human slots | `apps/tui-rs/src/ui.rs` |
| Event projection, rows, shimmer targets, agent state | `apps/tui-rs/src/model.rs` |
| Markdown rendering/wrapping/highlight | `apps/tui-rs/src/markdown.rs` |
| Cursor/flush/IME behavior | `apps/tui-rs/src/cursor_backend.rs` + `ui.rs` (`set_cursor_position`) |
| RPC methods or reconnect | `apps/tui-rs/src/rpc.rs`, `main.rs` reader/reconnect |
| Daemon bootstrap/socket path | `apps/tui-rs/src/daemon.rs`, `transport.rs`, `packages/protocol/src/paths.ts` |
| Custom avatar replacement/playback | [`replace-tui-avatar` runbook](../../runbooks/replace-tui-avatar.md); `avatar.rs` (asset loading + status/reset), `kitty_img.rs` (HD overlay), `intro.rs` (grid compositor), `ui.rs` (header + visibility), `main.rs` (load + frame tick) |

## Update triggers

Update this doc when module boundaries, the frame/cursor flush strategy, the
event-to-state projection, or the set of TUI gates changes; for RPC wire
changes also update the daemon-rpc domain doc.
