mod attachments;
mod avatar;
mod cursor_backend;
mod daemon;
mod host;
mod intro;
mod kitty_img;
mod markdown;
mod model;
mod rpc;
mod session_picker;
mod setup;
mod transport;
mod ui;

use std::error::Error;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::panic;
#[cfg(target_os = "macos")]
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

use crate::cursor_backend::CoalescedCursorBackend;
use model::App;
use ratatui::crossterm::event::{
    self, Event, KeyCode, KeyEvent, KeyEventKind, KeyModifiers, MouseButton, MouseEventKind,
};
use ratatui::crossterm::execute;
use ratatui::crossterm::terminal::{
    disable_raw_mode, enable_raw_mode, EnterAlternateScreen, LeaveAlternateScreen,
};
use ratatui::prelude::*;
use serde_json::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum YoloMode {
    /// Sandboxed autonomy: allow-all prompts off, shell + files confined.
    Sandboxed,
    /// Bare-metal autonomy: whole-machine access, no sandbox.
    Full,
}

#[derive(Debug, Clone, Default)]
struct Cli {
    socket: Option<String>,
    cwd: Option<String>,
    session: Option<String>,
    pick_session: bool,
    no_daemon: bool,
    server_mode: Option<String>,
    yolo: Option<YoloMode>,
}

fn parse_args() -> Cli {
    parse_args_from(std::env::args().skip(1))
}

