#![forbid(unsafe_code)]

use crate::policy::default_arc_home;
use serde_json::{json, Value};
use std::fs;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::Duration;

pub const DONUT_DEFAULT_PORT: u16 = 10108;

fn validate_profile_id(profile_id: &str) -> Result<&str, String> {
    if profile_id.is_empty() || profile_id.len() > 128 || !profile_id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return Err("invalid profile id".to_string());
    }
    Ok(profile_id)
}

/// Discover a real (> 0 bytes) `donut-browser-daemon` or `donutbrowser(.exe)` binary
/// across fixed O(1) paths without ever scanning the disk.
pub fn discover_donut_binary() -> Option<PathBuf> {
    let is_real_binary = |p: &PathBuf| -> bool {
        fs::metadata(p).is_ok_and(|m| m.is_file() && m.len() > 0)
    };

    if let Ok(explicit) = std::env::var("ARC_DONUT_BIN") {
        let p = PathBuf::from(explicit.trim());
        if is_real_binary(&p) {
            return Some(p);
        }
    }

    let names: &[&str] = if cfg!(windows) {
        &[
            "donut-browser-daemon.exe",
            "donutbrowser.exe",
            "donut-browser-daemon",
            "donutbrowser",
        ]
    } else {
        &["donut-browser-daemon", "donutbrowser"]
    };

    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            for name in names {
                let cand = dir.join(name);
                if is_real_binary(&cand) {
                    return Some(cand);
                }
            }
        }
    }

    if let Some(home) = default_arc_home() {
        let bin_dir = home.join("bin");
        for name in names {
            let cand = bin_dir.join(name);
            if is_real_binary(&cand) {
                return Some(cand);
            }
        }
    }

    if let Ok(cwd) = std::env::current_dir() {
        for rel in [
            "build/rust/donut-browser-daemon.exe",
            "build/rust/donutbrowser.exe",
            "build/rust/donut-browser-daemon",
            "build/rust/donutbrowser",
        ] {
            let cand = cwd.join(rel);
            if is_real_binary(&cand) {
                return Some(cand);
            }
        }
    }

    None
}

#[derive(Debug, Clone)]
pub struct DonutClient {
    pub port: u16,
    pub token: Option<String>,
}

impl Default for DonutClient {
    fn default() -> Self {
        Self {
            port: std::env::var("ARC_DONUT_PORT")
                .ok()
                .and_then(|v| v.parse().ok())
                .unwrap_or(DONUT_DEFAULT_PORT),
            token: crate::donut_daemon::load_existing_donut_token(),
        }
    }
}

impl DonutClient {
    pub fn new(port: u16) -> Self {
        Self { port, token: None }
    }

