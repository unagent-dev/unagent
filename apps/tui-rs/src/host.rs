use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ServerMode {
    Auto,
    Stdio,
    Shared,
}

impl ServerMode {
    pub fn parse(value: Option<&str>, no_daemon: bool) -> Self {
        if no_daemon {
            return Self::Stdio;
        }
        match value {
            Some("stdio") => Self::Stdio,
            Some("shared") => Self::Shared,
            _ => Self::Auto,
        }
    }
    pub fn arg(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::Stdio => "stdio",
            Self::Shared => "shared",
        }
    }
}

pub fn proxy_entry_candidates(exe: &Path, cwd: &Path) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(entry) = std::env::var("UNAGENT_PROXY_ENTRY") {
        if !entry.trim().is_empty() {
            candidates.push(PathBuf::from(entry));
        }
    }
    #[cfg(debug_assertions)]
    candidates.push(
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../packages/cli/dist/app-proxy.mjs"),
    );
    let exe_dir = exe
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."));
    candidates.push(exe_dir.join("../../dist/app-proxy.mjs"));
    candidates.push(exe_dir.join("../dist/app-proxy.mjs"));
    candidates.push(cwd.join("packages/cli/dist/app-proxy.mjs"));
    candidates.push(PathBuf::from("packages/cli/dist/app-proxy.mjs"));
    candidates
}

pub fn find_proxy_entry(exe: &Path, cwd: &Path) -> Option<PathBuf> {
    proxy_entry_candidates(exe, cwd)
        .into_iter()
        .find(|p| p.is_file())
}

pub struct ProxyProcess {
    pub child: Child,
}

pub fn spawn_proxy(mode: ServerMode, socket_path: &str) -> Result<ProxyProcess, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let cwd = std::env::current_dir().map_err(|e| e.to_string())?;
    let entry = find_proxy_entry(&exe, &cwd).ok_or_else(|| {
        "app-proxy entry not found; build CLI or set UNAGENT_PROXY_ENTRY".to_string()
    })?;
    let node = std::env::var("UNAGENT_NODE").unwrap_or_else(|_| "node".to_string());
    let mut cmd = Command::new(node);
    cmd.arg(entry)
        .arg("--mode")
        .arg(mode.arg())
        .arg("--socket")
        .arg(socket_path)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    let child = cmd
        .spawn()
        .map_err(|e| format!("failed to start app proxy: {e}"))?;
    Ok(ProxyProcess { child })
}

#[cfg(test)]
mod tests {
    use super::ServerMode;

    #[test]
    fn default_routes_to_auto_shared_daemon() {
        assert_eq!(ServerMode::parse(None, false), ServerMode::Auto);
        assert_eq!(ServerMode::parse(Some("auto"), false), ServerMode::Auto);
    }

    #[test]
    fn no_daemon_forces_ephemeral_stdio() {
        assert_eq!(ServerMode::parse(None, true), ServerMode::Stdio);
        // Explicit stdio is also ephemeral; --no-daemon wins over an unknown value.
        assert_eq!(ServerMode::parse(Some("shared"), true), ServerMode::Stdio);
        assert_eq!(ServerMode::parse(Some("stdio"), false), ServerMode::Stdio);
    }

    #[test]
    fn shared_requires_an_existing_daemon() {
        assert_eq!(ServerMode::parse(Some("shared"), false), ServerMode::Shared);
    }
}
