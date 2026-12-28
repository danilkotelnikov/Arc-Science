#![forbid(unsafe_code)]

//! Pure-Rust Chrome DevTools Protocol (CDP) engine for Arc Donut (`0.8.0`).
//!
//! Upgrades Arc Donut from a profile metadata daemon into a Skydive-speed isolated browser
//! engine (`#![forbid(unsafe_code)]`, zero external crates beyond `std`, `serde_json`, `arc_validators`):
//! - Loopback-only RFC 6455 WebSocket client (`127.0.0.1` / `localhost`, rejecting external `ws://` targets).
//! - Warm persistent per-profile Edge/Chromium sessions (`--user-data-dir`, `--remote-debugging-port=0`)
//!   with O(1) binary discovery and `0 ms` cold start on subsequent calls.
//! - One-call semantic DOM/ARIA `observe` (`d1:0`, `d1:1`, ...) with `data-arc-donut-ref` live handles,
//!   64-bit FNV-1a `domHash`, password masking, and R007 / `6+4` PAN redaction.
//! - One-call multi-step JIT `act` (`goto`, `click`, `fill`, `type`, `press`, `select`, `scroll`,
//!   `wait_selector`, `wait_text`, `wait_text_gone`, `extract`, `sync_cookies`) over a single WebSocket.

use crate::desktop::fast_frame_hash;
use crate::donut_daemon::valid_http_url;
use crate::policy::redact_text;
use crate::vision_client::base64_encode;
use arc_validators::security::generate_random_hex_token;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

const MAX_CDP_FRAME_BYTES: usize = 8 * 1024 * 1024;
const MAX_DONUT_SNAPSHOTS: usize = 32;
const MAX_DONUT_ACT_STEPS: usize = 32;
const MAX_DONUT_WAIT_MS: u64 = 15_000;
const WS_GUID: &str = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

static DONUT_CAPTURE_SEQ: AtomicU64 = AtomicU64::new(0);

/// Pure-Rust FIPS 180-4 SHA-1 digest used exclusively for RFC 6455 `Sec-WebSocket-Accept` validation.
pub fn sha1_digest(data: &[u8]) -> [u8; 20] {
    let mut h0: u32 = 0x6745_2301;
    let mut h1: u32 = 0xEFCD_AB89;
    let mut h2: u32 = 0x98BA_DCFE;
    let mut h3: u32 = 0x1032_5476;
    let mut h4: u32 = 0xC3D2_E1F0;

    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut padded = Vec::with_capacity(data.len() + 72);
    padded.extend_from_slice(data);
    padded.push(0x80);
    while (padded.len() % 64) != 56 {
        padded.push(0x00);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in padded.chunks_exact(64) {
        let mut w = [0u32; 80];
        for i in 0..16 {
            let j = i * 4;
            w[i] = u32::from_be_bytes([chunk[j], chunk[j + 1], chunk[j + 2], chunk[j + 3]]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }

        let mut a = h0;
        let mut b = h1;
        let mut c = h2;
        let mut d = h3;
        let mut e = h4;

        for (i, &wi) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | ((!b) & d), 0x5A82_7999),
                20..=39 => (b ^ c ^ d, 0x6ED9_EBA1),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1B_BCDC),
                _ => (b ^ c ^ d, 0xCA62_C1D6),
            };
            let temp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(wi);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }

        h0 = h0.wrapping_add(a);
        h1 = h1.wrapping_add(b);
        h2 = h2.wrapping_add(c);
        h3 = h3.wrapping_add(d);
        h4 = h4.wrapping_add(e);
    }

    let mut out = [0u8; 20];
    out[0..4].copy_from_slice(&h0.to_be_bytes());
    out[4..8].copy_from_slice(&h1.to_be_bytes());
    out[8..12].copy_from_slice(&h2.to_be_bytes());
    out[12..16].copy_from_slice(&h3.to_be_bytes());
    out[16..20].copy_from_slice(&h4.to_be_bytes());
    out
}

pub fn compute_websocket_accept(sec_key: &str) -> String {
    let mut input = Vec::with_capacity(sec_key.len() + WS_GUID.len());
    input.extend_from_slice(sec_key.trim().as_bytes());
    input.extend_from_slice(WS_GUID.as_bytes());
    base64_encode(&sha1_digest(&input))
}

/// Validate and parse a loopback-only `ws://127.0.0.1:<port>/...` or `ws://localhost:<port>/...` URL.
pub fn parse_loopback_ws_url(ws_url: &str) -> Result<(String, u16, String), String> {
    let trimmed = ws_url.trim();
    if trimmed.bytes().any(|b| b <= 0x20 || b == 0x7f) {
        return Err("WebSocket URL contains control characters".to_string());
    }
    let rest = trimmed
        .strip_prefix("ws://")
        .ok_or_else(|| "CDP WebSocket URL must start with ws://".to_string())?;
    let (authority, path) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, "/"),
    };
    if authority.contains('@') {
        return Err("WebSocket authority must not include credentials".to_string());
    }
    let (host, port_str) = authority
        .split_once(':')
        .ok_or_else(|| "CDP WebSocket URL must specify an explicit loopback port".to_string())?;
    let host_low = host.to_ascii_lowercase();
    if host_low != "127.0.0.1" && host_low != "localhost" {
        return Err(format!(
            "refusing non-loopback CDP WebSocket host '{host}'; only 127.0.0.1 or localhost allowed"
        ));
    }
    let port: u16 = port_str
        .parse()
        .map_err(|_| "invalid CDP WebSocket port".to_string())?;
    if port == 0 {
        return Err("CDP WebSocket port cannot be 0".to_string());
    }
    Ok((host_low, port, path.to_string()))
}

pub struct LoopbackWsClient {
    stream: TcpStream,
    prebuffer: Vec<u8>,
    next_id: u64,
    mask_seed: u64,
}

impl LoopbackWsClient {
    pub fn connect(ws_url: &str, timeout: Duration) -> Result<Self, String> {
        let (_host, port, path) = parse_loopback_ws_url(ws_url)?;
        let mut stream = TcpStream::connect_timeout(
            &std::net::SocketAddr::from(([127, 0, 0, 1], port)),
            timeout.min(Duration::from_secs(5)),
        )
        .map_err(|e| format!("failed connecting to CDP WebSocket 127.0.0.1:{port}: {e}"))?;
        let _ = stream.set_nodelay(true);
        let _ = stream.set_read_timeout(Some(timeout));
        let _ = stream.set_write_timeout(Some(timeout));

        let nonce_hex = generate_random_hex_token()
            .map_err(|e| format!("failed generating CSPRNG WebSocket nonce: {e}"))?;
        let sec_key = base64_encode(&nonce_hex.as_bytes()[..16]);
        let expected_accept = compute_websocket_accept(&sec_key);

        let req = format!(
            "GET {path} HTTP/1.1\r\n\
             Host: 127.0.0.1:{port}\r\n\
             Upgrade: websocket\r\n\
             Connection: Upgrade\r\n\
             Sec-WebSocket-Key: {sec_key}\r\n\
             Sec-WebSocket-Version: 13\r\n\r\n"
        );
        stream
            .write_all(req.as_bytes())
            .map_err(|e| format!("CDP WebSocket handshake write failed: {e}"))?;
        stream
            .flush()
            .map_err(|e| format!("CDP WebSocket handshake flush failed: {e}"))?;

        let mut buf = Vec::with_capacity(1024);
        let mut chunk = [0u8; 1024];
        let header_end = loop {
            if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                break pos + 4;
            }
            if buf.len() > 16_384 {
                return Err("CDP WebSocket handshake headers exceeded 16 KiB".to_string());
            }
            let n = stream
                .read(&mut chunk)
                .map_err(|e| format!("CDP WebSocket handshake read failed: {e}"))?;
            if n == 0 {
                return Err("CDP WebSocket closed during handshake".to_string());
            }
            buf.extend_from_slice(&chunk[..n]);
        };

        let head = String::from_utf8_lossy(&buf[..header_end]);
        let status_line = head.lines().next().unwrap_or("");
        if !status_line.contains(" 101 ") {
            return Err(format!("CDP WebSocket upgrade rejected: {status_line}"));
        }
        let mut got_accept = String::new();
        for line in head.lines().skip(1) {
            if let Some((k, v)) = line.split_once(':') {
                if k.trim().eq_ignore_ascii_case("sec-websocket-accept") {
                    got_accept = v.trim().to_string();
                }
            }
        }
        if got_accept != expected_accept {
            return Err("CDP WebSocket Sec-WebSocket-Accept mismatch".to_string());
        }

        let leftover = buf[header_end..].to_vec();
        let seed_bytes = nonce_hex.as_bytes();
        let mask_seed = u64::from_le_bytes([
            seed_bytes[0],
            seed_bytes[1],
            seed_bytes[2],
            seed_bytes[3],
            seed_bytes[4],
            seed_bytes[5],
            seed_bytes[6],
            seed_bytes[7],
        ]) | 1;

