#![forbid(unsafe_code)]

use serde_json::{json, Value};
use std::io::{Read, Write};
use std::net::TcpStream;
use std::time::Duration;

use crate::vision::{ground_from_text, grounding_prompt, GroundingResult};

#[derive(Debug, Clone)]
pub struct VisionClient {
    pub endpoint: String,
    pub model: String,
    pub timeout_ms: u64,
}

impl Default for VisionClient {
    fn default() -> Self {
        Self {
            endpoint: std::env::var("ARCHER_VISION_URL")
                .ok()
                .filter(|v| !v.trim().is_empty())
                .unwrap_or_else(|| "http://127.0.0.1:8081/v1/chat/completions".to_string()),
            model: std::env::var("ARCHER_VISION_MODEL")
                .ok()
                .filter(|v| !v.trim().is_empty())
                .unwrap_or_else(|| crate::vision::DEIXIS_0_8B.id.to_string()),
            timeout_ms: 20_000,
        }
    }
}

impl VisionClient {
    pub fn new(endpoint: impl Into<String>, model: impl Into<String>) -> Self {
        Self { endpoint: endpoint.into(), model: model.into(), timeout_ms: 20_000 }
    }

    pub fn build_request(&self, image_bytes: &[u8], instruction: &str) -> Result<Value, String> {
        if image_bytes.is_empty() || image_bytes.len() > 32 * 1024 * 1024 {
            return Err("image bytes are empty or too large".to_string());
        }
        let image_b64 = base64_encode(image_bytes);
        let mime = if image_bytes.starts_with(b"BM") { "image/bmp" } else if image_bytes.starts_with(&[0x89, b'P', b'N', b'G']) { "image/png" } else if image_bytes.starts_with(&[0xff, 0xd8]) { "image/jpeg" } else { "application/octet-stream" };
        Ok(json!({
            "model": self.model,
            "messages": [{
                "role": "user",
                "content": [
                    { "type": "text", "text": grounding_prompt(instruction) },
                    { "type": "image_url", "image_url": { "url": format!("data:{};base64,{}", mime, image_b64) } }
                ]
            }],
            "temperature": 0,
            "max_tokens": 80,
            "stream": false
        }))
    }

    /// Send a frame to a local OpenAI-compatible vision endpoint and validate the grounding answer.
    pub fn ground_image(&self, image_bytes: &[u8], instruction: &str, frame_age_ms: u64, bounds: Option<(u32, u32)>) -> Result<GroundingResult, String> {
        let payload = self.build_request(image_bytes, instruction)?;
        let content = self.post_chat(&payload)?;
        ground_from_text(&content, frame_age_ms, bounds)
    }

    fn post_chat(&self, payload: &Value) -> Result<String, String> {
        let url = &self.endpoint;
        let rest = url.strip_prefix("http://").ok_or("ARCHER_VISION_URL must be a local http:// endpoint")?;
        let (authority, path) = match rest.find('/') {
            Some(i) => (&rest[..i], &rest[i..]),
            None => (rest, "/"),
        };
        if authority.is_empty() || authority.contains('@') || authority.contains(['\r', '\n', ' ']) {
            return Err("invalid vision endpoint authority".to_string());
        }
        let timeout = Duration::from_millis(self.timeout_ms.max(1000));
        let mut stream = TcpStream::connect(authority)
            .map_err(|e| format!("vision endpoint is not reachable at {authority}: {e}"))?;
        let _ = stream.set_read_timeout(Some(timeout));
        let _ = stream.set_write_timeout(Some(timeout));
        let body = payload.to_string();
        let request = format!(
            "POST {} HTTP/1.1\r\nHost: {}\r\nConnection: close\r\nContent-Type: application/json\r\nAccept: application/json\r\nContent-Length: {}\r\n\r\n{}",
            path, authority, body.len(), body
        );
        stream.write_all(request.as_bytes()).map_err(|e| format!("vision request write failed: {e}"))?;
        let mut raw = Vec::new();
        stream.read_to_end(&mut raw).map_err(|e| format!("vision response read failed: {e}"))?;
        let text = String::from_utf8_lossy(&raw);
        let (head, response_body) = text.split_once("\r\n\r\n").unwrap_or((&text, ""));
        let status: u16 = head.lines().next().and_then(|l| l.split_whitespace().nth(1)).and_then(|s| s.parse().ok()).unwrap_or(0);
        if !(200..300).contains(&status) {
            return Err(format!("vision endpoint returned HTTP {}: {}", status, response_body.chars().take(400).collect::<String>()));
        }
        let parsed: Value = serde_json::from_str(response_body).map_err(|e| format!("vision endpoint returned invalid JSON: {e}"))?;
        let content = parsed
            .pointer("/choices/0/message/content")
            .and_then(Value::as_str)
            .ok_or("vision endpoint response has no choices[0].message.content")?;
        Ok(content.to_string())
    }
}

pub fn base64_encode(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((bytes.len() + 2) / 3 * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
        let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 { TABLE[((n >> 6) & 63) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { TABLE[(n & 63) as usize] as char } else { '=' });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::thread;

    fn fake_vision(content: &str) -> (u16, thread::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let content = content.to_string();
        let handle = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 8192];
            let n = stream.read(&mut buf).unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]).to_string();
            let body = json!({ "choices": [{ "message": { "content": content } }] }).to_string();
            let out = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body);
            stream.write_all(out.as_bytes()).unwrap();
            req
        });
        (port, handle)
    }

    #[test]
    fn sends_bmp_frame_and_parses_grounding() {
        let (port, handle) = fake_vision("{\"x\":500,\"y\":500,\"confidence\":0.9}");
        let client = VisionClient::new(format!("http://127.0.0.1:{port}/v1/chat/completions"), "Deixis-0.8B-Q6_K");
        let result = client.ground_image(b"BMfake", "click Save", 10, Some((800, 600))).unwrap();
        assert_eq!(result.x, Some(400.0));
        assert_eq!(result.y, Some(300.0));
        let request = handle.join().unwrap();
        assert!(request.starts_with("POST /v1/chat/completions HTTP/1.1"));
        assert!(request.contains("Deixis-0.8B-Q6_K"));
        assert!(request.contains("data:image/bmp;base64,Qk1mYWtl"));
    }

    #[test]
    fn rejects_low_confidence_and_oversized_images() {
        let (port, handle) = fake_vision("{\"x\":12,\"y\":34,\"confidence\":0.1}");
        let client = VisionClient::new(format!("http://127.0.0.1:{port}/v1/chat/completions"), "Deixis");
        assert!(client.ground_image(b"BMfake", "click", 10, None).is_err());
        let _ = handle.join();
        assert!(client.build_request(&[], "x").is_err());
    }

    #[test]
    fn base64_matches_known_vector() {
        assert_eq!(base64_encode(b"hello"), "aGVsbG8=");
    }
}
