//! Bootstraps the headless Node daemon from the native TUI.
//!
//! The TypeScript launcher used to own daemon discovery/start; the Rust client
//! now does the minimum needed to be self-contained: if no endpoint accepts
//! connections it spawns the daemon entry (the same apps/daemon the Node
//! launcher started) detached, appends output to home/daemon.log, and waits
//! for the socket/pipe to accept connections.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

#[cfg(windows)]
use sha2::{Digest, Sha256};

use crate::transport;

/// Per-user data directory, matching the TypeScript unagentHome:
/// UNAGENT_HOME when set, otherwise home/.unAgent. A relative UNAGENT_HOME is
/// resolved against the current directory so the pipe hash matches the
/// TypeScript `resolve(UNAGENT_HOME)` on every platform.
pub fn home_dir() -> PathBuf {
    let raw = if let Ok(home) = std::env::var("UNAGENT_HOME") {
        if !home.trim().is_empty() {
            PathBuf::from(home)
        } else {
            default_home()
        }
    } else {
        default_home()
    };
    if raw.is_absolute() {
        raw
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(raw)
    }
}

fn default_home() -> PathBuf {
    #[cfg(windows)]
    let base = std::env::var("USERPROFILE").ok();
    #[cfg(not(windows))]
    let base = std::env::var("HOME").ok();
    let base = base
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    base.join(".unAgent")
}

/// Stable RPC endpoint for a data directory, mirroring
/// packages/protocol/src/paths.ts socketEndpoint.
pub fn socket_for_data_dir(data_dir: &Path) -> String {
    #[cfg(windows)]
    {
        // The TS side hashes resolve(dataDir) as UTF-8; home_dir is absolute.
        let mut hasher = Sha256::new();
        hasher.update(data_dir.to_string_lossy().as_bytes());
        let digest = hasher.finalize();
        let short: String = digest.iter().take(8).map(|b| format!("{b:02x}")).collect();
        // Build the Win32 pipe prefix without backslash literals in this source.
        let bs = char::from(92);
        format!("{bs}{bs}.{bs}pipe{bs}unagent-daemon-{short}")
    }
    #[cfg(not(windows))]
    {
        data_dir.join("daemon.sock").to_string_lossy().into_owned()
    }
}

/// The default endpoint for this client invocation.
pub fn default_socket() -> String {
    socket_for_data_dir(&home_dir())
}

/// True when something accepts a connection on the endpoint.
pub fn can_connect(socket_path: &str) -> bool {
    transport::connect_endpoint(socket_path).is_ok()
}

/// Candidate locations of the TypeScript daemon entry, in priority order.
pub fn daemon_entry_candidates(exe: &Path, cwd: &Path) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(entry) = std::env::var("UNAGENT_DAEMON_ENTRY") {
        if !entry.trim().is_empty() {
            candidates.push(PathBuf::from(entry));
        }
    }
    // Most reliable under cargo run: CARGO_MANIFEST_DIR is apps/tui-rs, so the
    // sibling daemon entry is ../daemon/src/main.ts. This compile-time absolute
    // path is only embedded in debug builds; release artifacts rely on the
    // executable-relative candidates below (and the packaged launcher sets
    // UNAGENT_DAEMON_ENTRY), so no build-machine path ships in the binary.
    #[cfg(debug_assertions)]
    candidates.push(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../daemon/src/main.ts"));
    let exe_dir = exe
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."));
    // Packaged npm layout: <pkg>/vendor/<platform>-<arch>/unagent-tui(.exe),
    // so the bundled daemon is <pkg>/dist/daemon.mjs (two levels up). This is
    // what lets the native binary run directly without the Node launcher.
    candidates.push(exe_dir.join("../../dist/daemon.mjs"));
    candidates.push(exe_dir.join("../dist/daemon.mjs"));
    // target/{debug,release}/unagent-tui -> <repo>/apps/daemon/src/main.ts
    candidates.push(exe_dir.join("../../../daemon/src/main.ts"));
    candidates.push(exe_dir.join("../../daemon/src/main.ts"));
    candidates.push(exe_dir.join("../daemon/src/main.ts"));
    // Running from a checkout root.
    candidates.push(cwd.join("apps/daemon/src/main.ts"));
    candidates.push(PathBuf::from("apps/daemon/src/main.ts"));
    candidates
}

fn find_entry(exe: &Path, cwd: &Path) -> Option<PathBuf> {
    daemon_entry_candidates(exe, cwd)
        .into_iter()
        .find(|p| p.is_file())
}

/// Release version baked into this TUI binary by CI (`UNAGENT_CLI_VERSION`).
/// `None` for local/cargo builds; those never auto-restart a daemon.
pub const CLIENT_VERSION: Option<&str> = option_env!("UNAGENT_CLI_VERSION");

/// Extract `server.version` from an `initialize` result. Absent on daemons
/// built before version-aware restart (e.g. 0.1.1).
pub fn server_version(init_result: &serde_json::Value) -> Option<String> {
    init_result
        .get("server")
        .and_then(|server| server.get("version"))
        .and_then(serde_json::Value::as_str)
        .map(str::to_owned)
}

/// A concrete release version (semver-like, starting with a digit). Dev and
/// empty markers are not treated as releasable builds.
pub fn is_release_version(version: &str) -> bool {
    !version.is_empty() && version != "dev" && version.as_bytes()[0].is_ascii_digit()
}