fn parse_args_from<I>(args: I) -> Cli
where
    I: IntoIterator<Item = String>,
{
    let mut cli = Cli::default();
    let mut positionals: Vec<String> = Vec::new();
    let mut args = args.into_iter();
    while let Some(arg) = args.next() {
        let (flag, inline_value) =
            arg.split_once('=')
                .map_or((arg.as_str(), None), |(flag, value)| {
                    if matches!(flag, "--socket" | "--cwd" | "--session" | "--server-mode") {
                        (flag, Some(value.to_string()))
                    } else {
                        (arg.as_str(), None)
                    }
                });
        match flag {
            "--socket" => cli.socket = inline_value.or_else(|| args.next()),
            "--cwd" => cli.cwd = inline_value.or_else(|| args.next()),
            "--session" => cli.session = inline_value.or_else(|| args.next()),
            "--pick-session" => cli.pick_session = true,
            "--no-daemon" => cli.no_daemon = true,
            "--server-mode" => cli.server_mode = inline_value.or_else(|| args.next()),
            // Recommended sandboxed yolo preset (allow-all + sandbox on + fs workspace).
            "--yolo" => cli.yolo = Some(YoloMode::Sandboxed),
            // Whole-machine yolo (Claude bare-metal bypassPermissions flavor).
            "--yolo-full" | "--dangerously-skip-permissions" => cli.yolo = Some(YoloMode::Full),
            "--help" | "-h" => {
                println!("unagent (Ratatui TUI)\n\nUsage: unagent [options] [session-id]\n       unagent resume [session-id]\n       unagent daemon start|stop|restart [--force] [--socket <path>] [--data-dir <path>]\n\nOptions:\n  --cwd <path>     working directory for a new session (default: current dir)\n  --socket <path>  daemon socket/pipe endpoint\n  --session <id>   resume a specific session\n  --pick-session   choose a session from a list\n  --no-daemon      run an independent ephemeral stdio app server instead of the shared daemon
  --server-mode <auto|stdio|shared>
                   choose local runtime routing (default: auto)\n  --yolo           start with sandboxed autonomy (allow-all + sandbox + workspace files)\n  --yolo-full, --dangerously-skip-permissions\n                   start with full whole-machine access (no sandbox)\n  --version, -V    show version\n  -h, --help       show this help");
                std::process::exit(0);
            }
            "--version" | "-V" => {
                println!("unagent {}", daemon::CLIENT_VERSION.unwrap_or("dev"));
                std::process::exit(0);
            }
            other if !other.starts_with('-') => positionals.push(other.to_string()),
            _ => {}
        }
    }
    if let Some(first) = positionals.first() {
        if first == "resume" {
            if let Some(id) = positionals.get(1) {
                cli.session = Some(id.clone());
            } else {
                cli.pick_session = true;
            }
        } else {
            cli.session = Some(first.clone());
        }
    }
    cli
}

type RpcWriter = Box<dyn Write + Send>;
type RpcReader = BufReader<Box<dyn Read + Send>>;

enum ConnectionEvent {
    Message(Value),
    Lost,
    Restored {
        reader: RpcReader,
        writer: RpcWriter,
        attach: Value,
        pending: Vec<Value>,
    },
}

fn connect_socket_runtime(socket_path: &str) -> Result<(RpcReader, RpcWriter), Box<dyn Error>> {
    let (reader, writer) = rpc::connect(socket_path)?;
    Ok((
        BufReader::new(Box::new(reader.into_inner())),
        Box::new(writer),
    ))
}

fn connect_proxy_runtime(
    proxy: &mut host::ProxyProcess,
) -> Result<(RpcReader, RpcWriter), Box<dyn Error>> {
    let stdout = proxy
        .child
        .stdout
        .take()
        .ok_or("proxy stdout unavailable")?;
    let stdin = proxy.child.stdin.take().ok_or("proxy stdin unavailable")?;
    Ok((BufReader::new(Box::new(stdout)), Box::new(stdin)))
}

/// Establish the RPC runtime for the selected routing mode.
///
/// - `Auto` (default): ensure a detached shared daemon is listening on the
///   endpoint, then connect directly. The daemon survives the TUI and is
///   shared by every client.
/// - `Shared`: connect only to an already-running shared daemon.
/// - `Stdio` (`--no-daemon` / `--server-mode stdio`): spawn an ephemeral
///   `daemon --stdio` app server through the app proxy. If the proxy entry is
///   unavailable (e.g. a raw source checkout without the CLI bundle), fall back
///   to a direct socket so a manually started `pnpm daemon` still works.
fn establish_runtime(
    mode: host::ServerMode,
    socket_path: &str,
    progress: bool,
) -> Result<(RpcReader, RpcWriter, Option<host::ProxyProcess>), String> {
    match mode {
        host::ServerMode::Auto => {
            daemon::ensure_daemon(socket_path, progress)?;
            let (reader, writer) = connect_socket_runtime(socket_path)
                .map_err(|error| format!("cannot connect to daemon at {socket_path}: {error}"))?;
            Ok((reader, writer, None))
        }
        host::ServerMode::Shared => {
            let (reader, writer) = connect_socket_runtime(socket_path).map_err(|error| {
                format!(
                    "shared daemon is not reachable at {socket_path}: {error}; start it with `unagent daemon start`"
                )
            })?;
            Ok((reader, writer, None))
        }
        host::ServerMode::Stdio => match host::spawn_proxy(mode, socket_path) {
            Ok(mut proxy) => {
                let (reader, writer) = connect_proxy_runtime(&mut proxy)
                    .map_err(|error| format!("cannot connect through app proxy: {error}"))?;
                Ok((reader, writer, Some(proxy)))
            }
            Err(proxy_error) => {
                let (reader, writer) = connect_socket_runtime(socket_path).map_err(|error| {
                    format!(
                        "cannot start an ephemeral app server ({proxy_error}) and no daemon is reachable at {socket_path}: {error}; build the CLI bundle or start one with `pnpm daemon`"
                    )
                })?;
                Ok((reader, writer, None))
            }
        },
    }
}

fn spawn_reader(mut reader: RpcReader, tx: mpsc::Sender<ConnectionEvent>) {
    thread::spawn(move || loop {
        let mut line = String::new();
        match reader.read_line(&mut line) {
            Ok(0) | Err(_) => {
                let _ = tx.send(ConnectionEvent::Lost);
                break;
            }
            Ok(_) => {
                if let Ok(message) = serde_json::from_str::<Value>(line.trim()) {
                    if tx.send(ConnectionEvent::Message(message)).is_err() {
                        break;
                    }
                }
            }
        }
    });
}

fn spawn_reconnect(
    tx: mpsc::Sender<ConnectionEvent>,
    socket_path: String,
    cwd: String,
    session_id: String,
    after_seq: u64,
    server_mode: host::ServerMode,
) {
    thread::spawn(move || loop {
        let attempt = (|| {
            let (mut reader, mut writer, _proxy) =
                establish_runtime(server_mode, &socket_path, false).ok()?;
            rpc::initialize(&mut reader, &mut writer).ok()?;
            let session = if session_id.is_empty() {
                None
            } else {
                Some(session_id.as_str())
            };
            let (attach, pending) =
                rpc::attach(&mut reader, &mut writer, &cwd, session, after_seq, None).ok()?;
            Some((reader, writer, attach, pending))
        })();

        if let Some((reader, writer, attach, pending)) = attempt {
            let _ = tx.send(ConnectionEvent::Restored {
                reader,
                writer,
                attach,
                pending,
            });
            return;
        }
        thread::sleep(Duration::from_millis(500));
    });
}

fn install_panic_hook() {
    let original = panic::take_hook();
    panic::set_hook(Box::new(move |info| {
        let _ = disable_raw_mode();
        let _ = execute!(
            io::stdout(),
            LeaveAlternateScreen,
            event::DisableMouseCapture,
            ratatui::crossterm::cursor::Show
        );
        original(info);
    }));
}

/// Switch the Windows console input/output code pages to UTF-8. Best effort:
/// failures are non-fatal because Windows Terminal and redirected output do
/// not need this, and the TUI still runs.
#[cfg(windows)]
fn enable_utf8_console() {
    use windows_sys::Win32::System::Console::{SetConsoleCP, SetConsoleOutputCP};
    const CP_UTF8: u32 = 65001;
    // SAFETY: these take a code page id and return a BOOL; no handles involved.
    unsafe {
        let _ = SetConsoleOutputCP(CP_UTF8);
        let _ = SetConsoleCP(CP_UTF8);
    }
}

fn main() -> Result<(), Box<dyn Error>> {
    // Windows consoles default to the OEM code page (e.g. 936/949/932); the
    // TUI writes UTF-8. Switch both code pages before any output so CJK and
    // box-drawing glyphs decode correctly in classic conhost. Windows
    // Terminal already speaks UTF-8 and ignores these harmlessly.
    #[cfg(windows)]
    enable_utf8_console();

    // Off-TUI utility subcommands (image → avatar conversion/preview) run
    // before any daemon/terminal setup.
    let mut raw_args = std::env::args().skip(1);
    if let Some(first) = raw_args.next() {
        if first == "avatar" {
            let rest: Vec<String> = raw_args.collect();
            if let Err(error) = avatar::run_cli(&rest) {
                eprintln!("unagent avatar: {error}");
                std::process::exit(1);
            }
            return Ok(());
        }
    }

    let mut cli = parse_args();
    // Install before the setup wizard so a panic there also restores the terminal.
    install_panic_hook();
    let socket_path = cli.socket.clone().unwrap_or_else(daemon::default_socket);
    let cwd = cli
        .cwd
        .clone()
        .or_else(|| {
            std::env::current_dir()
                .ok()
                .map(|p| p.display().to_string())
        })
        .unwrap_or_else(|| ".".to_string());

    let server_mode = host::ServerMode::parse(cli.server_mode.as_deref(), cli.no_daemon);
    let (mut reader, mut writer, runtime_proxy) =
        establish_runtime(server_mode, &socket_path, true).map_err(io::Error::other)?;
    // Keep the ephemeral stdio proxy (--no-daemon) alive for the whole session.
    // For Auto/Shared this is None and the TUI talks to the shared daemon directly.
    let _runtime_proxy = runtime_proxy;
    let mut init = rpc::initialize(&mut reader, &mut writer).map_err(|error| {
        io::Error::other(format!(
            "daemon initialization failed at {socket_path}: {error}"
        ))
    })?;

    // A fresh UNAGENT_HOME or an invalid model configuration starts the daemon
    // in setup mode. Run the full-screen wizard before the session picker and
    // main TUI; after saving, restart the daemon into its normal profile.
    while init
        .get("setupRequired")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        let saved = setup::run_wizard(&mut reader, &mut writer)?;
        if !saved {
            println!("unagent: setup cancelled. No model was saved.");
            return Ok(());
        }
        let _ = rpc::request(
            &mut reader,
            &mut writer,
            9002,
            "daemon.shutdown",
            serde_json::json!({ "reason": "first-run setup saved" }),
        );
        drop(reader);
        drop(writer);
        daemon::wait_until_down(&socket_path, Duration::from_secs(8));
        daemon::ensure_daemon(&socket_path, true).map_err(|message| {
            io::Error::other(format!("could not restart daemon after setup: {message}"))
        })?;
        (reader, writer) = connect_socket_runtime(&socket_path).map_err(|error| {
            io::Error::other(format!(
                "cannot reconnect to restarted daemon at {socket_path}: {error}"
            ))
        })?;
        init = rpc::initialize(&mut reader, &mut writer).map_err(|error| {
            io::Error::other(format!(
                "restarted daemon initialization failed at {socket_path}: {error}"
            ))
        })?;
    }

    if cli.pick_session && cli.session.is_none() {
        if let Some(id) = session_picker::pick(&socket_path, &cwd) {
            cli.session = Some(id);
        }
    }

    // A globally upgraded CLI can still be talking to a long-lived daemon
    // spawned by the previous install on the version-independent socket.
    // Replace it once with the bundled entry, then reconnect. A daemon
    // serving another attached TUI declines non-forced shutdown, in which
    // case we simply keep using it rather than killing a live session.
    if daemon::needs_upgrade_restart(
        daemon::CLIENT_VERSION,
        daemon::server_version(&init).as_deref(),
    ) {
        let reported = daemon::server_version(&init).unwrap_or_else(|| "unknown".to_string());
        eprintln!(
            "unagent: daemon version {reported} is older than client {}; restarting daemon…",
            daemon::CLIENT_VERSION.unwrap_or("dev")
        );
        let _ = rpc::request(
            &mut reader,
            &mut writer,
            9001,
            "daemon.shutdown",
            serde_json::json!({ "reason": "unagent client upgraded" }),
        );
        drop(reader);
        drop(writer);
        daemon::wait_until_down(&socket_path, Duration::from_secs(6));
        if let Err(message) = daemon::ensure_daemon(&socket_path, true) {
            eprintln!("unagent: could not restart daemon: {message}");
        }
        (reader, writer) = connect_socket_runtime(&socket_path)?;
        init = rpc::initialize(&mut reader, &mut writer)?;
        if daemon::needs_upgrade_restart(
            daemon::CLIENT_VERSION,
            daemon::server_version(&init).as_deref(),
        ) {
            eprintln!(
                "unagent: daemon version did not update; continuing with the running daemon."
            );
        }
    }

    let yolo_approval = cli
        .yolo
        .map(|mode| rpc::yolo_approval(mode != YoloMode::Full));
    let (attach, pending) = rpc::attach(
        &mut reader,
        &mut writer,
        &cwd,
        cli.session.as_deref(),
        0,
        yolo_approval,
    )?;

    let (tx, rx) = mpsc::channel::<ConnectionEvent>();
    spawn_reader(reader, tx.clone());

    enable_raw_mode()?;
    let mut stdout = io::stdout();
    execute!(
        stdout,
        EnterAlternateScreen,
        event::EnableMouseCapture,
        event::EnableBracketedPaste
    )?;
    let backend = CoalescedCursorBackend::new(stdout);
    let mut terminal = Terminal::new(backend)?;
    // Native blinking block caret with the terminal's default color. The
    // CoalescedCursorBackend keeps ratatui from emitting Show before the final
    // MoveTo and coalesces diff + placement into one flush, so animated shimmer
    // rows never hold the visible/IME-anchored cursor across a flush boundary.
    execute!(
        io::stdout(),
        ratatui::crossterm::cursor::Show,
        ratatui::crossterm::cursor::SetCursorStyle::BlinkingBlock
    )?;

    let mut app = App::new(cwd, Box::new(writer), attach);
    app.set_server_capabilities(&init);
    app.avatar = avatar::load_installed();
    if kitty_img::supported() {
        app.avatar_kitty = avatar::load_kitty();
    }
    for message in pending {
        app.handle_server_message(message);
    }
    app.refresh_commands();
    let result = run(&mut terminal, &mut app, &rx, &tx, &socket_path, server_mode);

    // Remove the Kitty overlay before leaving the alternate screen.
    if app.kitty_sent.is_some() && kitty_img::supported() {
        let mut out = io::stdout();
        let _ = kitty_img::delete_image(&mut out, kitty_img::AVATAR_IMAGE_ID);
    }

    disable_raw_mode()?;
    execute!(
        terminal.backend_mut(),
        LeaveAlternateScreen,
        event::DisableMouseCapture,
        event::DisableBracketedPaste,
        ratatui::crossterm::cursor::SetCursorStyle::DefaultUserShape,
        ratatui::crossterm::cursor::Show
    )?;
    terminal.show_cursor()?;
    if result.is_ok() {
        print_resume_hint(&app.session_id);
    }
    result
}