        Ok(Self {
            stream,
            prebuffer: leftover,
            next_id: 1,
            mask_seed,
        })
    }

    fn read_exact_buffered(&mut self, out: &mut [u8]) -> Result<(), String> {
        let mut filled = 0usize;
        if !self.prebuffer.is_empty() {
            let take = out.len().min(self.prebuffer.len());
            out[..take].copy_from_slice(&self.prebuffer[..take]);
            self.prebuffer.drain(..take);
            filled += take;
        }
        while filled < out.len() {
            let n = self
                .stream
                .read(&mut out[filled..])
                .map_err(|e| format!("CDP WebSocket read error: {e}"))?;
            if n == 0 {
                return Err("CDP WebSocket connection closed unexpectedly".to_string());
            }
            filled += n;
        }
        Ok(())
    }

    fn next_mask(&mut self) -> [u8; 4] {
        let mut x = self.mask_seed;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.mask_seed = x;
        [x as u8, (x >> 8) as u8, (x >> 16) as u8, (x >> 24) as u8]
    }

    fn write_masked_frame(&mut self, opcode: u8, payload: &[u8]) -> Result<(), String> {
        let mask = self.next_mask();
        let mut frame = Vec::with_capacity(14 + payload.len());
        frame.push(0x80 | (opcode & 0x0F));
        let len = payload.len();
        if len < 126 {
            frame.push(0x80 | (len as u8));
        } else if len <= 65_535 {
            frame.push(0x80 | 126);
            frame.extend_from_slice(&(len as u16).to_be_bytes());
        } else {
            frame.push(0x80 | 127);
            frame.extend_from_slice(&(len as u64).to_be_bytes());
        }
        frame.extend_from_slice(&mask);
        for (i, &b) in payload.iter().enumerate() {
            frame.push(b ^ mask[i & 3]);
        }
        self.stream
            .write_all(&frame)
            .map_err(|e| format!("CDP WebSocket write failed: {e}"))?;
        self.stream
            .flush()
            .map_err(|e| format!("CDP WebSocket flush failed: {e}"))
    }

    pub fn send_text(&mut self, text: &str) -> Result<(), String> {
        self.write_masked_frame(0x01, text.as_bytes())
    }

    pub fn read_text_message(&mut self) -> Result<String, String> {
        let mut message_bytes = Vec::new();
        loop {
            let mut hdr = [0u8; 2];
            self.read_exact_buffered(&mut hdr)?;
            let fin = (hdr[0] & 0x80) != 0;
            let opcode = hdr[0] & 0x0F;
            let masked = (hdr[1] & 0x80) != 0;
            let len_code = (hdr[1] & 0x7F) as usize;
            let payload_len = if len_code < 126 {
                len_code
            } else if len_code == 126 {
                let mut ext = [0u8; 2];
                self.read_exact_buffered(&mut ext)?;
                u16::from_be_bytes(ext) as usize
            } else {
                let mut ext = [0u8; 8];
                self.read_exact_buffered(&mut ext)?;
                let raw = u64::from_be_bytes(ext);
                usize::try_from(raw).map_err(|_| "WebSocket frame exceeds usize".to_string())?
            };

            if payload_len > MAX_CDP_FRAME_BYTES
                || message_bytes.len().saturating_add(payload_len) > MAX_CDP_FRAME_BYTES
            {
                return Err("CDP WebSocket message exceeded 8 MiB safety cap".to_string());
            }

            let mut mask = [0u8; 4];
            if masked {
                self.read_exact_buffered(&mut mask)?;
            }
            let mut payload = vec![0u8; payload_len];
            if payload_len > 0 {
                self.read_exact_buffered(&mut payload)?;
                if masked {
                    for (i, b) in payload.iter_mut().enumerate() {
                        *b ^= mask[i & 3];
                    }
                }
            }

            match opcode {
                0x00 | 0x01 | 0x02 => {
                    message_bytes.extend_from_slice(&payload);
                    if fin {
                        return String::from_utf8(message_bytes)
                            .map_err(|_| "CDP WebSocket payload was not valid UTF-8".to_string());
                    }
                }
                0x08 => {
                    let _ = self.write_masked_frame(0x08, &[]);
                    return Err("CDP WebSocket closed by browser target".to_string());
                }
                0x09 => {
                    self.write_masked_frame(0x0A, &payload)?;
                }
                0x0A => {}
                other => {
                    return Err(format!("unsupported WebSocket opcode: {other}"));
                }
            }
        }
    }

    pub fn call(&mut self, method: &str, params: Value) -> Result<Value, String> {
        let id = self.next_id;
        self.next_id += 1;
        let msg = json!({
            "id": id,
            "method": method,
            "params": params,
        });
        self.send_text(&msg.to_string())?;
        for _ in 0..512 {
            let raw = self.read_text_message()?;
            let parsed: Value = serde_json::from_str(&raw)
                .map_err(|e| format!("invalid JSON from CDP target: {e}"))?;
            if parsed.get("id").and_then(Value::as_u64) == Some(id) {
                if let Some(err) = parsed.get("error") {
                    let msg = err
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("CDP command failed");
                    return Err(format!("CDP {method} error: {msg}"));
                }
                return Ok(parsed.get("result").cloned().unwrap_or_else(|| json!({})));
            }
        }
        Err(format!("CDP {method} exceeded 512 intermediate events without reply"))
    }
}

impl Drop for LoopbackWsClient {
    fn drop(&mut self) {
        let _ = self.write_masked_frame(0x08, &[]);
    }
}

/// Chromium honors only the last `--disable-features` flag, so every disabled
/// feature for a Donut profile must share one comma-separated list.
pub fn donut_disable_features(profile_id: &str) -> String {
    if profile_id == "tor" {
        "Translate,MediaRouter,HttpsUpgrades,HttpsFirstBalancedModeAutoEnable".to_string()
    } else {
        "Translate,MediaRouter".to_string()
    }
}

pub fn donut_launch_stamp(profile_id: &str) -> String {
    let proxy = if profile_id == "tor" {
        let socks = std::env::var("ARC_TOR_SOCKS").unwrap_or_else(|_| "127.0.0.1:9050".to_string());
        format!("socks5://{socks}")
    } else {
        "direct".to_string()
    };
    format!(
        "features={};proxy={proxy}",
        donut_disable_features(profile_id)
    )
}

fn donut_stamp_path(data_dir: &Path) -> PathBuf {
    data_dir.join("arc-donut-launch.stamp")
}

fn donut_stamp_matches(data_dir: &Path, profile_id: &str) -> bool {
    fs::read_to_string(donut_stamp_path(data_dir))
        .ok()
        .is_some_and(|raw| raw.trim() == donut_launch_stamp(profile_id))
}

fn write_donut_stamp(data_dir: &Path, profile_id: &str) {
    let _ = fs::write(donut_stamp_path(data_dir), donut_launch_stamp(profile_id));
}

fn close_donut_browser_on_port(port: u16) {
    if let Ok(version) = http_loopback_json("GET", port, "/json/version") {
        if let Some(ws) = version.get("webSocketDebuggerUrl").and_then(Value::as_str) {
            if parse_loopback_ws_url(ws).is_ok() {
                if let Ok(mut client) = LoopbackWsClient::connect(ws, Duration::from_secs(3)) {
                    let _ = client.call("Browser.close", json!({}));
                }
            }
        }
    }
    let deadline = Instant::now() + Duration::from_secs(4);
    while Instant::now() < deadline {
        if http_loopback_json("GET", port, "/json/version").is_err() {
            break;
        }
        std::thread::sleep(Duration::from_millis(40));
    }
}

/// Discover an installed Edge or Chrome binary in O(1) path checks without scanning the disk.
pub fn discover_chromium_binary() -> Option<PathBuf> {
    let is_file = |p: &Path| fs::metadata(p).is_ok_and(|m| m.is_file() && m.len() > 0);

    if let Ok(explicit) = std::env::var("ARC_DONUT_BROWSER_BIN") {
        let p = PathBuf::from(explicit.trim());
        if is_file(&p) {
            return Some(p);
        }
    }

    #[cfg(windows)]
    {
        let mut candidates = Vec::with_capacity(8);
        if let Ok(pf86) = std::env::var("ProgramFiles(x86)") {
            candidates.push(PathBuf::from(&pf86).join(r"Microsoft\Edge\Application\msedge.exe"));
            candidates.push(PathBuf::from(&pf86).join(r"Google\Chrome\Application\chrome.exe"));
        }
        if let Ok(pf) = std::env::var("ProgramFiles") {
            candidates.push(PathBuf::from(&pf).join(r"Microsoft\Edge\Application\msedge.exe"));
            candidates.push(PathBuf::from(&pf).join(r"Google\Chrome\Application\chrome.exe"));
        }
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            candidates.push(PathBuf::from(&local).join(r"Microsoft\Edge\Application\msedge.exe"));
            candidates.push(PathBuf::from(&local).join(r"Google\Chrome\Application\chrome.exe"));
        }
        for c in candidates {
            if is_file(&c) {
                return Some(c);
            }
        }
    }

    #[cfg(target_os = "macos")]
    {
        for raw in [
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
            "/Applications/Chromium.app/Contents/MacOS/Chromium",
        ] {
            let p = PathBuf::from(raw);
            if is_file(&p) {
                return Some(p);
            }
        }
    }

    #[cfg(target_os = "linux")]
    {
        for raw in [
            "/usr/bin/google-chrome",
            "/usr/bin/google-chrome-stable",
            "/usr/bin/microsoft-edge",
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser",
        ] {
            let p = PathBuf::from(raw);
            if is_file(&p) {
                return Some(p);
            }
        }
    }

    None
}

