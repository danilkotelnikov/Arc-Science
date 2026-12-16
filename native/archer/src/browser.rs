#![forbid(unsafe_code)]

use serde_json::{json, Value};
use std::io::{Read, Write};
use std::net::TcpStream;
use std::time::Duration;

pub const DONUT_DEFAULT_PORT: u16 = 10108;

fn validate_profile_id(profile_id: &str) -> Result<&str, String> {
    if profile_id.is_empty() || profile_id.len() > 128 || !profile_id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return Err("invalid profile id".to_string());
    }
    Ok(profile_id)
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
            token: std::env::var("ARC_DONUT_TOKEN")
                .or_else(|_| std::env::var("ARC_DONUT_API_TOKEN"))
                .ok()
                .filter(|v| !v.is_empty()),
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

        let mut stream = TcpStream::connect(("127.0.0.1", self.port))
            .map_err(|e| format!("Donut API is not reachable on 127.0.0.1:{}: {e}", self.port))?;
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