/// Leaves the same runnable session id hint as the TypeScript TUI after intentional exit.
fn print_resume_hint(session_id: &str) {
    if session_id.is_empty() || session_id == "unknown" {
        return;
    }
    println!("\u{1b}[90m↳ unagent resume \u{1b}[1m{session_id}\u{1b}[0m");
    let _ = io::stdout().flush();
}

fn run(
    terminal: &mut Terminal<CoalescedCursorBackend<io::Stdout>>,
    app: &mut App,
    rx: &mpsc::Receiver<ConnectionEvent>,
    tx: &mpsc::Sender<ConnectionEvent>,
    socket_path: &str,
    server_mode: host::ServerMode,
) -> Result<(), Box<dyn Error>> {
    // (column, row, in_composer, dragged)
    let mut mouse_press: Option<(u16, u16, bool, bool)> = None;
    let mut reconnecting = false;
    let tick_interval = Duration::from_millis(60);
    let mut next_tick = Instant::now() + tick_interval;
    let mut dirty = true;
    while !app.should_exit {
        let mut received_server_message = false;
        while let Ok(event) = rx.try_recv() {
            match event {
                ConnectionEvent::Message(message) => {
                    app.handle_server_message(message);
                    received_server_message = true;
                }
                ConnectionEvent::Lost => {
                    if !reconnecting {
                        reconnecting = true;
                        app.connection_status =
                            Some("● disconnected from daemon · reconnecting…".to_string());
                        let reconnect_mode = if app.upgrade_status.is_some() {
                            host::ServerMode::Shared
                        } else {
                            server_mode
                        };
                        spawn_reconnect(
                            tx.clone(),
                            socket_path.to_string(),
                            app.cwd.clone(),
                            app.session_id.clone(),
                            app.last_seq,
                            reconnect_mode,
                        );
                        dirty = true;
                    }
                }
                ConnectionEvent::Restored {
                    reader,
                    writer,
                    attach,
                    pending,
                } => {
                    app.replace_writer(Box::new(writer));
                    app.apply_reattach(attach);
                    app.upgrade_status = None;
                    for message in pending {
                        app.handle_server_message(message);
                    }
                    app.refresh_commands();
                    app.connection_status = None;
                    reconnecting = false;
                    spawn_reader(reader, tx.clone());
                    // Anything written to the terminal while we were disconnected
                    // (daemon launcher progress, shell noise) lands on top of the
                    // composer; wipe it so the reconnected frame is clean.
                    let _ = terminal.clear();
                    dirty = true;
                }
            }
        }
        dirty |= received_server_message;
        if app.expire_copy_feedback(Instant::now()) {
            dirty = true;
        }

        if dirty {
            // Synchronized output (mode 2026) makes Ghostty/other supporting
            // terminals present the whole frame at once; unsupported terminals
            // ignore the markers. The CoalescedCursorBackend additionally writes
            // the diff and the final composer MoveTo in one flush, so the
            // active/IME-anchored cursor never lingers on a shimmer cell.
            let _ = execute!(
                terminal.backend_mut(),
                ratatui::crossterm::terminal::BeginSynchronizedUpdate
            );
            // Map to () so the CompletedFrame borrow of terminal is released
            // before backend_mut() is used for EndSynchronizedUpdate.
            let draw_result = terminal.draw(|frame| ui::draw(frame, app)).map(|_| ());
            let _ = execute!(
                terminal.backend_mut(),
                ratatui::crossterm::terminal::EndSynchronizedUpdate
            );
            draw_result?;
            sync_kitty_avatar(app);
            dirty = false;
        }

        let poll_timeout = next_tick.saturating_duration_since(Instant::now());
        if event::poll(poll_timeout)? {
            let mut pending_event = event::read()?;
            let mut input_changed = false;
            // Drain the rest of an input burst before drawing. Otherwise a slow frame
            // makes repeated characters/Backspace events queue up and feel dropped.
            loop {
                // All-motion mouse tracking delivers a `Moved` event for every
                // pixel of hover. It changes no state, so redrawing the whole
                // screen at that rate wastes CPU and can make an animated plan
                // feel sluggish; only state-changing events mark the frame dirty.
                if !matches!(
                    pending_event,
                    Event::Mouse(mouse) if mouse.kind == MouseEventKind::Moved
                ) {
                    input_changed = true;
                }
                match pending_event {
                    Event::Key(key)
                        if key.kind == KeyEventKind::Press || key.kind == KeyEventKind::Repeat =>
                    {
                        if key.code == KeyCode::F(2) {
                            app.mouse_capture = !app.mouse_capture;
                            if app.mouse_capture {
                                let _ = execute!(terminal.backend_mut(), event::EnableMouseCapture);
                            } else {
                                let _ =
                                    execute!(terminal.backend_mut(), event::DisableMouseCapture);
                            }
                        } else if key.code == KeyCode::F(3)
                            || (matches!(key.code, KeyCode::Char('c') | KeyCode::Char('C'))
                                && (key.modifiers.contains(KeyModifiers::SUPER)
                                    || (key.modifiers.contains(KeyModifiers::CONTROL)
                                        && key.modifiers.contains(KeyModifiers::SHIFT))))
                        {
                            if let Some(text) = app.selected_copy_text() {
                                copy_to_clipboard(&text);
                            }
                        } else {
                            if std::env::var("UNAGENT_DEBUG_KEYS").is_ok() {
                                use std::io::Write as _;
                                if let Ok(mut file) = std::fs::OpenOptions::new()
                                    .create(true)
                                    .append(true)
                                    .open(debug_keys_log_path())
                                {
                                    let _ = writeln!(file, "{key:?}");
                                }
                            }
                            handle_key(app, key);
                            if std::env::var("UNAGENT_DEBUG_KEYS").is_ok() {
                                use std::io::Write as _;
                                if let Ok(mut file) = std::fs::OpenOptions::new()
                                    .create(true)
                                    .append(true)
                                    .open(debug_keys_log_path())
                                {
                                    let _ = writeln!(
                                        file,
                                        "  -> input={:?} cursor={} anchor={:?}",
                                        app.input, app.cursor, app.selection_anchor
                                    );
                                }
                            }
                        }
                    }
                    Event::Paste(text) => {
                        if std::env::var("UNAGENT_DEBUG_KEYS").is_ok() {
                            use std::io::Write as _;
                            if let Ok(mut file) = std::fs::OpenOptions::new()
                                .create(true)
                                .append(true)
                                .open(debug_keys_log_path())
                            {
                                let _ = writeln!(file, "Paste({text:?})");
                            }
                        }
                        app.insert_paste(&text);
                    }
                    Event::Mouse(mouse) => match mouse.kind {
                        MouseEventKind::Down(MouseButton::Left) => {
                            let in_composer = mouse.row >= app.composer_y.saturating_sub(1);
                            mouse_press = Some((mouse.column, mouse.row, in_composer, false));
                            if in_composer {
                                app.composer_mouse_down(mouse.column, mouse.row);
                            } else {
                                app.begin_transcript_selection(mouse.column, mouse.row);
                            }
                        }
                        MouseEventKind::Drag(MouseButton::Left) => {
                            if let Some(press) = mouse_press.as_mut() {
                                press.3 |= press.0 != mouse.column || press.1 != mouse.row;
                                if press.2 {
                                    app.extend_composer_selection(mouse.column, mouse.row);
                                } else {
                                    app.extend_transcript_selection(mouse.column, mouse.row);
                                }
                            }
                        }
                        MouseEventKind::Up(MouseButton::Left) => {
                            let task_close_hit = app.task_view_open
                                && app.task_view_close_rect.is_some_and(|rect| {
                                    mouse.column >= rect.x
                                        && mouse.column < rect.x + rect.width
                                        && mouse.row >= rect.y
                                        && mouse.row < rect.y + rect.height
                                });
                            if task_close_hit {
                                mouse_press.take();
                                app.close_task_view();
                            } else if let Some((_x, row, in_composer, dragged)) = mouse_press.take()
                            {
                                if !in_composer && !dragged {
                                    if let Some(url) = app.link_at(mouse.column, mouse.row) {
                                        open_url(url);
                                        app.transcript_selection_anchor = None;
                                        app.transcript_selection_head = None;
                                    } else if let Some(text) =
                                        app.copy_text_at(mouse.column, mouse.row)
                                    {
                                        copy_to_clipboard(&text);
                                    } else {
                                        app.toggle_block_at_row(row);
                                    }
                                } else if !in_composer && dragged {
                                    // The release position may arrive without a final
                                    // Drag event; include it so the last row/column
                                    // the user dragged to is part of the selection.
                                    app.extend_transcript_selection(mouse.column, mouse.row);
                                    if let Some(text) = app.selected_transcript_text() {
                                        copy_to_clipboard(&text);
                                    }
                                }
                            }
                        }
                        MouseEventKind::ScrollUp if app.agent_history.is_some() => {
                            app.scroll_agent_history(3)
                        }
                        MouseEventKind::ScrollDown if app.agent_history.is_some() => {
                            app.scroll_agent_history(-3)
                        }
                        MouseEventKind::ScrollUp => {
                            app.backlog = app.backlog.saturating_add(3).min(5_000)
                        }
                        MouseEventKind::ScrollDown => app.backlog = app.backlog.saturating_sub(3),
                        _ => {}
                    },
                    _ => {}
                }
                if event::poll(Duration::ZERO)? {
                    pending_event = event::read()?;
                } else {
                    break;
                }
            }
            if input_changed {
                dirty = true;
            }
        }
        let now = Instant::now();
        if now >= next_tick {
            app.tick = app.tick.wrapping_add(1);
            let poll_started = app.poll_due_live_menu(now);
            let animation_active = app.running
                || app.task_view_open
                || !app.stream_text.is_empty()
                || !app.stream_reasoning.is_empty()
                || !app.running_tools.is_empty()
                || app.copy_feedback.is_some()
                || app.compact.as_ref().is_some_and(|state| state.active())
                || app.menu_animation_active()
                || app
                    .plan_steps
                    .iter()
                    .any(|step| step.status == crate::model::PlanStatus::InProgress);
            // Avoid periodic full redraws while idle; continuous redraws can
            // interfere with terminal IME composition and waste input latency.
            // A custom avatar redraws only on its frame boundaries while visible.
            if animation_active || app.avatar_frame_changed() || poll_started {
                dirty = true;
            }
            // Schedule from the current time so a burst of input events cannot
            // fast-forward blink/shimmer phases by iterating this loop quickly.
            next_tick = now + tick_interval;
        }
    }
    Ok(())
}