fn http_loopback_json(method: &str, port: u16, path: &str) -> Result<Value, String> {
    let mut stream = TcpStream::connect_timeout(
        &std::net::SocketAddr::from(([127, 0, 0, 1], port)),
        Duration::from_secs(2),
    )
    .map_err(|e| format!("CDP HTTP 127.0.0.1:{port} unreachable: {e}"))?;
    let _ = stream.set_nodelay(true);
    let _ = stream.set_read_timeout(Some(Duration::from_secs(4)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(4)));
    let req = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Length: 0\r\nConnection: close\r\nAccept: application/json\r\n\r\n"
    );
    stream
        .write_all(req.as_bytes())
        .map_err(|e| format!("CDP HTTP write failed: {e}"))?;
    stream
        .flush()
        .map_err(|e| format!("CDP HTTP flush failed: {e}"))?;

    // Chromium's built-in DevTools HttpServer keeps HTTP/1.1 sockets open even when
    // `Connection: close` is sent, so frame strictly by `Content-Length` instead of `read_to_end`.
    let mut buf = Vec::with_capacity(2048);
    let mut chunk = [0u8; 2048];
    let header_end = loop {
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos + 4;
        }
        if buf.len() > 65_536 {
            return Err("CDP HTTP headers exceeded 64 KiB".to_string());
        }
        let n = stream
            .read(&mut chunk)
            .map_err(|e| format!("CDP HTTP header read failed: {e}"))?;
        if n == 0 {
            return Err("CDP HTTP closed before headers completed".to_string());
        }
        buf.extend_from_slice(&chunk[..n]);
    };

    let head = String::from_utf8_lossy(&buf[..header_end]);
    let status_code: u16 = head
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    if !(200..300).contains(&status_code) {
        return Err(format!("CDP HTTP {path} returned status {status_code}"));
    }
    let mut content_len: Option<usize> = None;
    for line in head.lines().skip(1) {
        if let Some((k, v)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case("content-length") {
                content_len = v.trim().parse::<usize>().ok();
            }
        }
    }

    let body_bytes = if let Some(expected) = content_len {
        if expected > MAX_CDP_FRAME_BYTES {
            return Err("CDP HTTP body exceeded 8 MiB".to_string());
        }
        let mut body = Vec::with_capacity(expected);
        let already = &buf[header_end..];
        let take = already.len().min(expected);
        body.extend_from_slice(&already[..take]);
        while body.len() < expected {
            let rem = expected - body.len();
            let to_read = rem.min(chunk.len());
            let n = stream
                .read(&mut chunk[..to_read])
                .map_err(|e| format!("CDP HTTP body read failed: {e}"))?;
            if n == 0 {
                break;
            }
            body.extend_from_slice(&chunk[..n]);
        }
        body
    } else {
        let mut body = buf[header_end..].to_vec();
        while let Ok(n) = stream.read(&mut chunk) {
            if n == 0 {
                break;
            }
            if body.len().saturating_add(n) > MAX_CDP_FRAME_BYTES {
                return Err("CDP HTTP body exceeded 8 MiB".to_string());
            }
            body.extend_from_slice(&chunk[..n]);
            if serde_json::from_slice::<Value>(&body).is_ok() {
                break;
            }
        }
        body
    };

    let text = String::from_utf8_lossy(&body_bytes);
    serde_json::from_str(text.trim()).map_err(|e| format!("CDP HTTP JSON parse failed: {e}"))
}

fn resolve_page_ws_from_port(port: u16) -> Result<String, String> {
    let list = http_loopback_json("GET", port, "/json/list")?;
    if let Some(arr) = list.as_array() {
        for item in arr {
            let kind = item.get("type").and_then(Value::as_str).unwrap_or("");
            if kind == "page" {
                if let Some(ws) = item.get("webSocketDebuggerUrl").and_then(Value::as_str) {
                    let _ = parse_loopback_ws_url(ws)?;
                    return Ok(ws.to_string());
                }
            }
        }
    }
    let created = http_loopback_json("PUT", port, "/json/new?about:blank")
        .or_else(|_| http_loopback_json("GET", port, "/json/new?about:blank"))?;
    let ws = created
        .get("webSocketDebuggerUrl")
        .and_then(Value::as_str)
        .ok_or_else(|| "CDP /json/new did not return webSocketDebuggerUrl".to_string())?;
    let _ = parse_loopback_ws_url(ws)?;
    Ok(ws.to_string())
}

#[derive(Debug, Clone)]
pub struct DonutElement {
    pub index: usize,
    pub token: String,
    pub dom_ref: String,
    pub role: String,
    pub tag: String,
    pub input_type: String,
    pub label: String,
    pub value: String,
    pub selector: String,
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

#[derive(Debug, Clone)]
pub struct DonutSnapshot {
    pub capture_id: String,
    pub profile_id: String,
    pub url: String,
    pub title: String,
    pub ready_state: String,
    pub dom_hash: String,
    pub text_excerpt: String,
    pub ax_text: String,
    pub elements: Vec<DonutElement>,
}

impl DonutSnapshot {
    pub fn to_json(&self) -> Value {
        let els: Vec<Value> = self
            .elements
            .iter()
            .map(|e| {
                json!({
                    "index": e.index,
                    "token": e.token,
                    "role": e.role,
                    "tag": e.tag,
                    "type": e.input_type,
                    "label": e.label,
                    "value": e.value,
                    "selector": e.selector,
                    "rect": { "x": e.x, "y": e.y, "w": e.width, "h": e.height },
                })
            })
            .collect();
        json!({
            "ok": true,
            "captureId": self.capture_id,
            "profileId": self.profile_id,
            "url": self.url,
            "title": self.title,
            "readyState": self.ready_state,
            "domHash": self.dom_hash,
            "elementCount": self.elements.len(),
            "textExcerpt": self.text_excerpt,
            "axText": self.ax_text,
            "elements": els,
        })
    }
}

#[derive(Default)]
struct DonutSnapshotStore {
    by_id: HashMap<String, DonutSnapshot>,
    latest_for_profile: HashMap<String, String>,
    order: Vec<String>,
}

impl DonutSnapshotStore {
    fn insert(&mut self, snap: DonutSnapshot) {
        let id = snap.capture_id.clone();
        self.latest_for_profile
            .insert(snap.profile_id.clone(), id.clone());
        self.by_id.insert(id.clone(), snap);
        self.order.retain(|x| x != &id);
        self.order.push(id);
        while self.order.len() > MAX_DONUT_SNAPSHOTS {
            let evicted = self.order.remove(0);
            self.by_id.remove(&evicted);
        }
    }

