use arc_runtime::sandbox::execute_sandboxed;
use serde_json::{json, Value};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Discover a local system WebView/app-mode browser executable without scanning the disk.
pub fn discover_webview_host() -> Option<PathBuf> {
    if let Ok(explicit) = env::var("ARC_WEBVIEW_BIN") {
        let p = PathBuf::from(explicit);
        if p.is_file() {
            return Some(p);
        }
    }

    let mut candidates: Vec<PathBuf> = Vec::new();
    if cfg!(windows) {
        for var in ["PROGRAMFILES(X86)", "PROGRAMFILES", "LOCALAPPDATA"] {
            if let Ok(base) = env::var(var) {
                candidates.push(
                    Path::new(&base)
                        .join("Microsoft")
                        .join("Edge")
                        .join("Application")
                        .join("msedge.exe"),
                );
                candidates.push(
                    Path::new(&base)
                        .join("Google")
                        .join("Chrome")
                        .join("Application")
                        .join("chrome.exe"),
                );
            }
        }
    } else if cfg!(target_os = "macos") {
        candidates.push(PathBuf::from(
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        ));
        candidates.push(PathBuf::from(
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        ));
    } else {
        for bin in ["/usr/bin/microsoft-edge", "/usr/bin/chromium", "/usr/bin/google-chrome"] {
            candidates.push(PathBuf::from(bin));
        }
    }

    candidates.into_iter().find(|p| p.is_file())
}

/// Launch a native app-mode desktop shell window pointing to the loopback `arc-ui` server.
pub fn launch_desktop_window(loopback_url: &str, arc_home: &Path) -> Result<u32, String> {
    let host = discover_webview_host()
        .ok_or_else(|| "no local WebView/Edge/Chromium host found for app-mode shell".to_string())?;
    let profile_dir = arc_home.join("ui-shell-profile");
    fs::create_dir_all(&profile_dir)
        .map_err(|e| format!("failed creating desktop shell profile dir: {e}"))?;

    let mut cmd = Command::new(&host);
    cmd.arg(format!("--app={loopback_url}"))
        .arg("--window-size=1440,900")
        .arg("--no-first-run")
        .arg("--no-default-browser-check")
        .arg(format!("--user-data-dir={}", profile_dir.display()))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let child = cmd
        .spawn()
        .map_err(|e| format!("failed spawning desktop shell window ({}): {e}", host.display()))?;
    Ok(child.id())
}

/// Execute an approved command inside the pure-Rust sandboxed terminal runner (`R5b`).
pub fn run_sandboxed_terminal(command_line: &str, workspace: &Path) -> Result<Value, String> {
    let trimmed = command_line.trim();
    if trimmed.is_empty() {
        return Err("terminal command cannot be empty".to_string());
    }
    let argv = if cfg!(windows) {
        vec!["cmd".to_string(), "/C".to_string(), trimmed.to_string()]
    } else {
        vec!["sh".to_string(), "-c".to_string(), trimmed.to_string()]
    };
    let res = execute_sandboxed(&argv, workspace, Duration::from_secs(15))?;
    Ok(json!({
        "ok": res.exit_code == 0 && !res.timed_out,
        "exitCode": res.exit_code,
        "timedOut": res.timed_out,
        "durationMs": res.duration_ms,
        "stdout": res.stdout,
        "stderr": res.stderr,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn executes_sandboxed_terminal_command_with_redaction() {
        let ws = env::current_dir().unwrap();
        let out = run_sandboxed_terminal("echo arc-ui-terminal-ok", &ws).expect("terminal run");
        assert_eq!(out["ok"], true);
        assert!(out["stdout"].as_str().unwrap().contains("arc-ui-terminal-ok"));
    }
}