/// Send/delete the Kitty HD avatar overlay to match the latest UI placement.
/// Emits only when the placement key changes; restores the hardware cursor to
/// the composer cell afterwards so IME anchoring is unaffected.
fn sync_kitty_avatar(app: &mut App) {
    let Some(asset) = app.avatar_kitty.clone() else {
        return;
    };
    if !kitty_img::supported() {
        return;
    }
    let rect = app.kitty_rect;
    let mut out = io::stdout();

    if let Some(key) = rect {
        if app.kitty_sent != Some(key) {
            let (x, y, cols, rows) = key;
            let frames: Vec<kitty_img::KittyFrame<'_>> = asset
                .frames
                .iter()
                .map(|f| kitty_img::KittyFrame {
                    png: &f.png,
                    gap_ms: f.gap_ms,
                })
                .collect();
            if kitty_img::write_animation(
                &mut out,
                &frames,
                kitty_img::AVATAR_IMAGE_ID,
                x,
                y,
                cols,
                rows,
            )
            .is_ok()
            {
                app.kitty_sent = Some(key);
            }
            if let Some((cx, cy)) = app.cursor_pos {
                let _ = kitty_img::move_cursor(&mut out, cx, cy);
            }
        }
    } else if app.kitty_sent.is_some() {
        let _ = kitty_img::delete_image(&mut out, kitty_img::AVATAR_IMAGE_ID);
        app.kitty_sent = None;
    }
}