    fn resolve_token(&self, profile_id: &str, token: &str) -> Result<DonutElement, String> {
        let (cap_id, idx_str) = token
            .trim()
            .split_once(':')
            .ok_or_else(|| format!("Donut token must be '<capture_id>:<index>', got '{token}'"))?;
        let idx: usize = idx_str
            .parse()
            .map_err(|_| format!("invalid element index in Donut token '{token}'"))?;
        let Some(snap) = self.by_id.get(cap_id) else {
            return Err(format!("unknown or expired Donut capture_id '{cap_id}'; call observe first"));
        };
        if snap.profile_id != profile_id {
            return Err(format!(
                "token '{token}' belongs to profile '{}', expected '{profile_id}'",
                snap.profile_id
            ));
        }
        if let Some(latest) = self.latest_for_profile.get(profile_id) {
            if latest != cap_id {
                return Err(format!(
                    "stale_capture_id: '{cap_id}' was superseded by '{latest}'; call observe again"
                ));
            }
        }
        snap.elements
            .get(idx)
            .cloned()
            .ok_or_else(|| format!("element index {idx} out of range for '{cap_id}'"))
    }
}

struct ManagedBrowser {
    child: Option<Child>,
    debug_port: u16,
    headless: bool,
}

#[derive(Default)]
pub struct DonutBrowserEngine {
    processes: Mutex<HashMap<String, ManagedBrowser>>,
    launch_locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    snapshots: Mutex<DonutSnapshotStore>,
}

pub fn sanitize_cookie_record(c: &Value) -> Value {
    json!({
        "name": c.get("name").and_then(Value::as_str).unwrap_or(""),
        "domain": c.get("domain").and_then(Value::as_str).unwrap_or(""),
        "path": c.get("path").and_then(Value::as_str).unwrap_or("/"),
        "secure": c.get("secure").and_then(Value::as_bool).unwrap_or(false),
        "httpOnly": c.get("httpOnly").and_then(Value::as_bool).unwrap_or(false),
        "sameSite": c.get("sameSite").and_then(Value::as_str).unwrap_or(""),
    })
}

fn validate_donut_steps(steps: &[Value]) -> Result<(), String> {
    for (idx, step) in steps.iter().enumerate() {
        let n = idx + 1;
        let op = step
            .get("op")
            .or_else(|| step.get("kind"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        let has_target = step.get("token").and_then(Value::as_str).is_some_and(|s| !s.trim().is_empty())
            || step.get("selector").and_then(Value::as_str).is_some_and(|s| !s.trim().is_empty());
        match op.as_str() {
            "goto" | "navigate" => {
                let u = step.get("url").and_then(Value::as_str).unwrap_or("").trim();
                if !valid_http_url(u) {
                    return Err(format!("step {n}: {op} requires a valid http(s) URL"));
                }
            }
            "click" => {
                let has_text = step.get("text").and_then(Value::as_str).is_some_and(|s| !s.trim().is_empty());
                if !has_target && !has_text {
                    return Err(format!("step {n}: click requires token, selector, or text"));
                }
            }
            "fill" | "type" => {
                if !has_target {
                    return Err(format!("step {n}: {op} requires token or selector"));
                }
                if step.get("text").or_else(|| step.get("value")).and_then(Value::as_str).is_none() {
                    return Err(format!("step {n}: {op} requires 'text'"));
                }
            }
            "select" => {
                if !has_target || step.get("value").and_then(Value::as_str).is_none() {
                    return Err(format!("step {n}: select requires token/selector and 'value'"));
                }
            }
            "press" => {
                if !step.get("key").and_then(Value::as_str).is_some_and(|s| !s.trim().is_empty()) {
                    return Err(format!("step {n}: press requires 'key'"));
                }
            }
            "scroll" | "sync_cookies" => {}
            "wait_selector" => {
                if !step.get("selector").and_then(Value::as_str).is_some_and(|s| !s.trim().is_empty()) {
                    return Err(format!("step {n}: wait_selector requires 'selector'"));
                }
            }
            "wait_text" | "wait_text_gone" => {
                if !step.get("text").and_then(Value::as_str).is_some_and(|s| !s.trim().is_empty()) {
                    return Err(format!("step {n}: {op} requires 'text'"));
                }
            }
            "extract" => {
                if !has_target {
                    return Err(format!("step {n}: extract requires token or selector"));
                }
                let attr = step.get("attribute").and_then(Value::as_str).unwrap_or("text");
                if !matches!(attr, "text" | "value" | "href" | "title" | "aria-label") {
                    return Err(format!(
                        "step {n}: extract attribute '{attr}' is not allowed (choose text, value, href, title, or aria-label)"
                    ));
                }
            }
            other => return Err(format!("step {n}: unsupported Donut op '{other}'")),
        }
    }
    Ok(())
}

impl DonutBrowserEngine {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn stop_profile(&self, profile_id: &str) -> bool {
        let mut guard = self.processes.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(mut proc_entry) = guard.remove(profile_id) {
            if let Some(ref mut child) = proc_entry.child {
                let _ = child.kill();
                let _ = child.wait();
            }
            true
        } else {
            false
        }
    }

    pub fn stop_all(&self) -> usize {
        let mut guard = self.processes.lock().unwrap_or_else(|e| e.into_inner());
        let count = guard.len();
        for (_, mut proc_entry) in guard.drain() {
            if let Some(ref mut child) = proc_entry.child {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
        count
    }

    pub fn ensure_session_ws(
        &self,
        profile_id: &str,
        user_data_dir: Option<&Path>,
        headless: bool,
        initial_url: Option<&str>,
        explicit_ws_url: Option<&str>,
    ) -> Result<String, String> {
        if !crate::donut_daemon::valid_id(profile_id) {
            return Err("invalid Donut profileId".to_string());
        }
        if let Some(ws) = explicit_ws_url.map(str::trim).filter(|s| !s.is_empty()) {
            let _ = parse_loopback_ws_url(ws)?;
            return Ok(ws.to_string());
        }

        let profile_lock = {
            let mut locks = self.launch_locks.lock().unwrap_or_else(|e| e.into_inner());
            Arc::clone(
                locks
                    .entry(profile_id.to_string())
                    .or_insert_with(|| Arc::new(Mutex::new(()))),
            )
        };
        let _launch_guard = profile_lock.lock().unwrap_or_else(|e| e.into_inner());

        {
            let mut guard = self.processes.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(existing) = guard.get_mut(profile_id) {
                let alive = existing
                    .child
                    .as_mut()
                    .map(|c| c.try_wait().ok().flatten().is_none())
                    .unwrap_or(true);
                if alive && existing.headless == headless {
                    let stamp_dir = user_data_dir
                        .map(Path::to_path_buf)
                        .or_else(|| {
                            crate::policy::default_arc_home().map(|home| {
                                home.join("donut").join("profiles").join(profile_id)
                            })
                        });
                    let stamp_ok = stamp_dir
                        .as_ref()
                        .is_some_and(|dir| donut_stamp_matches(dir, profile_id));
                    if stamp_ok {
                        if let Ok(ws) = resolve_page_ws_from_port(existing.debug_port) {
                            return Ok(ws);
                        }
                    }
                }
                if let Some(ref mut c) = existing.child {
                    let _ = c.kill();
                    let _ = c.wait();
                }
                guard.remove(profile_id);
            }
        }

        let data_dir = match user_data_dir {
            Some(d) => d.to_path_buf(),
            None => crate::policy::default_arc_home()
                .ok_or_else(|| "cannot resolve ARC_HOME for Donut profile".to_string())?
                .join("donut")
                .join("profiles")
                .join(profile_id),
        };
        fs::create_dir_all(&data_dir)
            .map_err(|e| format!("failed creating Donut profile dir {}: {e}", data_dir.display()))?;
        let port_file = data_dir.join("DevToolsActivePort");
        if let Ok(raw) = fs::read_to_string(&port_file) {
            if let Some(first_line) = raw.lines().next() {
                if let Ok(port) = first_line.trim().parse::<u16>() {
                    if port > 0 {
                        if donut_stamp_matches(&data_dir, profile_id) {
                            if let Ok(ws) = resolve_page_ws_from_port(port) {
                                let mut guard = self.processes.lock().unwrap_or_else(|e| e.into_inner());
                                guard.insert(
                                    profile_id.to_string(),
                                    ManagedBrowser {
                                        child: None,
                                        debug_port: port,
                                        headless,
                                    },
                                );
                                return Ok(ws);
                            }
                        } else if resolve_page_ws_from_port(port).is_ok() {
                            close_donut_browser_on_port(port);
                        }
                    }
                }
            }
        }
        let _ = fs::remove_file(&port_file);

        let browser_bin = discover_chromium_binary().ok_or_else(|| {
            "no Edge or Chrome binary found; set ARC_DONUT_BROWSER_BIN to a local Chromium executable".to_string()
        })?;

        let start_url = initial_url
            .map(str::trim)
            .filter(|u| valid_http_url(u))
            .unwrap_or("about:blank");

        let mut cmd = Command::new(&browser_bin);
        cmd.arg(format!("--user-data-dir={}", data_dir.display()))
            .arg("--remote-debugging-port=0")
            .arg("--remote-debugging-address=127.0.0.1")
            .arg("--no-first-run")
            .arg("--no-default-browser-check")
            .arg("--disable-background-networking")
            .arg("--disable-sync")
            .arg(format!(
                "--disable-features={}",
                donut_disable_features(profile_id)
            ))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        if profile_id == "tor" {
            let socks = std::env::var("ARC_TOR_SOCKS").unwrap_or_else(|_| "127.0.0.1:9050".to_string());
            cmd.arg(format!("--proxy-server=socks5://{socks}"));
        }
        if headless {
            cmd.arg("--headless=new").arg("--disable-gpu");
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                cmd.creation_flags(0x0800_0000);
            }
        }
        cmd.arg(start_url);

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("failed launching {}: {e}", browser_bin.display()))?;
        #[cfg(target_os = "windows")]
        crate::desktop::attach_child_to_kill_on_close_job(&child);

        let deadline = Instant::now() + Duration::from_secs(10);
        let mut debug_port: Option<u16> = None;
        while Instant::now() < deadline {
            if let Ok(Some(status)) = child.try_wait() {
                return Err(format!("Donut browser process exited early with {status}"));
            }
            if let Ok(raw) = fs::read_to_string(&port_file) {
                if let Some(first_line) = raw.lines().next() {
                    if let Ok(p) = first_line.trim().parse::<u16>() {
                        if p > 0 {
                            debug_port = Some(p);
                            break;
                        }
                    }
                }
            }
            std::thread::sleep(Duration::from_millis(40));
        }

        let Some(port) = debug_port else {
            let _ = child.kill();
            let _ = child.wait();
            return Err("timed out waiting for DevToolsActivePort from Donut browser".to_string());
        };

        let mut page_ws = Err("CDP target not ready".to_string());
        let ws_deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < ws_deadline {
            match resolve_page_ws_from_port(port) {
                Ok(ws) => {
                    page_ws = Ok(ws);
                    break;
                }
                Err(e) => {
                    page_ws = Err(e);
                    std::thread::sleep(Duration::from_millis(50));
                }
            }
        }

        let ws = match page_ws {
            Ok(w) => w,
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(e);
            }
        };

        write_donut_stamp(&data_dir, profile_id);
        let mut guard = self.processes.lock().unwrap_or_else(|e| e.into_inner());
        guard.insert(
            profile_id.to_string(),
            ManagedBrowser {
                child: Some(child),
                debug_port: port,
                headless,
            },
        );
        Ok(ws)
    }

    fn evaluate_on_ws(ws: &mut LoopbackWsClient, expression: &str) -> Result<Value, String> {
        let res = ws.call(
            "Runtime.evaluate",
            json!({
                "expression": expression,
                "returnByValue": true,
                "awaitPromise": true,
            }),
        )?;
        if let Some(exc) = res.get("exceptionDetails") {
            let text = exc
                .get("text")
                .and_then(Value::as_str)
                .unwrap_or("JS runtime exception");
            return Err(format!("Donut JS evaluation exception: {text}"));
        }
        Ok(res
            .pointer("/result/value")
            .cloned()
            .unwrap_or(Value::Null))
    }

    fn observe_over_ws(
        &self,
        ws: &mut LoopbackWsClient,
        profile_id: &str,
        max_elements: usize,
    ) -> Result<DonutSnapshot, String> {
        let seq = DONUT_CAPTURE_SEQ.fetch_add(1, Ordering::SeqCst) + 1;
        let capture_id = format!("d{seq}");
        let cap = max_elements.clamp(1, 600);

        let js = format!(
            r#"(() => {{
  const CAP = {cap};
  const CID = {cid};
  const sels = 'a[href],button,input,textarea,select,summary,[role="button"],[role="link"],[role="tab"],[role="menuitem"],[role="checkbox"],[role="radio"],[role="switch"],[role="combobox"],[role="textbox"],[contenteditable="true"]';
  const nodes = Array.from(document.querySelectorAll(sels));
  const out = [];
  const cssEsc = (s) => (typeof CSS !== 'undefined' && CSS.escape) ? CSS.escape(s) : String(s).replace(/["\\]/g, '\\$&');
  for (const el of nodes) {{
    if (out.length >= CAP) break;
    const r = el.getBoundingClientRect();
    const st = window.getComputedStyle(el);
    if (r.width < 1 || r.height < 1 || st.visibility === 'hidden' || st.display === 'none') continue;
    const idx = out.length;
    const refId = CID + '_' + idx;
    try {{ el.setAttribute('data-arc-donut-ref', refId); }} catch (_) {{}}
    const tag = (el.tagName || '').toLowerCase();
    const itype = (el.getAttribute('type') || '').toLowerCase();
    const role = el.getAttribute('role') || (tag === 'a' ? 'link' : tag === 'input' ? (itype === 'submit' || itype === 'button' ? 'button' : itype === 'checkbox' ? 'checkbox' : 'textbox') : tag);
    const label = (el.getAttribute('aria-label') || el.innerText || el.getAttribute('placeholder') || el.getAttribute('name') || el.getAttribute('title') || el.getAttribute('alt') || '').replace(/\s+/g, ' ').trim().slice(0, 140);
    let val = '';
    if (itype === 'password') {{
      val = el.value ? '[REDACTED:PASSWORD]' : '';
    }} else if ('value' in el && typeof el.value === 'string') {{
      val = el.value.slice(0, 120);
    }}
    let selector = '[data-arc-donut-ref="' + refId + '"]';
    if (el.id) selector = '#' + cssEsc(el.id);
    out.push({{
      index: idx,
      domRef: refId,
      role: String(role || tag),
      tag,
      type: itype,
      label,
      value: val,
      selector,
      x: Math.round(r.left),
      y: Math.round(r.top),
      w: Math.round(r.width),
      h: Math.round(r.height),
    }});
  }}
  const bodyText = (document.body && document.body.innerText ? document.body.innerText : '').replace(/\s+/g, ' ').trim().slice(0, 2400);
  return {{
    url: String(location.href || ''),
    title: String(document.title || ''),
    readyState: String(document.readyState || ''),
    textExcerpt: bodyText,
    elements: out,
  }};
}})()"#,
            cap = cap,
            cid = serde_json::to_string(&capture_id).unwrap_or_else(|_| "\"d0\"".to_string()),
        );

        let raw = Self::evaluate_on_ws(ws, &js)?;
        let url = raw
            .get("url")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let title = redact_text(raw.get("title").and_then(Value::as_str).unwrap_or(""));
        let ready_state = raw
            .get("readyState")
            .and_then(Value::as_str)
            .unwrap_or("unknown")
            .to_string();
        let text_excerpt = redact_text(raw.get("textExcerpt").and_then(Value::as_str).unwrap_or(""));
        let raw_els = raw
            .get("elements")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();

        let mut elements = Vec::with_capacity(raw_els.len());
        let mut ax_lines = Vec::with_capacity(raw_els.len() + 2);
        let mut canonical_lines = Vec::with_capacity(raw_els.len() + 2);
        ax_lines.push(format!(
            "Page: \"{}\", URL: {}, Profile: {}, Capture: {}",
            title, url, profile_id, capture_id
        ));
        canonical_lines.push(format!("page|{url}|{title}|{ready_state}|{text_excerpt}"));

        for (index, item) in raw_els.into_iter().enumerate() {
            let token = format!("{capture_id}:{index}");
            let dom_ref = item
                .get("domRef")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let role = item
                .get("role")
                .and_then(Value::as_str)
                .unwrap_or("generic")
                .to_string();
            let tag = item
                .get("tag")
                .and_then(Value::as_str)
                .unwrap_or("div")
                .to_string();
            let input_type = item
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let label = redact_text(item.get("label").and_then(Value::as_str).unwrap_or(""));
            let value = redact_text(item.get("value").and_then(Value::as_str).unwrap_or(""));
            let selector = item
                .get("selector")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let x = item.get("x").and_then(Value::as_i64).unwrap_or(0) as i32;
            let y = item.get("y").and_then(Value::as_i64).unwrap_or(0) as i32;
            let width = item.get("w").and_then(Value::as_i64).unwrap_or(0) as i32;
            let height = item.get("h").and_then(Value::as_i64).unwrap_or(0) as i32;

            let val_part = if value.is_empty() {
                String::new()
            } else {
                format!(" value=\"{value}\"")
            };
            let lbl_part = if label.is_empty() {
                String::new()
            } else {
                format!(" \"{label}\"")
            };
            ax_lines.push(format!("\t{index} {role}{lbl_part}{val_part} [{token}]"));
            canonical_lines.push(format!(
                "{role}|{tag}|{input_type}|{label}|{value}|{x},{y}x{width},{height}"
            ));

            elements.push(DonutElement {
                index,
                token,
                dom_ref,
                role,
                tag,
                input_type,
                label,
                value,
                selector,
                x,
                y,
                width,
                height,
            });
        }

        let ax_text = ax_lines.join("\n");
        let canonical_blob = canonical_lines.join("\n");
        let dom_hash = format!(
            "{:016x}",
            fast_frame_hash(elements.len() as u32, 1, canonical_blob.as_bytes())
        );

        let snap = DonutSnapshot {
            capture_id,
            profile_id: profile_id.to_string(),
            url,
            title,
            ready_state,
            dom_hash,
            text_excerpt,
            ax_text,
            elements,
        };
        let mut store = self.snapshots.lock().unwrap_or_else(|e| e.into_inner());
        store.insert(snap.clone());
        Ok(snap)
    }

    pub fn observe(
        &self,
        profile_id: &str,
        user_data_dir: Option<&Path>,
        headless: bool,
        initial_url: Option<&str>,
        params: &Value,
    ) -> Result<DonutSnapshot, String> {
        let explicit_ws = params.get("wsUrl").and_then(Value::as_str);
        let max_elements = params
            .get("maxElements")
            .and_then(Value::as_u64)
            .unwrap_or(200) as usize;
        let ws_url = self.ensure_session_ws(
            profile_id,
            user_data_dir,
            headless,
            initial_url,
            explicit_ws,
        )?;
        let mut ws = LoopbackWsClient::connect(&ws_url, Duration::from_secs(15))?;
        if let Some(req_url) = params
            .get("url")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|u| valid_http_url(u))
        {
            let cur_url = Self::evaluate_on_ws(&mut ws, "String(location.href || '')")
                .ok()
                .and_then(|v| v.as_str().map(str::to_string))
                .unwrap_or_default();
            if cur_url != req_url {
                let _ = ws.call("Page.navigate", json!({ "url": req_url }))?;
                let wait_s = if req_url.contains(".onion") { 25 } else { 5 };
                let deadline = Instant::now() + Duration::from_secs(wait_s);
                while Instant::now() < deadline {
                    let state = Self::evaluate_on_ws(
                        &mut ws,
                        "String(location.href || '') + '|' + String(document.readyState || '')",
                    )
                    .ok()
                    .and_then(|v| v.as_str().map(str::to_string))
                    .unwrap_or_default();
                    if !state.starts_with("about:blank|")
                        && !state.starts_with("chrome-error://")
                        && (state.ends_with("|complete") || state.ends_with("|interactive"))
                    {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(30));
                }
            }
        }
        self.observe_over_ws(&mut ws, profile_id, max_elements)
    }

