# unAgent TUI (Rust/Ratatui)

The sole terminal client for unAgent: a Rust + Ratatui UI over the local Node daemon.

## Run from the repository

Install Node >= 22.18 (the daemon runs `apps/daemon` directly from TypeScript) and stable Rust.

    pnpm install
    pnpm tui            # builds and runs the Rust client via cargo

By default (`--server-mode auto`) the client ensures the **shared daemon** is
running: if no endpoint accepts connections it spawns the daemon entry
(`apps/daemon/src/main.ts` in a checkout, `dist/daemon.mjs` in the npm package)
detached, appends output to `~/.unAgent/daemon.log`, waits for the endpoint,
and connects directly. The daemon survives the TUI and is shared by every
client; `unagent daemon stop` stops it and the next `unagent` starts it again.
Pass `--no-daemon` (or `--server-mode stdio`) for an independent ephemeral
`daemon --stdio` app server bridged through `packages/cli/src/app-proxy.ts`;
it is private to that TUI and exits with it. `--server-mode shared` connects
only to an already-running daemon and errors otherwise. A prebuilt binary can be
selected with `UNAGENT_TUI_BIN=/path/to/unagent-tui`.

If `$UNAGENT_HOME/settings.toml` is missing or has no valid model, the daemon stays
listening in setup mode and the TUI opens a full-screen first-run wizard. Choose
DeepSeek/OpenAI-compatible/Custom, edit base URL/model and inline key or `api_key_env`,
optionally test the connection, then save. The TUI shuts down the setup daemon, restarts
it, and continues into the normal session UI. Esc/Ctrl-C cancels with exit code 0.

## Background task notifications

The bottom agent panel lists **subagents** and **collaborative agents** with
status and `[bg]`; it is tied to the agent tree, not to shell tasks. When only
main-session shell/build tasks or root-spawned background agent runs are
active, the agent panel stays closed and a purple `◆ main tasks …` status row
appears above the composer.

Task records live in an independent centered Task View: open it with
`/task-view`, press `o` when running tasks exist, or select an agent and press
`o` to anchor the tree to that agent. The tree groups running agent runs and
live shell/build processes under their owner; only task rows are selectable,
ages refresh while the panel is open, and the panel closes automatically when
no tasks are running. Use `j/k` to choose, Enter to open history/output, `x`
to kill, `Esc`/`q` or the top-right `[x]` to close.

Above the composer, the fixed status order from nearest the input upward is:
code-mode tag, main-task status, then plan.

A `◆ pending · background task` entry above the composer is a read-only report,
not a steer or a request for input. When the model receives it in the current
or next turn, the entry moves into the transcript under a `◆ background task`
header marked `delivered`. Only the header is purple; long result/error bodies
are collapsed behind `[+]` and can be expanded with Enter or a click. The
header shows the task status, agent name, and ID when available. Your draft
stays in the composer throughout.

## CLI

    unagent [options] [session-id]
    unagent resume [session-id]
    unagent daemon start|stop|restart [--force] [--socket <path>] [--data-dir <path>]

Options: `--cwd <path>` (defaults to the current directory), `--socket <path>`,
`--session <id>`, `--pick-session` (numbered chooser), `--no-daemon` (ephemeral
stdio app server instead of the shared daemon), `--server-mode <auto|stdio|shared>`
(default `auto`: ensure + connect to the shared daemon),
`--yolo` (sandboxed autonomy: allow-all + shell sandbox + workspace files),
`--yolo-full`/`--dangerously-skip-permissions` (unsandboxed whole-machine),
`--version`/`-V`, `-h`/`--help`.

The default endpoint is `$UNAGENT_HOME/daemon.sock` (or `~/.unAgent/daemon.sock`); on
Windows x64 it is the named pipe matching `packages/protocol/src/paths.ts`.

### Windows

The Windows client uses overlapped named-pipe I/O: the reader thread blocks on a
duplicated handle while the main thread writes, and synchronous (non-overlapped)
handles serialize those operations and deadlock before the first frame. When
changing `transport.rs`, keep `FILE_FLAG_OVERLAPPED` plus an `OVERLAPPED` event
for both directions; the `windows-latest` CI job runs `cargo test`, including the
concurrency regression. Startup sets the console code page to UTF-8 and the copy
shortcut writes `CF_UNICODETEXT` to the clipboard. Building from source requires
the MSVC toolchain (Visual Studio Build Tools with the C++ workload); the
published npm package ships the prebuilt `win32-x64` binary.

## Custom avatar (replacement only)

The TUI replaces the built-in robot with an asset you place under
`$UNAGENT_HOME/avatar` (default `~/.unAgent/avatar`). unAgent does **not**
convert images itself: prepare the asset externally and drop it in that
directory. The first valid contract wins, in this order:

1. `kitty.json` plus `kitty/f*.png` — a native looping HD animation on
   terminals supporting the Kitty graphics protocol (Ghostty, Kitty, WezTerm,
   …). The manifest lists `{ "file": "kitty/f0.png", "gap_ms": 2100 }`
   frames; they are transmitted once and looped by the terminal at an ~18×9
   cell footprint.
2. `avatar.png` — one static HD Kitty image.
3. `avatar.json` — true-color half-block frames (`▀▄█`) for terminals without
   the Kitty protocol: `{"version":1,"width":N,"height":M /* even */,
   "frames":[{"delay_ms":120,"rgba":[row-major RGBA bytes]}]}`.

If no valid asset is present, the built-in robot is used.

    unagent avatar status     # show the installed replacement
    unagent avatar reset      # remove all replacement assets -> robot

From this repo use `pnpm avatar status` / `pnpm avatar reset`.

- Force the renderer: `UNAGENT_AVATAR_RENDER=kitty pnpm tui` or
  `UNAGENT_AVATAR_RENDER=halfblock pnpm tui`.
- The Kitty overlay is removed when the header scrolls out of view and on exit.
- `reset` removes `avatar.json`, `avatar.png`, `kitty.json` and the `kitty/`
  directory.

## Develop

    cargo test --manifest-path apps/tui-rs/Cargo.toml
    cargo clippy --manifest-path apps/tui-rs/Cargo.toml --all-targets
    cargo fmt --manifest-path apps/tui-rs/Cargo.toml

Modules: `main` (CLI/run loop), `setup` (first-run model wizard), `ui` (rendering/input), `cursor_backend`
(coalesced cursor/flush backend), `model` (state/events), `markdown`
(rendering/highlight), `rpc` (JSON-RPC), `transport` (Unix socket / Windows pipe),
`daemon` (bootstrap), `session_picker` (pre-TUI chooser), `intro`.

## Rendering and caret

The terminal has a single hardware cursor and ratatui moves it while writing
the diff. `src/cursor_backend.rs` (`CoalescedCursorBackend`) queues the final
`MoveTo` to the composer and flushes it together with the frame diff, while
suppressing ratatui's per-frame `Show`; frames are wrapped in synchronized
output (`ESC[?2026h/l`) so supporting terminals present them atomically.
Without this, the visible/IME-anchored cursor can linger on a shimmer or
status cell across a flush boundary.

The caret is the native blinking block cursor with the terminal default color.
Do not replace it with a buffer-drawn block or toggle `Show`/`Hide` per frame
(that causes flicker). Keep `frame.set_cursor_position` at the composer cell:
the same coordinate anchors CJK IME candidate windows.

Release binaries should be built with path remapping so build-machine paths do
not ship in the binary:

    RUSTFLAGS="--remap-path-prefix=$HOME=/build" cargo build --release --manifest-path apps/tui-rs/Cargo.toml