fn copy_to_clipboard(text: &str) {
    #[cfg(target_os = "macos")]
    if let Ok(mut child) = Command::new("pbcopy").stdin(Stdio::piped()).spawn() {
        if let Some(mut stdin) = child.stdin.take() {
            let _ = stdin.write_all(text.as_bytes());
        }
        let _ = child.wait();
    }

    #[cfg(target_os = "windows")]
    copy_to_windows_clipboard(text);

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        // Terminal-native selection remains available through F2; platform clipboard integration
        // can use wl-copy/xclip/OSC52 when the Rust client is packaged for those systems.
        let _ = text;
    }
}

/// Sets the Win32 clipboard to `CF_UNICODETEXT`. The caller already has the
/// text; failure is non-fatal because terminal selection still works.
#[cfg(target_os = "windows")]
fn copy_to_windows_clipboard(text: &str) {
    use windows_sys::Win32::Foundation::{GlobalFree, HGLOBAL};
    use windows_sys::Win32::System::DataExchange::{
        CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData,
    };
    use windows_sys::Win32::System::Memory::{
        GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE,
    };

    const CF_UNICODETEXT: u32 = 13;
    // UTF-16 code units plus a NUL terminator.
    let wide: Vec<u16> = text.encode_utf16().chain(std::iter::once(0)).collect();
    let bytes = wide.len() * std::mem::size_of::<u16>();

    // SAFETY: GlobalAlloc with GMEM_MOVEABLE and the exact byte size; a zero
    // return means allocation failure.
    let handle: HGLOBAL = unsafe { GlobalAlloc(GMEM_MOVEABLE, bytes) };
    if handle.is_null() {
        return;
    }
    // SAFETY: the handle is valid and the lock yields a writable pointer.
    let pointer = unsafe { GlobalLock(handle) };
    if pointer.is_null() {
        unsafe {
            let _ = GlobalFree(handle);
        }
        return;
    }
    // SAFETY: `pointer` is valid for `bytes` and `wide` contains exactly that
    // many bytes.
    unsafe {
        std::ptr::copy_nonoverlapping(wide.as_ptr() as *const u8, pointer as *mut u8, bytes);
        let _ = GlobalUnlock(handle);
    }

    // SAFETY: OpenClipboard(NULL) associates with the current task; the call
    // is retried briefly because another process can hold the clipboard.
    let mut opened = false;
    for _ in 0..10 {
        if unsafe { OpenClipboard(std::ptr::null_mut()) } != 0 {
            opened = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    if !opened {
        // We still own the global memory because SetClipboardData was not called.
        unsafe {
            let _ = GlobalFree(handle);
        }
        return;
    }

    // SAFETY: EmptyClipboard/SetClipboardData operate on the open clipboard.
    // On success ownership of `handle` transfers to the system; do not free it.
    unsafe {
        let _ = EmptyClipboard();
        let result = SetClipboardData(CF_UNICODETEXT, handle);
        let _ = CloseClipboard();
        if result.is_null() {
            let _ = GlobalFree(handle);
        }
    }
}

/// Log file for `UNAGENT_DEBUG_KEYS`, in the platform temp directory so the
/// path works on Windows as well as Unix.
fn debug_keys_log_path() -> std::path::PathBuf {
    std::env::temp_dir().join("unagent-rust-keys.log")
}

/// Opens a Markdown link in the system browser/handler. Model-provided URLs are
/// untrusted, so only web/mail schemes are allowed (no `file:`, `javascript:`, ...).
fn open_url(url: &str) {
    if !App::is_openable_url(url) {
        return;
    }
    let url = url.trim();
    let result = if cfg!(target_os = "macos") {
        std::process::Command::new("open").arg(url).spawn()
    } else if cfg!(target_os = "windows") {
        // `cmd /C start "" <url>` needs the empty title to avoid treating the URL as a title.
        std::process::Command::new("cmd")
            .args(["/C", "start", "", url])
            .spawn()
    } else {
        std::process::Command::new("xdg-open").arg(url).spawn()
    };
    if let Err(error) = result {
        eprintln!("unagent-tui: could not open link {url:?}: {error}");
    }
}

fn is_exit_alias(input: &str) -> bool {
    matches!(
        input.trim().to_ascii_lowercase().as_str(),
        "exit" | "quit" | ":q" | ":q!" | ":quit" | ":quit!" | ":exit" | ":exit!"
    )
}

fn handle_user_input_key(app: &mut App, key: KeyEvent) {
    let composing = app.user_input.as_ref().is_some_and(|input| input.composing);

    if composing {
        match key.code {
            KeyCode::Esc => app.user_input_escape(),
            KeyCode::Enter
                if key
                    .modifiers
                    .intersects(KeyModifiers::SHIFT | KeyModifiers::ALT) =>
            {
                if let Some(input) = app.user_input.as_mut() {
                    input.insert_char('\n');
                }
            }
            KeyCode::Enter => app.confirm_user_input(),
            KeyCode::Backspace => {
                if let Some(input) = app.user_input.as_mut() {
                    input.backspace();
                }
            }
            KeyCode::Delete => {
                if let Some(input) = app.user_input.as_mut() {
                    input.delete_forward();
                }
            }
            KeyCode::Left => {
                if let Some(input) = app.user_input.as_mut() {
                    input.move_cursor(-1);
                }
            }
            KeyCode::Right => {
                if let Some(input) = app.user_input.as_mut() {
                    input.move_cursor(1);
                }
            }
            KeyCode::Home => {
                if let Some(input) = app.user_input.as_mut() {
                    input.draft_cursor = 0;
                }
            }
            KeyCode::End => {
                if let Some(input) = app.user_input.as_mut() {
                    input.draft_cursor = input.draft.chars().count();
                }
            }
            KeyCode::Char(c)
                if !key
                    .modifiers
                    .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT) =>
            {
                if let Some(input) = app.user_input.as_mut() {
                    input.insert_char(c);
                }
            }
            _ => {}
        }
        return;
    }

    match key.code {
        KeyCode::Up | KeyCode::Char('k') => {
            if let Some(input) = app.user_input.as_mut() {
                input.move_selection(-1);
            }
        }
        KeyCode::Down | KeyCode::Char('j') | KeyCode::Tab => {
            if let Some(input) = app.user_input.as_mut() {
                input.move_selection(1);
            }
        }
        KeyCode::Enter => app.confirm_user_input(),
        KeyCode::Esc => app.cancel_user_input(),
        KeyCode::Char(c) if c.is_ascii_digit() && c != '0' => {
            let digit = c.to_digit(10).unwrap_or(0) as usize;
            let selected = app
                .user_input
                .as_mut()
                .is_some_and(|input| input.choose_digit(digit));
            if selected {
                app.confirm_user_input();
            }
        }
        KeyCode::Char(c)
            if !key
                .modifiers
                .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT) =>
        {
            if let Some(input) = app.user_input.as_mut() {
                input.begin_compose();
                input.insert_char(c);
            }
        }
        _ => {}
    }
}