    fn resolve_target_selector(&self, profile_id: &str, step: &Value) -> Result<String, String> {
        if let Some(tok) = step.get("token").and_then(Value::as_str) {
            let store = self.snapshots.lock().unwrap_or_else(|e| e.into_inner());
            let el = store.resolve_token(profile_id, tok)?;
            if !el.dom_ref.is_empty() {
                return Ok(format!("[data-arc-donut-ref=\"{}\"]", el.dom_ref));
            }
            return Ok(el.selector);
        }
        if let Some(sel) = step.get("selector").and_then(Value::as_str) {
            let trimmed = sel.trim();
            if trimmed.is_empty() {
                return Err("selector cannot be empty".to_string());
            }
            return Ok(trimmed.to_string());
        }
        Err("step requires either 'token' or 'selector'".to_string())
    }

    /// Execute a multi-step browser JIT plan (`arXiv:2605.21470`) over one persistent CDP WebSocket.
    pub fn act(
        &self,
        profile_id: &str,
        user_data_dir: Option<&Path>,
        headless: bool,
        initial_url: Option<&str>,
        params: &Value,
    ) -> Result<(Value, Option<Vec<Value>>), String> {
        let steps = params
            .get("steps")
            .and_then(Value::as_array)
            .ok_or_else(|| "Donut act requires a non-empty 'steps' array".to_string())?;
        if steps.is_empty() || steps.len() > MAX_DONUT_ACT_STEPS {
            return Err(format!("Donut act steps count must be in 1..={MAX_DONUT_ACT_STEPS}"));
        }
        validate_donut_steps(steps)?;

        let explicit_ws = params.get("wsUrl").and_then(Value::as_str);
        let ws_url = self.ensure_session_ws(
            profile_id,
            user_data_dir,
            headless,
            initial_url,
            explicit_ws,
        )?;
        let mut ws = LoopbackWsClient::connect(&ws_url, Duration::from_secs(20))?;
        let plan_start = Instant::now();
        let mut receipts = Vec::with_capacity(steps.len());
        let mut extracted: Vec<Value> = Vec::new();
        let mut synced_cookies: Option<Vec<Value>> = None;

        for (idx, step) in steps.iter().enumerate() {
            let step_start = Instant::now();
            let op = step
                .get("op")
                .or_else(|| step.get("kind"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase();

            let receipt = match op.as_str() {
                "goto" | "navigate" => {
                    let url = step
                        .get("url")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim();
                    if !valid_http_url(url) {
                        return Err(format!("step {}: goto requires a valid http(s) URL", idx + 1));
                    }
                    let _ = ws.call("Page.navigate", json!({ "url": url }))?;
                    let timeout_ms = step
                        .get("timeoutMs")
                        .and_then(Value::as_u64)
                        .unwrap_or(5000)
                        .min(MAX_DONUT_WAIT_MS);
                    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
                    while Instant::now() < deadline {
                        let rs = Self::evaluate_on_ws(&mut ws, "document.readyState")
                            .ok()
                            .and_then(|v| v.as_str().map(str::to_string))
                            .unwrap_or_default();
                        if rs == "complete" || rs == "interactive" {
                            break;
                        }
                        std::thread::sleep(Duration::from_millis(35));
                    }
                    json!({
                        "step": idx + 1,
                        "op": "goto",
                        "url": url,
                        "elapsedUs": step_start.elapsed().as_micros() as u64,
                    })
                }
                "click" => {
                    let js = if let Some(text_target) = step
                        .get("text")
                        .and_then(Value::as_str)
                        .filter(|_| step.get("token").is_none() && step.get("selector").is_none())
                    {
                        let needle_json = serde_json::to_string(&text_target.trim().to_ascii_lowercase())
                            .map_err(|e| e.to_string())?;
                        format!(
                            r#"(() => {{
  const want = {needle_json};
  const els = Array.from(document.querySelectorAll('a,button,input[type="submit"],input[type="button"],summary,[role="button"],[role="link"],[role="tab"],[role="menuitem"]'));
  const hit = els.find(e => ((e.getAttribute('aria-label') || e.innerText || e.value || '').toLowerCase().includes(want)));
  if (!hit) return {{ ok: false, error: 'element text not found' }};
  if (hit.scrollIntoViewIfNeeded) hit.scrollIntoViewIfNeeded(); else hit.scrollIntoView({{block:'center'}});
  hit.focus();
  hit.click();
  return {{ ok: true, tag: hit.tagName.toLowerCase() }};
}})()"#
                        )
                    } else {
                        let sel = self.resolve_target_selector(profile_id, step)?;
                        let sel_json = serde_json::to_string(&sel).map_err(|e| e.to_string())?;
                        format!(
                            r#"(() => {{
  const hit = document.querySelector({sel_json});
  if (!hit) return {{ ok: false, error: 'selector not found: ' + {sel_json} }};
  if (hit.scrollIntoViewIfNeeded) hit.scrollIntoViewIfNeeded(); else hit.scrollIntoView({{block:'center'}});
  hit.focus();
  hit.click();
  return {{ ok: true, tag: hit.tagName.toLowerCase() }};
}})()"#
                        )
                    };
                    let out = Self::evaluate_on_ws(&mut ws, &js)?;
                    if out.get("ok").and_then(Value::as_bool) != Some(true) {
                        let err = out
                            .get("error")
                            .and_then(Value::as_str)
                            .unwrap_or("click target missing");
                        return Err(format!("step {}: {err}", idx + 1));
                    }
                    json!({
                        "step": idx + 1,
                        "op": "click",
                        "tag": out.get("tag").cloned().unwrap_or(Value::Null),
                        "elapsedUs": step_start.elapsed().as_micros() as u64,
                    })
                }
                "fill" | "type" => {
                    let sel = self.resolve_target_selector(profile_id, step)?;
                    let text = step
                        .get("text")
                        .or_else(|| step.get("value"))
                        .and_then(Value::as_str)
                        .ok_or_else(|| format!("step {}: {op} requires 'text'", idx + 1))?;
                    let append = op == "type" && step.get("append").and_then(Value::as_bool).unwrap_or(false);
                    let sel_json = serde_json::to_string(&sel).map_err(|e| e.to_string())?;
                    let txt_json = serde_json::to_string(text).map_err(|e| e.to_string())?;
                    let js = format!(
                        r#"(() => {{
  const el = document.querySelector({sel_json});
  if (!el) return {{ ok: false, error: 'input selector not found' }};
  el.focus();
  const nextVal = {append} ? (String(el.value || '') + {txt_json}) : {txt_json};
  const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement?.prototype : window.HTMLInputElement?.prototype;
  const desc = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;
  if (desc && desc.set) desc.set.call(el, nextVal);
  else if ('value' in el) el.value = nextVal;
  else el.textContent = nextVal;
  el.dispatchEvent(new Event('input', {{ bubbles: true }}));
  el.dispatchEvent(new Event('change', {{ bubbles: true }}));
  return {{ ok: true, length: nextVal.length }};
}})()"#
                    );
                    let out = Self::evaluate_on_ws(&mut ws, &js)?;
                    if out.get("ok").and_then(Value::as_bool) != Some(true) {
                        let err = out
                            .get("error")
                            .and_then(Value::as_str)
                            .unwrap_or("fill failed");
                        return Err(format!("step {}: {err}", idx + 1));
                    }
                    json!({
                        "step": idx + 1,
                        "op": op,
                        "chars": text.chars().count(),
                        "elapsedUs": step_start.elapsed().as_micros() as u64,
                    })
                }
                "select" => {
                    let sel = self.resolve_target_selector(profile_id, step)?;
                    let val = step
                        .get("value")
                        .and_then(Value::as_str)
                        .ok_or_else(|| format!("step {}: select requires 'value'", idx + 1))?;
                    let sel_json = serde_json::to_string(&sel).map_err(|e| e.to_string())?;
                    let val_json = serde_json::to_string(val).map_err(|e| e.to_string())?;
                    let js = format!(
                        r#"(() => {{
  const el = document.querySelector({sel_json});
  if (!el) return {{ ok: false, error: 'select target not found' }};
  el.value = {val_json};
  el.dispatchEvent(new Event('input', {{ bubbles: true }}));
  el.dispatchEvent(new Event('change', {{ bubbles: true }}));
  return {{ ok: true, value: el.value }};
}})()"#
                    );
                    let out = Self::evaluate_on_ws(&mut ws, &js)?;
                    if out.get("ok").and_then(Value::as_bool) != Some(true) {
                        return Err(format!("step {}: select target not found", idx + 1));
                    }
                    json!({
                        "step": idx + 1,
                        "op": "select",
                        "elapsedUs": step_start.elapsed().as_micros() as u64,
                    })
                }
                "press" => {
                    let key = step
                        .get("key")
                        .and_then(Value::as_str)
                        .ok_or_else(|| format!("step {}: press requires 'key'", idx + 1))?;
                    let _ = ws.call(
                        "Input.dispatchKeyEvent",
                        json!({ "type": "keyDown", "key": key }),
                    )?;
                    let _ = ws.call(
                        "Input.dispatchKeyEvent",
                        json!({ "type": "keyUp", "key": key }),
                    )?;
                    json!({
                        "step": idx + 1,
                        "op": "press",
                        "key": key,
                        "elapsedUs": step_start.elapsed().as_micros() as u64,
                    })
                }
                "scroll" => {
                    let dx = step.get("dx").and_then(Value::as_i64).unwrap_or(0);
                    let dy = step.get("dy").and_then(Value::as_i64).unwrap_or(480);
                    let _ = Self::evaluate_on_ws(
                        &mut ws,
                        &format!("(() => {{ window.scrollBy({dx}, {dy}); return window.scrollY; }})()"),
                    )?;
                    json!({
                        "step": idx + 1,
                        "op": "scroll",
                        "dx": dx,
                        "dy": dy,
                        "elapsedUs": step_start.elapsed().as_micros() as u64,
                    })
                }
                "wait_selector" => {
                    let sel = step
                        .get("selector")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .ok_or_else(|| format!("step {}: wait_selector requires 'selector'", idx + 1))?;
                    let sel_json = serde_json::to_string(sel).map_err(|e| e.to_string())?;
                    let timeout_ms = step
                        .get("timeoutMs")
                        .and_then(Value::as_u64)
                        .unwrap_or(3000)
                        .min(MAX_DONUT_WAIT_MS);
                    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
                    let mut polls = 0u32;
                    let mut found = false;
                    loop {
                        polls += 1;
                        let present = Self::evaluate_on_ws(
                            &mut ws,
                            &format!("Boolean(document.querySelector({sel_json}))"),
                        )
                        .ok()
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false);
                        if present {
                            found = true;
                            break;
                        }
                        if Instant::now() >= deadline {
                            break;
                        }
                        std::thread::sleep(Duration::from_millis(35));
                    }
                    if !found {
                        return Err(format!(
                            "step {}: wait_selector timed out after {timeout_ms}ms for '{sel}'",
                            idx + 1
                        ));
                    }
                    json!({
                        "step": idx + 1,
                        "op": "wait_selector",
                        "polls": polls,
                        "elapsedUs": step_start.elapsed().as_micros() as u64,
                    })
                }
                "wait_text" | "wait_text_gone" => {
                    let needle = step
                        .get("text")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .ok_or_else(|| format!("step {}: {op} requires 'text'", idx + 1))?;
                    let want = op == "wait_text";
                    let needle_json = serde_json::to_string(&needle.to_ascii_lowercase())
                        .map_err(|e| e.to_string())?;
                    let timeout_ms = step
                        .get("timeoutMs")
                        .and_then(Value::as_u64)
                        .unwrap_or(3000)
                        .min(MAX_DONUT_WAIT_MS);
                    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
                    let mut polls = 0u32;
                    let mut matched = false;
                    loop {
                        polls += 1;
                        let present = Self::evaluate_on_ws(
                            &mut ws,
                            &format!(
                                "Boolean(document.body && document.body.innerText.toLowerCase().includes({needle_json}))"
                            ),
                        )
                        .ok()
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false);
                        if present == want {
                            matched = true;
                            break;
                        }
                        if Instant::now() >= deadline {
                            break;
                        }
                        std::thread::sleep(Duration::from_millis(35));
                    }
                    if !matched {
                        return Err(format!(
                            "step {}: {op} timed out after {timeout_ms}ms for '{needle}'",
                            idx + 1
                        ));
                    }
                    json!({
                        "step": idx + 1,
                        "op": op,
                        "polls": polls,
                        "elapsedUs": step_start.elapsed().as_micros() as u64,
                    })
                }
                "extract" => {
                    let sel = self.resolve_target_selector(profile_id, step)?;
                    let attr = step.get("attribute").and_then(Value::as_str).unwrap_or("text");
                    if !matches!(attr, "text" | "value" | "href" | "title" | "aria-label") {
                        return Err(format!(
                            "step {}: extract attribute '{attr}' is not allowed (choose text, value, href, title, or aria-label)",
                            idx + 1
                        ));
                    }
                    let sel_json = serde_json::to_string(&sel).map_err(|e| e.to_string())?;
                    let attr_json = serde_json::to_string(attr).map_err(|e| e.to_string())?;
                    let js = format!(
                        r#"(() => {{
  const el = document.querySelector({sel_json});
  if (!el) return {{ ok: false }};
  const a = {attr_json};
  if ((el.getAttribute('type') || '').toLowerCase() === 'password') return {{ ok: true, value: '[REDACTED:PASSWORD]' }};
  const v = a === 'text' ? (el.innerText || el.textContent || '') : a === 'value' ? String(el.value || '') : String(el.getAttribute(a) || '');
  return {{ ok: true, value: v.trim().slice(0, 4000) }};
}})()"#
                    );
                    let out = Self::evaluate_on_ws(&mut ws, &js)?;
                    if out.get("ok").and_then(Value::as_bool) != Some(true) {
                        return Err(format!("step {}: extract selector not found", idx + 1));
                    }
                    let clean_val = redact_text(out.get("value").and_then(Value::as_str).unwrap_or(""));
                    let key = step
                        .get("as")
                        .and_then(Value::as_str)
                        .unwrap_or(&sel)
                        .to_string();
                    extracted.push(json!({ "key": key, "value": clean_val }));
                    json!({
                        "step": idx + 1,
                        "op": "extract",
                        "key": key,
                        "chars": clean_val.chars().count(),
                        "elapsedUs": step_start.elapsed().as_micros() as u64,
                    })
                }
                "sync_cookies" => {
                    let res = ws.call("Network.getCookies", json!({}))?;
                    let raw_cookies = res
                        .get("cookies")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default();
                    let metadata_only: Vec<Value> =
                        raw_cookies.iter().map(sanitize_cookie_record).collect();
                    let names: Vec<String> = metadata_only
                        .iter()
                        .filter_map(|c| c.get("name").and_then(Value::as_str).map(str::to_string))
                        .collect();
                    synced_cookies = Some(metadata_only);
                    json!({
                        "step": idx + 1,
                        "op": "sync_cookies",
                        "cookieCount": names.len(),
                        "cookieNames": names,
                        "elapsedUs": step_start.elapsed().as_micros() as u64,
                    })
                }
                other => {
                    return Err(format!("step {}: unsupported Donut op '{other}'", idx + 1));
                }
            };
            receipts.push(receipt);
        }

        let final_snap = self.observe_over_ws(&mut ws, profile_id, 200)?;
        let summary = json!({
            "ok": true,
            "profileId": profile_id,
            "stepsCompleted": receipts.len(),
            "totalSteps": steps.len(),
            "elapsedMs": plan_start.elapsed().as_millis() as u64,
            "stepReceipts": receipts,
            "extracted": extracted,
            "finalObservation": final_snap.to_json(),
        });
        Ok((summary, synced_cookies))
    }
}