/// Whether a release TUI should replace the daemon it just connected to.
///
/// Local/dev clients (`client == None` or non-release) never kill a daemon.
/// A release client restarts when the server has no version field (old
/// daemon) or reports a different/non-release version. The caller performs
/// at most one restart per process start to avoid a restart loop.
#[must_use]
pub fn needs_upgrade_restart(client_version: Option<&str>, server_version: Option<&str>) -> bool {
    let Some(client) = client_version else {
        return false;
    };
    if !is_release_version(client) {
        return false;
    }
    match server_version {
        None => true,
        Some(server) => !is_release_version(server) || server != client,
    }
}

/// Wait until nothing accepts connections on the endpoint (old daemon has
/// released the socket/pipe) or the timeout elapses.
pub fn wait_until_down(socket_path: &str, timeout: Duration) {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if !can_connect(socket_path) {
            return;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// Ensure a daemon is listening on socket_path, starting one if needed.
///
/// `progress` writes start/ready lines to stderr. A TUI that already owns the
/// screen (reconnect, restart) passes false: those lines would land inside the
/// composer and stay there until the next full repaint.
pub fn ensure_daemon(socket_path: &str, progress: bool) -> Result<(), String> {
    if can_connect(socket_path) {
        return Ok(());
    }

    let exe = std::env::current_exe().unwrap_or_else(|_| PathBuf::from("unagent-tui"));
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let entry = find_entry(&exe, &cwd).ok_or_else(|| {
        "could not locate apps/daemon/src/main.ts; start the daemon with pnpm daemon or set UNAGENT_DAEMON_ENTRY".to_string()
    })?;

    let home = home_dir();
    std::fs::create_dir_all(&home).map_err(|e| format!("cannot create {}: {e}", home.display()))?;
    let log_path = home.join("daemon.log");
    let log = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)
        .map_err(|e| format!("cannot open {}: {e}", log_path.display()))?;
    let log_err = log
        .try_clone()
        .map_err(|e| format!("cannot clone log handle: {e}"))?;

    let node = std::env::var("UNAGENT_NODE").unwrap_or_else(|_| "node".to_string());
    let mut cmd = Command::new(node);
    cmd.arg(&entry).arg("--socket").arg(socket_path);
    cmd.stdin(Stdio::null());
    cmd.stdout(Stdio::from(log));
    cmd.stderr(Stdio::from(log_err));
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    let mut child = cmd.spawn().map_err(|e| {
        format!(
            "failed to start daemon via node (is Node installed? the source checkout needs Node >=22.18; the packaged CLI supports Node >=20.3.0): {e}"
        )
    })?;

    let deadline = Instant::now() + Duration::from_secs(60);
    let started = Instant::now();
    let mut last_reported = 0u64;
    if progress {
        eprintln!("unagent: starting local runtime…");
    }
    loop {
        if can_connect(socket_path) {
            if progress {
                eprintln!(
                    "unagent: local runtime ready in {:.1}s",
                    started.elapsed().as_secs_f32()
                );
            }
            // Dropping the Child handle does not stop the detached process.
            return Ok(());
        }
        if let Ok(Some(status)) = child.try_wait() {
            return Err(format!(
                "daemon exited early with {status}; see {}",
                log_path.display()
            ));
        }
        let elapsed = started.elapsed().as_secs();
        if progress && elapsed >= 10 && elapsed.is_multiple_of(5) && elapsed != last_reported {
            last_reported = elapsed;
            eprintln!("unagent: still starting local runtime… {elapsed}s (first launch or plugin loading can take a while)");
        }
        if Instant::now() >= deadline {
            return Err(format!(
                "daemon did not accept connections within 60s; see {}",
                log_path.display()
            ));
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[cfg(not(windows))]
    fn unix_socket_is_inside_data_dir() {
        let p = socket_for_data_dir(Path::new("/Users/me/.unAgent"));
        assert_eq!(p, "/Users/me/.unAgent/daemon.sock");
    }

    #[test]
    fn upgrade_restart_decision() {
        // Dev/local clients never auto-restart.
        assert!(!needs_upgrade_restart(None, Some("0.1.1")));
        assert!(!needs_upgrade_restart(Some("dev"), Some("0.1.1")));
        assert!(!needs_upgrade_restart(Some("dev"), None));

        // Release client vs matching release daemon: keep it.
        assert!(!needs_upgrade_restart(Some("0.1.2"), Some("0.1.2")));

        // Older release daemon, or a pre-version daemon (0.1.1): restart.
        assert!(needs_upgrade_restart(Some("0.1.2"), Some("0.1.1")));
        assert!(needs_upgrade_restart(Some("0.1.2"), None));

        // A dev/source daemon under a release client is stale too.
        assert!(needs_upgrade_restart(Some("0.1.2"), Some("dev")));
    }

    #[test]
    fn server_version_reads_nested_field() {
        let old =
            serde_json::json!({ "server": { "name": "unagent-daemon", "build": "abc", "pid": 1 } });
        assert_eq!(server_version(&old), None);
        let current = serde_json::json!({ "server": { "version": "0.1.2" } });
        assert_eq!(server_version(&current).as_deref(), Some("0.1.2"));
    }

    #[test]
    fn entry_candidates_cover_cargo_layout() {
        let exe = Path::new("/repo/apps/tui-rs/target/debug/unagent-tui");
        let cwd = Path::new("/repo");
        let candidates = daemon_entry_candidates(exe, cwd);
        assert!(candidates
            .iter()
            .any(|p| p.ends_with("apps/daemon/src/main.ts")));
    }
}