fn handle_key(app: &mut App, key: KeyEvent) {
    if key.code == KeyCode::Char('c') && key.modifiers.contains(KeyModifiers::CONTROL) {
        // Standard composer behavior: copy an active selection before treating Ctrl-C as interrupt.
        if let Some(text) = app.selected_copy_text() {
            copy_to_clipboard(&text);
            return;
        }
        if app.ctrl_c() {
            app.should_exit = true;
        }
        return;
    }
    if key.code == KeyCode::Char('d')
        && key.modifiers.contains(KeyModifiers::CONTROL)
        && app.input.is_empty()
    {
        app.should_exit = true;
        return;
    }

    if app.allow_all_confirm.is_some() {
        match key.code {
            KeyCode::Up | KeyCode::Char('k') => app.move_allow_all_confirm_selection(-1),
            KeyCode::Down | KeyCode::Char('j') | KeyCode::Tab => {
                app.move_allow_all_confirm_selection(1)
            }
            KeyCode::Enter | KeyCode::Char('y') | KeyCode::Char('Y') => app.confirm_allow_all(),
            KeyCode::Char('s') | KeyCode::Char('S') => {
                app.allow_all_confirm_selection = 0;
                app.confirm_allow_all();
            }
            KeyCode::Char('f') | KeyCode::Char('F') => {
                app.allow_all_confirm_selection = 1;
                app.confirm_allow_all();
            }
            KeyCode::Char('n') | KeyCode::Char('N') | KeyCode::Esc => {
                app.cancel_allow_all_confirm()
            }
            _ => {}
        }
        return;
    }

    if app.current_approval().is_some() {
        match key.code {
            KeyCode::Up | KeyCode::Char('k') => app.move_approval_selection(-1),
            KeyCode::Down | KeyCode::Char('j') | KeyCode::Tab => app.move_approval_selection(1),
            KeyCode::Enter => app.confirm_approval_selection(),
            KeyCode::Char('y') => app.respond_approval("allow", "once"),
            KeyCode::Char('a') => app.respond_approval("allow", "session"),
            KeyCode::Char('n') | KeyCode::Esc => app.respond_approval("deny", "once"),
            KeyCode::Char(c)
                if c.is_ascii_digit()
                    && c != '0'
                    && app.choose_approval_digit(c.to_digit(10).unwrap_or(0) as usize) =>
            {
                app.confirm_approval_selection();
            }
            _ => {}
        }
        return;
    }

    if app.user_input.is_some() {
        handle_user_input_key(app, key);
        return;
    }

    if app.task_view_open {
        match key.code {
            KeyCode::Esc | KeyCode::Char('q') | KeyCode::Char('Q') => app.close_task_view(),
            KeyCode::Up | KeyCode::Char('k') => app.move_task_view_selection(-1),
            KeyCode::Down | KeyCode::Char('j') => app.move_task_view_selection(1),
            KeyCode::Enter => app.open_selected_task_view_entry(),
            KeyCode::Char('x') | KeyCode::Char('X') => app.kill_selected_task_view_entry(),
            _ => {}
        }
        return;
    }

    if app.agent_detail_focus {
        let agent_id = app.selected_panel_agent_id();
        match key.code {
            KeyCode::Up | KeyCode::Char('k') => app.move_detail_task(-1, &agent_id),
            KeyCode::Down | KeyCode::Char('j') => app.move_detail_task(1, &agent_id),
            KeyCode::Enter => app.open_selected_detail_task(&agent_id),
            KeyCode::Char('x') | KeyCode::Char('X') => app.kill_selected_detail_task(&agent_id),
            KeyCode::Esc | KeyCode::Char('h') => app.leave_agent_tasks(),
            _ => {}
        }
        return;
    }

    if app.agent_picker_open {
        let mut picker_key_handled = true;
        let selected_agent_id = app.selected_panel_agent_id();
        match key.code {
            KeyCode::Esc => app.close_agent_picker(),
            KeyCode::Up | KeyCode::Char('k') => app.move_agent_selection(-1),
            KeyCode::Down | KeyCode::Char('j') => app.move_agent_selection(1),
            KeyCode::Left => app.switch_agent_tab(-1),
            KeyCode::Right => app.switch_agent_tab(1),
            KeyCode::Char('o') | KeyCode::Char('l') => app.open_task_view(Some(selected_agent_id)),
            KeyCode::Enter => app.open_selected_agent(),
            _ => {
                // Match the TypeScript TUI: typing or editing while the picker
                // is open dismisses it and still reaches the composer.
                app.close_agent_picker();
                picker_key_handled = false;
            }
        }
        if picker_key_handled {
            return;
        }
    }

    if app.command_menu.is_some() {
        if app.menu_form.is_some() {
            match key.code {
                KeyCode::Esc => app.cancel_menu_form(),
                KeyCode::Tab | KeyCode::Down => {
                    if let Some(form) = app.menu_form.as_mut() {
                        form.active = 1;
                        form.error = None;
                    }
                }
                KeyCode::BackTab | KeyCode::Up => {
                    if let Some(form) = app.menu_form.as_mut() {
                        form.active = 0;
                        form.error = None;
                    }
                }
                KeyCode::Backspace => {
                    if let Some(form) = app.menu_form.as_mut() {
                        if form.active == 0 {
                            form.context_window.pop();
                        } else {
                            form.ratio.pop();
                        }
                        form.error = None;
                    }
                }
                KeyCode::Enter => app.submit_menu_form(),
                KeyCode::Char(c) if !c.is_control() => {
                    if let Some(form) = app.menu_form.as_mut() {
                        if form.active == 0 {
                            form.context_window.push(c);
                        } else {
                            form.ratio.push(c);
                        }
                        form.error = None;
                    }
                }
                _ => {}
            }
            return;
        }
        match key.code {
            KeyCode::Esc => app.close_command_menu(),
            KeyCode::Up => app.menu_index = app.menu_index.saturating_sub(1),
            KeyCode::Down => {
                let count = app.menu_item_count();
                if count > 0 {
                    app.menu_index = (app.menu_index + 1).min(count.saturating_sub(1));
                }
            }
            KeyCode::Left | KeyCode::Right => app.run_menu_tab(key.code == KeyCode::Right),
            KeyCode::Enter => app.run_selected_menu_item(),
            KeyCode::Char('r') if app.menu_filter.is_empty() => {
                app.reload_active_menu_provider();
            }
            KeyCode::Backspace => {
                app.menu_filter.pop();
                app.menu_index = 0;
            }
            KeyCode::Char(c) => {
                app.menu_filter.push(c);
                app.menu_index = 0;
            }
            _ => {}
        }
        return;
    }

    let slash_matches = app.slash_command_matches();
    let slash_open = !slash_matches.is_empty();
    match key.code {
        KeyCode::Up if slash_open => {
            let count = slash_matches.len();
            app.command_index = (app.command_index + count - 1) % count;
            return;
        }
        KeyCode::Down if slash_open => {
            let count = slash_matches.len();
            app.command_index = (app.command_index + 1) % count;
            return;
        }
        KeyCode::Tab if slash_open => {
            let name = app
                .selected_slash_command()
                .and_then(|command| command.get("name").and_then(|v| v.as_str()))
                .map(str::to_string);
            if let Some(name) = name {
                app.input = format!("/{name} ");
                app.cursor = app.input.chars().count();
                app.command_index = 0;
                app.confirm_slash_command(&name);
            }
            return;
        }
        KeyCode::Enter if slash_open && !key.modifiers.contains(KeyModifiers::SHIFT) => {
            let typed = app.input.trim().to_string();
            let has_args = typed
                .strip_prefix('/')
                .is_some_and(|rest| rest.contains(char::is_whitespace));
            if has_args {
                app.run_command_line(&typed);
                app.input.clear();
                app.cursor = 0;
                app.clear_confirmed_command();
            } else {
                let selected = app.selected_slash_command();
                let name = selected
                    .as_ref()
                    .and_then(|command| command.get("name").and_then(|v| v.as_str()))
                    .unwrap_or("")
                    .to_string();
                let selection = selected
                    .as_ref()
                    .and_then(|command| command.get("selection").and_then(|v| v.as_str()))
                    .unwrap_or("run")
                    .to_string();
                if selection == "insert" {
                    app.input = format!("/{name} ");
                    app.cursor = app.input.chars().count();
                    app.confirm_slash_command(&name);
                } else {
                    app.run_command_line(&format!("/{name}"));
                    app.input.clear();
                    app.cursor = 0;
                    app.clear_confirmed_command();
                }
                app.command_index = 0;
            }
            return;
        }
        KeyCode::Esc if slash_open => {
            app.command_index = 0;
            return;
        }
        _ => {}
    }

    if matches!(key.code, KeyCode::Left | KeyCode::Right)
        && app.input.is_empty()
        && app.cursor == 0
        && key.modifiers.is_empty()
        && app.has_agent_panel()
    {
        app.switch_agent_tab(if key.code == KeyCode::Left { -1 } else { 1 });
        return;
    }

    if key.code == KeyCode::Char('o')
        && app.input.is_empty()
        && app.cursor == 0
        && key.modifiers.is_empty()
        && app.has_running_tasks()
        && !app.agent_detail_focus
    {
        if app.has_agent_panel() {
            app.agent_picker_open = true;
            let agent_id = app.selected_panel_agent_id();
            app.open_task_view(Some(agent_id));
        } else {
            app.open_task_view(None);
        }
        return;
    }

    if key.code == KeyCode::Down
        && app.input.is_empty()
        && app.cursor == 0
        && key.modifiers.is_empty()
        && app.has_agent_panel()
    {
        app.open_agent_picker();
        return;
    }

    let movement_key = matches!(
        key.code,
        KeyCode::Left | KeyCode::Right | KeyCode::Up | KeyCode::Down | KeyCode::Home | KeyCode::End
    );
    if movement_key {
        if key.modifiers.contains(KeyModifiers::SHIFT) {
            app.begin_keyboard_selection();
        } else {
            app.clear_selection();
        }
    }

    match key.code {
        KeyCode::Enter if key.modifiers.contains(KeyModifiers::SHIFT) => app.insert_char('\n'),
        KeyCode::Enter if app.input.trim_start().starts_with('/') => {
            let command = app.input.clone();
            app.run_command_line(&command);
            app.input.clear();
            app.cursor = 0;
            app.command_index = 0;
            app.clear_confirmed_command();
        }
        KeyCode::Enter if is_exit_alias(&app.input) => app.should_exit = true,
        KeyCode::Enter => app.submit_input(),
        // Tab explicitly queues for the next turn (Codex convention); the
        // guarded slash-completion arm above wins while the slash palette is open.
        KeyCode::Tab => app.submit_queued(),
        KeyCode::Esc if app.agent_history.is_some() && app.input.is_empty() => {
            app.close_agent_view()
        }
        KeyCode::Esc if app.running => app.interrupt(),
        KeyCode::Backspace => app.backspace(),
        // Some macOS IME/Ghostty paths emit raw BS (0x08), which crossterm maps to Ctrl+H.
        KeyCode::Char('h') if key.modifiers.contains(KeyModifiers::CONTROL) => app.backspace(),
        KeyCode::Delete => app.delete(),
        // Readline-compatible line-start shortcut.
        KeyCode::Char('a') if key.modifiers.contains(KeyModifiers::CONTROL) => app.move_home(),
        KeyCode::Char('e') if key.modifiers.contains(KeyModifiers::CONTROL) => app.move_end(),
        KeyCode::Left if key.modifiers.contains(KeyModifiers::ALT) => app.move_word_left(),
        KeyCode::Right if key.modifiers.contains(KeyModifiers::ALT) => app.move_word_right(),
        KeyCode::Char('b') if key.modifiers.contains(KeyModifiers::ALT) => app.move_word_left(),
        KeyCode::Char('f') if key.modifiers.contains(KeyModifiers::ALT) => app.move_word_right(),
        KeyCode::Left => app.move_left(),
        KeyCode::Right => app.move_right(),
        KeyCode::Home => app.move_home(),
        KeyCode::End => app.move_end(),
        KeyCode::PageUp if app.agent_history.is_some() => app.scroll_agent_history(10),
        KeyCode::PageDown if app.agent_history.is_some() => app.scroll_agent_history(-10),
        KeyCode::PageUp => app.backlog = app.backlog.saturating_add(10).min(5_000),
        KeyCode::PageDown => app.backlog = app.backlog.saturating_sub(10),
        KeyCode::Up => app.move_visual_line(-1),
        KeyCode::Down => app.move_visual_line(1),
        KeyCode::Char(c) if !key.modifiers.contains(KeyModifiers::CONTROL) => app.insert_char(c),
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::{handle_key, is_exit_alias, parse_args_from};
    use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
    use serde_json::json;

    #[test]
    fn parses_equals_style_value_options() {
        let cli = parse_args_from([
            "--server-mode=shared".to_string(),
            "--socket=/tmp/daemon.sock".to_string(),
            "--session=session-1".to_string(),
        ]);
        assert_eq!(cli.server_mode.as_deref(), Some("shared"));
        assert_eq!(cli.socket.as_deref(), Some("/tmp/daemon.sock"));
        assert_eq!(cli.session.as_deref(), Some("session-1"));
    }

    fn test_app_with_tasks() -> crate::model::App {
        let (writer, _reader) = crate::transport::test_pair().expect("socket pair");
        let mut app = crate::model::App::new("/tmp".to_string(), writer, json!({}));
        app.background_tasks = vec![crate::model::BackgroundTask {
            id: "bg-1".to_string(),
            name: "scout".to_string(),
            parent_session_id: "root".to_string(),
            child_session_id: "child-1".to_string(),
            status: crate::model::BackgroundTaskStatus::Running,
            started_at: 1_000,
            finished_at: None,
            has_result: false,
        }];
        app
    }

    fn key(code: KeyCode) -> KeyEvent {
        KeyEvent::new(code, KeyModifiers::NONE)
    }

    #[test]
    fn o_opens_independent_task_view_anchored_to_selected_agent() {
        let mut app = test_app_with_tasks();
        app.session_id = "root".to_string();
        app.agent_picker_open = true;
        app.agent_picker_index = 0;

        handle_key(&mut app, key(KeyCode::Char('o')));
        assert!(app.task_view_open);
        assert_eq!(app.task_view_anchor.as_deref(), Some("root"));
        assert_eq!(app.task_view_selection, 0);

        handle_key(&mut app, key(KeyCode::Esc));
        assert!(!app.task_view_open);
    }

    #[test]
    fn o_from_selected_subagent_anchors_that_agent_task_group() {
        let mut app = test_app_with_tasks();
        app.session_id = "root".to_string();
        app.agents.push(serde_json::json!({
            "subagent": {
                "sessionId": "child-1",
                "name": "scout",
                "depth": 1,
                "kind": "subagent"
            }
        }));
        app.agent_picker_open = true;
        app.agent_picker_index = 1;

        handle_key(&mut app, key(KeyCode::Char('o')));
        assert!(app.task_view_open);
        assert_eq!(app.task_view_anchor.as_deref(), Some("child-1"));
        assert_eq!(app.task_view_selection, 0);
    }

    #[test]
    fn plain_o_opens_task_view_without_opening_agent_panel() {
        let mut app = test_app_with_tasks();
        app.session_id = "root".to_string();
        assert!(!app.agent_picker_open);

        handle_key(&mut app, key(KeyCode::Char('o')));
        assert!(app.task_view_open);
        assert!(!app.agent_picker_open);
    }

    #[test]
    fn task_view_moves_selection_and_closes_with_q() {
        let mut app = test_app_with_tasks();
        app.session_id = "root".to_string();
        app.open_task_view(None);
        app.background_tasks.push(crate::model::BackgroundTask {
            id: "bg-2".to_string(),
            name: "writer".to_string(),
            parent_session_id: "root".to_string(),
            child_session_id: "child-2".to_string(),
            status: crate::model::BackgroundTaskStatus::Running,
            started_at: 2_000,
            finished_at: None,
            has_result: true,
        });

        app.move_task_view_selection(1);
        assert_eq!(app.task_view_selection, 1);
        handle_key(&mut app, key(KeyCode::Char('q')));
        assert!(!app.task_view_open);
    }

    #[test]
    fn recognizes_common_shell_and_vim_exit_aliases() {
        for input in ["exit", " Quit ", ":q", ":q!", ":quit", ":exit!"] {
            assert!(is_exit_alias(input), "{input} should exit");
        }
    }

    #[test]
    fn does_not_treat_plain_q_or_multiline_text_as_exit() {
        assert!(!is_exit_alias("q"));
        assert!(!is_exit_alias("exit now"));
        assert!(!is_exit_alias(
            "exit
please"
        ));
    }
}