static GLOBAL_DONUT_ENGINE: OnceLock<DonutBrowserEngine> = OnceLock::new();

pub fn global_donut_engine() -> &'static DonutBrowserEngine {
    GLOBAL_DONUT_ENGINE.get_or_init(DonutBrowserEngine::new)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::sync::Arc;
    use std::thread;

    #[test]
    fn tor_profile_disables_https_first_so_http_onion_navigations_stay_http() {
        let tor = donut_disable_features("tor");
        assert!(
            tor.split(',').any(|f| f == "HttpsUpgrades"),
            "tor profile must disable HttpsUpgrades; got {tor}"
        );
        assert!(
            tor.split(',').any(|f| f == "HttpsFirstBalancedModeAutoEnable"),
            "tor profile must disable HttpsFirstBalancedModeAutoEnable; got {tor}"
        );
        assert!(tor.split(',').any(|f| f == "Translate"));
        assert!(tor.split(',').any(|f| f == "MediaRouter"));
        let persistent = donut_disable_features("persistent");
        assert!(
            !persistent.split(',').any(|f| f == "HttpsUpgrades"),
            "non-tor profiles keep Chromium HTTPS-First defaults; got {persistent}"
        );
        let stamp = donut_launch_stamp("tor");
        assert!(stamp.contains("HttpsUpgrades"));
        assert!(stamp.contains("socks5://"));
    }

    #[test]
    fn sha1_and_rfc6455_websocket_accept_match_standard_vectors() {
        let abc = sha1_digest(b"abc");
        let hex: String = abc.iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(hex, "a9993e364706816aba3e25717850c26c9cd0d89d");
        assert_eq!(
            compute_websocket_accept("dGhlIHNhbXBsZSBub25jZQ=="),
            "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
        );
    }

    #[test]
    fn parse_loopback_ws_url_rejects_external_hosts_and_bad_schemes() {
        assert!(parse_loopback_ws_url("ws://127.0.0.1:9222/devtools/page/1").is_ok());
        assert!(parse_loopback_ws_url("ws://localhost:9222/devtools/page/1").is_ok());
        assert!(parse_loopback_ws_url("ws://evil.example:9222/devtools/page/1").is_err());
        assert!(parse_loopback_ws_url("ws://192.168.1.5:9222/devtools/page/1").is_err());
        assert!(parse_loopback_ws_url("http://127.0.0.1:9222/devtools/page/1").is_err());
        assert!(parse_loopback_ws_url("ws://user@127.0.0.1:9222/devtools/page/1").is_err());
    }

    fn spawn_mock_cdp_ws_server() -> (String, Arc<Mutex<Vec<String>>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let log = Arc::new(Mutex::new(Vec::new()));
        let log_srv = Arc::clone(&log);

        thread::spawn(move || {
            let page_state = Arc::new(Mutex::new((
                "https://arxiv.org/search".to_string(),
                "Search arXiv".to_string(),
                "".to_string(),
            )));
            for conn in listener.incoming().flatten() {
                let mut stream = conn;
                let log_c = Arc::clone(&log_srv);
                let st = Arc::clone(&page_state);
                thread::spawn(move || {
                    let mut buf = [0u8; 2048];
                    let n = stream.read(&mut buf).unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let mut sec_key = String::new();
                    for line in req.lines() {
                        if let Some((k, v)) = line.split_once(':') {
                            if k.trim().eq_ignore_ascii_case("sec-websocket-key") {
                                sec_key = v.trim().to_string();
                            }
                        }
                    }
                    let accept = compute_websocket_accept(&sec_key);
                    let resp = format!(
                        "HTTP/1.1 101 Switching Protocols\r\n\
                         Upgrade: websocket\r\n\
                         Connection: Upgrade\r\n\
                         Sec-WebSocket-Accept: {accept}\r\n\r\n"
                    );
                    let _ = stream.write_all(resp.as_bytes());
                    let _ = stream.flush();

                    loop {
                        let mut hdr = [0u8; 2];
                        if stream.read_exact(&mut hdr).is_err() {
                            break;
                        }
                        let opcode = hdr[0] & 0x0F;
                        if opcode == 0x08 {
                            break;
                        }
                        let masked = (hdr[1] & 0x80) != 0;
                        let mut len = (hdr[1] & 0x7F) as usize;
                        if len == 126 {
                            let mut ext = [0u8; 2];
                            if stream.read_exact(&mut ext).is_err() {
                                break;
                            }
                            len = u16::from_be_bytes(ext) as usize;
                        } else if len == 127 {
                            let mut ext = [0u8; 8];
                            if stream.read_exact(&mut ext).is_err() {
                                break;
                            }
                            len = u64::from_be_bytes(ext) as usize;
                        }
                        let mut mask = [0u8; 4];
                        if masked && stream.read_exact(&mut mask).is_err() {
                            break;
                        }
                        let mut payload = vec![0u8; len];
                        if len > 0 && stream.read_exact(&mut payload).is_err() {
                            break;
                        }
                        if masked {
                            for (i, b) in payload.iter_mut().enumerate() {
                                *b ^= mask[i & 3];
                            }
                        }
                        let Ok(cmd) = serde_json::from_slice::<Value>(&payload) else {
                            break;
                        };
                        let id = cmd.get("id").and_then(Value::as_u64).unwrap_or(0);
                        let method = cmd.get("method").and_then(Value::as_str).unwrap_or("");
                        log_c.lock().unwrap().push(method.to_string());

                        let result = match method {
                            "Page.navigate" => {
                                let u = cmd
                                    .pointer("/params/url")
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .to_string();
                                let mut g = st.lock().unwrap();
                                g.0 = u;
                                g.1 = "Agent JIT Paper".to_string();
                                json!({ "frameId": "F1" })
                            }
                            "Network.getCookies" => {
                                json!({
                                    "cookies": [
                                        { "name": "SID", "value": "secret-cookie-value", "domain": ".google.com", "path": "/" }
                                    ]
                                })
                            }
                            "Input.dispatchKeyEvent" => json!({}),
                            "Runtime.evaluate" => {
                                let expr = cmd
                                    .pointer("/params/expression")
                                    .and_then(Value::as_str)
                                    .unwrap_or("");
                                if expr == "document.readyState" {
                                    json!({ "result": { "type": "string", "value": "complete" } })
                                } else if expr.contains("const CAP =") {
                                    let cid = expr
                                        .lines()
                                        .find(|l| l.contains("const CID ="))
                                        .and_then(|l| l.split('"').nth(1))
                                        .unwrap_or("d1");
                                    let g = st.lock().unwrap().clone();
                                    json!({
                                        "result": {
                                            "type": "object",
                                            "value": {
                                                "url": g.0,
                                                "title": g.1,
                                                "readyState": "complete",
                                                "textExcerpt": format!(
                                                    "Query result for {} token {}{}",
                                                    g.2, "sk-", "1234567890abcdefghijklmnop"
                                                ),
                                                "elements": [
                                                    {
                                                        "index": 0,
                                                        "domRef": format!("{cid}_0"),
                                                        "role": "textbox",
                                                        "tag": "input",
                                                        "type": "search",
                                                        "label": "Search query",
                                                        "value": g.2,
                                                        "selector": "#q",
                                                        "x": 20, "y": 40, "w": 240, "h": 32
                                                    },
                                                    {
                                                        "index": 1,
                                                        "domRef": format!("{cid}_1"),
                                                        "role": "button",
                                                        "tag": "button",
                                                        "type": "submit",
                                                        "label": "Run search",
                                                        "value": "",
                                                        "selector": "#go",
                                                        "x": 270, "y": 40, "w": 90, "h": 32
                                                    }
                                                ]
                                            }
                                        }
                                    })
                                } else if expr.contains("nextVal") {
                                    st.lock().unwrap().2 = "arXiv:2605.21470".to_string();
                                    json!({ "result": { "type": "object", "value": { "ok": true, "length": 16 } } })
                                } else if expr.contains("hit.click()") {
                                    json!({ "result": { "type": "object", "value": { "ok": true, "tag": "button" } } })
                                } else if expr.starts_with("Boolean(") {
                                    json!({ "result": { "type": "boolean", "value": true } })
                                } else {
                                    json!({ "result": { "type": "object", "value": { "ok": true, "value": "Extracted Title" } } })
                                }
                            }
                            _ => json!({}),
                        };

                        // Also emit an unprompted CDP event first to prove client skips async notifications!
                        let evt = json!({ "method": "Network.requestWillBeSent", "params": {} }).to_string();
                        for text in [evt, json!({ "id": id, "result": result }).to_string()] {
                            let bytes = text.as_bytes();
                            let mut frame = Vec::with_capacity(10 + bytes.len());
                            frame.push(0x81);
                            if bytes.len() < 126 {
                                frame.push(bytes.len() as u8);
                            } else {
                                frame.push(126);
                                frame.extend_from_slice(&(bytes.len() as u16).to_be_bytes());
                            }
                            frame.extend_from_slice(bytes);
                            let _ = stream.write_all(&frame);
                        }
                        let _ = stream.flush();
                    }
                });
            }
        });

        (format!("ws://127.0.0.1:{port}/devtools/page/mock1"), log)
    }

    #[test]
    fn donut_cdp_observe_and_multi_step_jit_act_execute_with_redaction_and_stale_token_guard() {
        let (ws_url, log) = spawn_mock_cdp_ws_server();
        let engine = DonutBrowserEngine::new();

        let snap0 = engine
            .observe("research", None, true, None, &json!({ "wsUrl": ws_url }))
            .unwrap();
        let snap1 = engine
            .observe("research", None, true, None, &json!({ "wsUrl": ws_url }))
            .unwrap();
        assert_ne!(snap0.capture_id, snap1.capture_id);
        assert_eq!(
            snap0.dom_hash, snap1.dom_hash,
            "dom_hash must stay invariant across consecutive observations of an unchanged DOM"
        );
        assert_eq!(snap1.profile_id, "research");
        assert_eq!(snap1.elements.len(), 2);
        assert!(!snap1.text_excerpt.contains(&format!("{}{}", "sk-", "1234567890")));
        assert!(snap1.ax_text.contains("textbox \"Search query\""));

        let q_tok = format!("{}:0", snap1.capture_id);
        let btn_tok = format!("{}:1", snap1.capture_id);

        let (summary, cookies) = engine
            .act(
                "research",
                None,
                true,
                None,
                &json!({
                    "wsUrl": ws_url,
                    "steps": [
                        { "op": "fill", "token": q_tok, "text": "arXiv:2605.21470" },
                        { "op": "click", "token": btn_tok },
                        { "op": "wait_text", "text": "arXiv:2605.21470", "timeoutMs": 500 },
                        { "op": "extract", "selector": "#q", "attribute": "value", "as": "queryValue" },
                        { "op": "sync_cookies" }
                    ]
                }),
            )
            .unwrap();

        assert_eq!(summary["ok"], true);
        assert_eq!(summary["stepsCompleted"], 5);
        assert_eq!(summary["extracted"][0]["key"], "queryValue");
        assert_eq!(summary["stepReceipts"][4]["cookieNames"][0], "SID");
        assert!(
            !summary.to_string().contains("secret-cookie-value"),
            "act receipt must never leak raw cookie values to LLM context"
        );
        let synced = cookies.unwrap();
        assert_eq!(synced.len(), 1);
        assert!(
            synced[0].get("value").is_none(),
            "persisted cookie records must strip raw cookie secret values"
        );
        assert!(!log.lock().unwrap().is_empty());

        // Stale token from snap1 after act's finalObservation created a newer snapshot must fail closed!
        let stale = engine.act(
            "research",
            None,
            true,
            None,
            &json!({
                "wsUrl": ws_url,
                "steps": [{ "op": "click", "token": format!("{}:1", snap1.capture_id) }]
            }),
        );
        assert!(stale.unwrap_err().contains("stale_capture_id"));
    }

    #[test]
    fn http_loopback_json_frames_by_content_length_when_chromium_keeps_socket_open() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut req = [0u8; 512];
            let _ = stream.read(&mut req);
            let body = format!(
                r#"[{{"type":"page","webSocketDebuggerUrl":"ws://127.0.0.1:{port}/devtools/page/p1"}}]"#
            );
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                body.len(),
                body
            );
            stream.write_all(resp.as_bytes()).unwrap();
            stream.flush().unwrap();
            // Hold socket open longer than read_timeout (simulating Chromium net::HttpServer)
            thread::sleep(Duration::from_secs(6));
        });
        let t0 = Instant::now();
        let ws = resolve_page_ws_from_port(port).unwrap();
        assert!(ws.ends_with("/devtools/page/p1"));
        assert!(
            t0.elapsed() < Duration::from_millis(500),
            "Content-Length framing should finish immediately without waiting for TCP FIN"
        );
    }
}