    fn request(&self, method: &str, path: &str, body: Option<&Value>) -> Result<Value, String> {
        if !path.starts_with('/') || path.contains('\r') || path.contains('\n') || path.contains(' ') {
            return Err("invalid Donut API path".to_string());
        }
        let payload = body.map(|b| b.to_string()).unwrap_or_default();
        let mut request = format!(
            "{} {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\nAccept: application/json\r\n",
            method, path, self.port
        );
        if let Some(token) = &self.token {
            if token.len() <= 4096 && !token.contains(['\r', '\n']) {
                request.push_str(&format!("Authorization: Bearer {}\r\n", token));
            }
        }
        if body.is_some() {
            request.push_str("Content-Type: application/json\r\n");
            request.push_str(&format!("Content-Length: {}\r\n", payload.len()));
        }
        request.push_str("\r\n");
        request.push_str(&payload);

        let mut stream = match TcpStream::connect(("127.0.0.1", self.port)) {
            Ok(s) => s,
            Err(first_err) => {
                if self.port == DONUT_DEFAULT_PORT
                    && std::env::var("ARC_DONUT_NO_AUTOSPAWN").as_deref() != Ok("1")
                {
                    if self.try_autospawn_daemon() {
                        if self.token.is_none() {
                            if let Some(fresh_tok) = crate::donut_daemon::load_existing_donut_token() {
                                if fresh_tok.len() <= 4096 && !fresh_tok.contains(['\r', '\n']) {
                                    let auth_line = format!("Authorization: Bearer {fresh_tok}\r\n");
                                    request = request.replacen("\r\n", &format!("\r\n{auth_line}"), 1);
                                }
                            }
                        }
                        TcpStream::connect(("127.0.0.1", self.port)).map_err(|e| {
                            format!("Donut API is not reachable on 127.0.0.1:{}: {e}", self.port)
                        })?
                    } else {
                        return Err(format!(
                            "Donut API is not reachable on 127.0.0.1:{}: {first_err}",
                            self.port
                        ));
                    }
                } else {
                    return Err(format!(
                        "Donut API is not reachable on 127.0.0.1:{}: {first_err}",
                        self.port
                    ));
                }
            }
        };
        let _ = stream.set_read_timeout(Some(Duration::from_secs(30)));
        let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));
        stream
            .write_all(request.as_bytes())
            .map_err(|e| format!("Donut API write failed: {e}"))?;
        let mut raw = Vec::new();
        stream
            .read_to_end(&mut raw)
            .map_err(|e| format!("Donut API read failed: {e}"))?;
        let text = String::from_utf8_lossy(&raw);
        let (head, resp_body) = text.split_once("\r\n\r\n").unwrap_or((&text, ""));
        let status: u16 = head
            .lines()
            .next()
            .and_then(|l| l.split_whitespace().nth(1))
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);
        let parsed = if resp_body.trim().is_empty() {
            Value::Null
        } else {
            serde_json::from_str(resp_body)
                .unwrap_or_else(|_| json!({ "raw": resp_body.chars().take(500).collect::<String>() }))
        };
        if !(200..300).contains(&status) {
            return Err(format!("Donut API returned HTTP {}: {}", status, parsed));
        }
        Ok(parsed)
    }

    pub fn list_profiles(&self) -> Result<Value, String> {
        self.request("GET", "/v1/profiles", None)
    }

    pub fn run_profile(&self, profile_id: &str) -> Result<Value, String> {
        let id = validate_profile_id(profile_id)?;
        self.request(
            "POST",
            &format!("/v1/profiles/{}/run", id),
            Some(&json!({ "headless": false })),
        )
    }

    pub fn open_url(&self, profile_id: &str, url: &str) -> Result<Value, String> {
        let id = validate_profile_id(profile_id)?;
        let url = url.trim();
        if url.len() > 2048 || !(url.starts_with("https://") || url.starts_with("http://")) || url.contains(['\r', '\n']) {
            return Err("url must be an http(s) URL".to_string());
        }
        self.request("POST", &format!("/v1/profiles/{}/open-url", id), Some(&json!({ "url": url })))
    }

    pub fn run_profile_at(&self, profile_id: &str, url: &str, headless: bool) -> Result<Value, String> {
        let id = validate_profile_id(profile_id)?;
        let url = url.trim();
        if url.len() > 2048 || !(url.starts_with("https://") || url.starts_with("http://")) || url.contains(['\r', '\n']) {
            return Err("url must be an http(s) URL".to_string());
        }
        self.request(
            "POST",
            &format!("/v1/profiles/{}/run", id),
            Some(&json!({ "url": url, "headless": headless })),
        )
    }

    pub fn find_profile_id(&self, name: &str) -> Result<Option<String>, String> {
        let listed = self.list_profiles()?;
        let Some(profiles) = listed.get("profiles").and_then(Value::as_array) else {
            return Ok(None);
        };
        for profile in profiles {
            if profile.get("name").and_then(Value::as_str) == Some(name) {
                if let Some(id) = profile.get("id").and_then(Value::as_str) {
                    return Ok(Some(id.to_string()));
                }
            }
        }
        Ok(None)
    }

    pub fn storage_state(&self, profile_id: &str) -> Result<Value, String> {
        let id = validate_profile_id(profile_id)?;
        self.request("GET", &format!("/v1/profiles/{}/storage-state", id), None)
    }

    pub fn observe_profile(&self, profile_id: &str, params: &Value) -> Result<Value, String> {
        let id = validate_profile_id(profile_id)?;
        self.request("POST", &format!("/v1/profiles/{}/observe", id), Some(params))
    }

    pub fn act_profile(&self, profile_id: &str, params: &Value) -> Result<Value, String> {
        let id = validate_profile_id(profile_id)?;
        self.request("POST", &format!("/v1/profiles/{}/act", id), Some(params))
    }

    pub fn stop_profile(&self, profile_id: &str) -> Result<Value, String> {
        let id = validate_profile_id(profile_id)?;
        self.request("POST", &format!("/v1/profiles/{}/stop", id), Some(&json!({})))
    }

    fn try_autospawn_daemon(&self) -> bool {
        let Some(bin) = discover_donut_binary() else {
            return false;
        };
        let mut cmd = Command::new(bin);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }
        cmd.args(["serve", "--port", &self.port.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        if cmd.spawn().is_err() {
            return false;
        }
        for _ in 0..20 {
            std::thread::sleep(Duration::from_millis(50));
            if TcpStream::connect_timeout(
                &std::net::SocketAddr::from(([127, 0, 0, 1], self.port)),
                Duration::from_millis(100),
            )
            .is_ok()
            {
                return true;
            }
        }
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::thread;

    fn fake_donut(response: &'static str) -> (u16, thread::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 4096];
            let n = stream.read(&mut buf).unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]).to_string();
            let body = response;
            let out = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body);
            stream.write_all(out.as_bytes()).unwrap();
            req
        });
        (port, handle)
    }

    #[test]
    fn lists_profiles_from_loopback_donut_api() {
        let (port, handle) = fake_donut(r#"{"profiles":[{"id":"a2api"}]}"#);
        let client = DonutClient::new(port);
        let value = client.list_profiles().unwrap();
        assert_eq!(value["profiles"][0]["id"], "a2api");
        let request = handle.join().unwrap();
        assert!(request.starts_with("GET /v1/profiles HTTP/1.1"));
    }

    #[test]
    fn rejects_invalid_profile_id_before_network() {
        let client = DonutClient::new(1);
        assert!(client.run_profile("../bad").is_err());
        assert!(client.run_profile_at("a2api", "file:///etc/passwd", false).is_err());
    }

    #[test]
    fn exports_storage_state_from_loopback_donut_api() {
        let (port, handle) = fake_donut(r#"{"cookies":[{"domain":".google.com","name":"SID"}],"origins":[]}"#);
        let client = DonutClient::new(port);
        let value = client.storage_state("a2api").unwrap();
        assert_eq!(value["cookies"][0]["name"], "SID");
        let request = handle.join().unwrap();
        assert!(request.starts_with("GET /v1/profiles/a2api/storage-state HTTP/1.1"));
    }

    #[test]
    fn opens_url_in_profile_through_loopback_api() {
        let (port, handle) = fake_donut(r#"{"ok":true}"#);
        let client = DonutClient::new(port);
        let value = client.open_url("a2api", "https://example.com").unwrap();
        assert_eq!(value["ok"], true);
        let request = handle.join().unwrap();
        assert!(request.starts_with("POST /v1/profiles/a2api/open-url HTTP/1.1"));
        assert!(request.contains("https://example.com"));
    }
}
