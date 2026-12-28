use crate::cache::apply_anthropic_cache;
use crate::config::{auth_header, find_route, resolve_key, Config};
use crate::guard::{
    drop_request_header, drop_response_header, is_host_allowed, is_origin_allowed, safe_subpath,
};
use arc_validators::security::{constant_time_eq, generate_random_hex_token};
use serde_json::{json, Value};
use std::fs;
use std::io::{Read, Write};
use std::net::{IpAddr, SocketAddr, TcpListener, TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread;
use std::time::Duration;

const MAX_HEADER_BYTES: usize = 64 * 1024;
const MAX_BODY_BYTES: usize = 64 * 1024 * 1024;
const CONNECT_TIMEOUT_SECS: u64 = 10;
const UPSTREAM_IO_TIMEOUT_SECS: u64 = 240;

fn sig_store() -> &'static std::sync::Mutex<crate::sigs::SigStore> {
    static STORE: std::sync::OnceLock<std::sync::Mutex<crate::sigs::SigStore>> =
        std::sync::OnceLock::new();
    STORE.get_or_init(|| std::sync::Mutex::new(crate::sigs::SigStore::new(None)))
}

fn vertex_auth() -> &'static std::sync::Mutex<crate::vertex::VertexAuth> {
    static AUTH: std::sync::OnceLock<std::sync::Mutex<crate::vertex::VertexAuth>> =
        std::sync::OnceLock::new();
    AUTH.get_or_init(|| std::sync::Mutex::new(crate::vertex::VertexAuth::new()))
}

fn roam_relay() -> &'static std::sync::Mutex<crate::roam_relay::RoamRelayState> {
    static RELAY: std::sync::OnceLock<std::sync::Mutex<crate::roam_relay::RoamRelayState>> =
        std::sync::OnceLock::new();
    RELAY.get_or_init(|| std::sync::Mutex::new(crate::roam_relay::RoamRelayState::new()))
}

fn now_epoch_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn parse_principal(val: &Value, default_id: &str) -> crate::roam_relay::ChannelPrincipal {
    let kind = val.get("kind").and_then(Value::as_str).unwrap_or("relay_user");
    let id = val
        .get("id")
        .or_else(|| val.get("userId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(default_id)
        .to_string();
    if kind.eq_ignore_ascii_case("admission") {
        crate::roam_relay::ChannelPrincipal::Admission(id)
    } else {
        crate::roam_relay::ChannelPrincipal::RelayUser(id)
    }
}

fn snapshot_json(relay: &crate::roam_relay::RoamRelayState) -> Value {
    let snap = relay.compute_access_snapshot();
    let scrub = |s: &str| arc_validators::security::redact_secrets(s).0;
    let users: Vec<String> = snap.users.iter().map(|u| scrub(u)).collect();
    let admissions: Vec<String> = snap.admissions.iter().map(|a| scrub(a)).collect();
    let forwards: Vec<Value> = relay
        .list_forwards()
        .into_iter()
        .map(|f| {
            json!({
                "port": f.port,
                "label": scrub(&f.label),
                "visibility": match f.visibility {
                    crate::roam_relay::ForwardVisibility::Private => "private",
                    crate::roam_relay::ForwardVisibility::Public => "public",
                },
            })
        })
        .collect();
    json!({
        "ok": true,
        "revision": snap.revision,
        "ackedRevision": snap.acked_revision,
        "needsRetry": relay.needs_retry(),
        "users": users,
        "admissions": admissions,
        "forwards": forwards,
    })
}

/// Public invite endpoints: GET preview (side-effect-free) and POST redeem (single-use secret).
fn handle_roam_public_route(
    method: &str,
    path_part: &str,
    body: &[u8],
    relay: &mut crate::roam_relay::RoamRelayState,
    now_ms: u64,
) -> Option<(u16, &'static str, String)> {
    let token = path_part.strip_prefix("/_arc-roam/invite/")?;
    if token.is_empty() || token.contains('/') {
        return Some((
            404,
            "Not Found",
            json!({ "error": "invalid_or_expired_invite" }).to_string(),
        ));
    }
    if method.eq_ignore_ascii_case("GET") {
        return match relay.preview_invite_get(token, now_ms) {
            Some((workspace_id, role)) => Some((
                200,
                "OK",
                json!({
                    "ok": true,
                    "preview": true,
                    "consumed": false,
                    "workspaceId": workspace_id,
                    "role": role,
                    "zeroCookies": true,
                })
                .to_string(),
            )),
            None => Some((
                404,
                "Not Found",
                json!({ "error": "invalid_or_expired_invite" }).to_string(),
            )),
        };
    }
    if method.eq_ignore_ascii_case("POST") {
        let parsed: Value = serde_json::from_slice(body).unwrap_or_else(|_| json!({}));
        let principal = parse_principal(&parsed, "invitee");
        return match relay.redeem_invite_post(token, principal, now_ms) {
            Ok(channel_token) => Some((
                200,
                "OK",
                json!({
                    "ok": true,
                    "consumed": true,
                    "token": channel_token,
                    "zeroCookies": true,
                    "offlineRevocable": true,
                })
                .to_string(),
            )),
            Err(_) => Some((
                404,
                "Not Found",
                json!({ "error": "invalid_or_expired_invite" }).to_string(),
            )),
        };
    }
    Some((
        405,
        "Method Not Allowed",
        json!({ "error": "method not allowed" }).to_string(),
    ))
}

/// Authenticated Roam relay endpoints under `/_arc-roam/*`.
fn handle_roam_authed_route(
    method: &str,
    path_part: &str,
    body: &[u8],
    relay: &mut crate::roam_relay::RoamRelayState,
    now_ms: u64,
) -> Option<(u16, &'static str, String)> {
    match path_part {
        "/_arc-roam/snapshot" => {
            if !method.eq_ignore_ascii_case("GET") {
                return Some((405, "Method Not Allowed", json!({ "error": "method not allowed" }).to_string()));
            }
            Some((200, "OK", snapshot_json(relay).to_string()))
        }
        "/_arc-roam/forward" => {
            if !method.eq_ignore_ascii_case("POST") {
                return Some((405, "Method Not Allowed", json!({ "error": "method not allowed" }).to_string()));
            }
            let Ok(parsed) = serde_json::from_slice::<Value>(body) else {
                return Some((400, "Bad Request", json!({ "error": "invalid_json" }).to_string()));
            };
            let Some(port_u64) = parsed.get("port").and_then(Value::as_u64) else {
                return Some((400, "Bad Request", json!({ "error": "port_required" }).to_string()));
            };
            let Ok(port) = u16::try_from(port_u64) else {
                return Some((400, "Bad Request", json!({ "error": "invalid_port" }).to_string()));
            };
            let label = parsed.get("label").and_then(Value::as_str).unwrap_or("forward");
            let host = parsed.get("host").and_then(Value::as_str).unwrap_or("127.0.0.1");
            let visibility = match parsed.get("visibility").and_then(Value::as_str) {
                Some(v) if v.eq_ignore_ascii_case("public") => Some(crate::roam_relay::ForwardVisibility::Public),
                Some(v) if v.eq_ignore_ascii_case("private") => Some(crate::roam_relay::ForwardVisibility::Private),
                _ => None,
            };
            match relay.register_forward_target(host, port, label, visibility) {
                Ok(fwd) => Some((
                    200,
                    "OK",
                    json!({
                        "ok": true,
                        "port": fwd.port,
                        "label": fwd.label,
                        "visibility": match fwd.visibility {
                            crate::roam_relay::ForwardVisibility::Private => "private",
                            crate::roam_relay::ForwardVisibility::Public => "public",
                        },
                    })
                    .to_string(),
                )),
                Err(err) => Some((403, "Forbidden", json!({ "error": err }).to_string())),
            }
        }
        "/_arc-roam/revoke" => {
            if !method.eq_ignore_ascii_case("POST") {
                return Some((405, "Method Not Allowed", json!({ "error": "method not allowed" }).to_string()));
            }
            let Ok(parsed) = serde_json::from_slice::<Value>(body) else {
                return Some((400, "Bad Request", json!({ "error": "invalid_json" }).to_string()));
            };
            let principal = parse_principal(&parsed, "");
            match &principal {
                crate::roam_relay::ChannelPrincipal::RelayUser(id)
                | crate::roam_relay::ChannelPrincipal::Admission(id)
                    if id.is_empty() =>
                {
                    return Some((400, "Bad Request", json!({ "error": "principal_id_required" }).to_string()));
                }
                _ => {}
            }
            relay.revoke_principal(&principal);
            Some((
                200,
                "OK",
                json!({
                    "ok": true,
                    "revoked": true,
                    "offlineEffective": true,
                    "snapshot": snapshot_json(relay),
                })
                .to_string(),
            ))
        }
        "/_arc-roam/pair" => {
            if method.eq_ignore_ascii_case("GET") {
                let snap = relay.compute_access_snapshot();
                return Some((
                    200,
                    "OK",
                    json!({
                        "ok": true,
                        "zeroCookies": true,
                        "offlineRevocable": true,
                        "revision": snap.revision,
                        "ackedRevision": snap.acked_revision,
                        "needsRetry": relay.needs_retry(),
                        "activeUsers": snap.users.len(),
                        "activeAdmissions": snap.admissions.len(),
                    })
                    .to_string(),
                ));
            }
            if method.eq_ignore_ascii_case("POST") {
                let parsed: Value = serde_json::from_slice(body).unwrap_or_else(|_| json!({}));
                let inv_id = parsed
                    .get("id")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("pair-{now_ms}"));
                let workspace_id = parsed.get("workspaceId").and_then(Value::as_str).unwrap_or("default");
                let role = parsed.get("role").and_then(Value::as_str).unwrap_or("Participant");
                let max_uses = parsed.get("maxUses").and_then(Value::as_u64).unwrap_or(1).clamp(1, 100) as u32;
                let ttl_ms = parsed.get("ttlMs").and_then(Value::as_u64).unwrap_or(600_000).clamp(10_000, 86_400_000);
                let expires_at_ms = now_ms.saturating_add(ttl_ms);
                return match relay.create_pairing(&inv_id, workspace_id, role, max_uses, expires_at_ms) {
                    Ok(meta) => Some((
                        200,
                        "OK",
                        json!({
                            "ok": true,
                            "invitePath": meta.invite_path,
                            "workspaceId": meta.workspace_id,
                            "role": meta.role,
                            "channelHmac": meta.channel_hmac,
                            "expiresAtMs": meta.expires_at_ms,
                            "zeroCookies": meta.zero_cookies,
                            "offlineRevocable": meta.offline_revocable,
                        })
                        .to_string(),
                    )),
                    Err(err) => Some((500, "Internal Server Error", json!({ "error": err }).to_string())),
                };
            }
            Some((405, "Method Not Allowed", json!({ "error": "method not allowed" }).to_string()))
        }
        _ => None,
    }
}

pub fn load_or_create_gateway_token(home: &Path) -> Result<String, String> {
    let token_path = home.join(".gateway-token");
    if let Ok(raw) = fs::read_to_string(&token_path) {
        let trimmed = raw.trim();
        if !trimmed.is_empty() && !trimmed.bytes().any(|b| b < 0x20 || b == 0x7f) {
            return Ok(trimmed.to_string());
        }
    }
    fs::create_dir_all(home).map_err(|e| format!("failed to create gateway home: {e}"))?;
    let tok = generate_random_hex_token().map_err(|_| "failed to generate gateway token".to_string())?;
    static TOK_SEQ: AtomicU64 = AtomicU64::new(0);
    let seq = TOK_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = home.join(format!(".gateway-token.{}.{seq}.tmp", std::process::id()));
    fs::write(&tmp, format!("{tok}\n"))
        .map_err(|e| format!("failed writing gateway token: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    if let Err(e) = fs::rename(&tmp, &token_path) {
        let _ = fs::remove_file(&tmp);
        if let Ok(raw) = fs::read_to_string(&token_path) {
            let trimmed = raw.trim();
            if !trimmed.is_empty() {
                return Ok(trimmed.to_string());
            }
        }
        return Err(format!("failed persisting gateway token: {e}"));
    }
    Ok(tok)
}

/// Verify `X-Arc-Gateway-Token` or `Authorization: Bearer <token>` against `.gateway-token`.
/// Returns `Ok(used_bearer_auth)` when authenticated, `Err(())` otherwise.
fn verify_gateway_auth(headers: &[(String, String)], expected_token: &str) -> Result<bool, ()> {
    if expected_token.is_empty() {
        return Err(());
    }
    for (k, v) in headers {
        if k.eq_ignore_ascii_case("x-arc-gateway-token") {
            let candidate = v.trim();
            if constant_time_eq(candidate.as_bytes(), expected_token.as_bytes()) {
                return Ok(false);
            }
            return Err(());
        }
    }
    for (k, v) in headers {
        if k.eq_ignore_ascii_case("authorization") {
            let trimmed = v.trim();
            if trimmed.len() > 7
                && trimmed
                    .as_bytes()
                    .get(..7)
                    .map(|p| p.eq_ignore_ascii_case(b"bearer "))
                    .unwrap_or(false)
            {
                let candidate = trimmed[7..].trim();
                if constant_time_eq(candidate.as_bytes(), expected_token.as_bytes()) {
                    return Ok(true);
                }
            }
            return Err(());
        }
    }
    Err(())
}

fn effective_config(base_cfg: &Config, home: &Path) -> Config {
    if !home.join("gateway.json").exists() {
        return base_cfg.clone();
    }
    let mut disk = crate::config::load_config(home);
    disk.port = base_cfg.port;
    if disk.routes.is_empty() && !base_cfg.routes.is_empty() {
        disk.routes = base_cfg.routes.clone();
    }
    disk
}

fn connect_http_upstream(host: &str, port: u16, timeout: Duration) -> Result<TcpStream, String> {
    if host.is_empty() {
        return Err("empty upstream host".to_string());
    }
    // Literal IPv4 or IPv6 address: allow explicit loopback or public IP only (block link-local metadata / unspecified / private SSRF).
    if let Ok(ip) = host.parse::<IpAddr>() {
        if !ip.is_loopback() && !crate::tls::ip_allowed(ip) {
            return Err(format!("upstream literal IP {ip} is a disallowed address"));
        }
        let addr = SocketAddr::new(ip, port);
        let s = TcpStream::connect_timeout(&addr, timeout)
            .map_err(|e| format!("upstream connection failed: {e}"))?;
        let _ = s.set_read_timeout(Some(timeout));
        let _ = s.set_write_timeout(Some(timeout));
        return Ok(s);
    }

    // DNS hostname: resolve via system resolver, enforce SSRF/DNS-rebind guard on non-localhost
    // hostnames, and NEVER fall back to 127.0.0.1:<port> on resolution failure!
    let is_explicit_localhost = host.eq_ignore_ascii_case("localhost");
    let addrs: Vec<SocketAddr> = (host, port)
        .to_socket_addrs()
        .map_err(|e| format!("DNS resolution failed for {host}:{port}: {e}"))?
        .collect();
    if addrs.is_empty() {
        return Err(format!("no socket addresses resolved for {host}:{port}"));
    }
    let mut last_err = format!("no reachable upstream address for {host}:{port}");
    for addr in addrs {
        if !is_explicit_localhost && !crate::tls::ip_allowed(addr.ip()) {
            last_err = format!("hostname {host} resolved to disallowed address {}", addr.ip());
            continue;
        }
        match TcpStream::connect_timeout(&addr, timeout) {
            Ok(s) => {
                let _ = s.set_read_timeout(Some(timeout));
                let _ = s.set_write_timeout(Some(timeout));
                return Ok(s);
            }
            Err(e) => {
                last_err = format!("upstream connection failed for {host}:{port}: {e}");
            }
        }
    }
    Err(last_err)
}

pub fn serve(cfg: Config, home: PathBuf) -> Result<(), String> {
    let _ = load_or_create_gateway_token(&home)?;
    let addr = format!("127.0.0.1:{}", cfg.port);
    let listener = TcpListener::bind(&addr).map_err(|e| format!("failed to bind {}: {}", addr, e))?;
    serve_on(listener, cfg, home)
}

pub fn serve_on(listener: TcpListener, cfg: Config, home: PathBuf) -> Result<(), String> {
    let _ = load_or_create_gateway_token(&home)?;
    for incoming in listener.incoming() {
        match incoming {
            Ok(stream) => {
                let cfg_clone = cfg.clone();
                let home_clone = home.clone();
                if thread::Builder::new()
                    .spawn(move || {
                        handle_connection(stream, &cfg_clone, &home_clone);
                    })
                    .is_err()
                {
                    continue;
                }
            }
            Err(_) => {
                thread::sleep(Duration::from_millis(10));
                continue;
            }
        }
    }
    Ok(())
}

fn send_json_response(stream: &mut TcpStream, status: u16, reason: &str, body_bytes: &[u8]) {
    let header = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        status,
        reason,
        body_bytes.len()
    );
    let _ = stream.write_all(header.as_bytes());
    let _ = stream.write_all(body_bytes);
    let _ = stream.flush();
}

fn send_json_response_no_store(stream: &mut TcpStream, status: u16, reason: &str, body_bytes: &[u8]) {
    let header = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: application/json\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        status,
        reason,
        body_bytes.len()
    );
    let _ = stream.write_all(header.as_bytes());
    let _ = stream.write_all(body_bytes);
    let _ = stream.flush();
}

fn send_error_json(stream: &mut TcpStream, status: u16, reason: &str, msg: &str) {
    let payload = json!({ "error": msg }).to_string();
    send_json_response(stream, status, reason, payload.as_bytes());
}

fn send_html_response(stream: &mut TcpStream, status: u16, reason: &str, body_bytes: &[u8]) {
    let header = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        status,
        reason,
        body_bytes.len()
    );
    let _ = stream.write_all(header.as_bytes());
    let _ = stream.write_all(body_bytes);
    let _ = stream.flush();
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n").map(|pos| pos + 4)
}

fn decode_chunked_body(input: &[u8]) -> Result<Vec<u8>, ()> {
    let mut out = Vec::new();
    let mut pos = 0usize;
    loop {
        let line_end = input
            .get(pos..)
            .and_then(|rest| rest.windows(2).position(|w| w == b"\r\n"))
            .map(|rel| pos + rel)
            .ok_or(())?;
        let line = std::str::from_utf8(&input[pos..line_end]).map_err(|_| ())?;
        let size_text = line.split(';').next().unwrap_or("").trim();
        let size = usize::from_str_radix(size_text, 16).map_err(|_| ())?;
        pos = line_end + 2;
        if size == 0 {
            return Ok(out);
        }
        if pos.checked_add(size).map_or(true, |end| end > input.len()) {
            return Err(());
        }
        out.extend_from_slice(&input[pos..pos + size]);
        pos += size;
        if input.get(pos..pos + 2) != Some(b"\r\n") {
            return Err(());
        }
        pos += 2;
    }
}

fn parse_target_url(target: &str) -> Result<(bool, String, u16, String), &'static str> {
    let trimmed = target.trim();
    if trimmed.bytes().any(|b| b <= 0x20 || b == 0x7f) {
        return Err("invalid");
    }
    let lower = trimmed.to_ascii_lowercase();
    let (is_https, rest) = if lower.starts_with("http://") {
        (false, &trimmed[7..])
    } else if lower.starts_with("https://") {
        (true, &trimmed[8..])
    } else {
        return Err("invalid");
    };
    let default_port: u16 = if is_https { 443 } else { 80 };

    let (authority, base_path) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, ""),
    };

    if authority.is_empty()
        || authority.contains('@')
        || authority.contains('?')
        || authority.contains('#')
        || base_path.bytes().any(|b| b <= 0x20 || b == 0x7f)
    {
        return Err("invalid");
    }

    let (host, port) = if let Some(rest_after_bracket) = authority.strip_prefix('[') {
        let Some(end) = rest_after_bracket.find(']') else {
            return Err("invalid");
        };
        let host = &rest_after_bracket[..end];
        let after = &rest_after_bracket[end + 1..];
        let port = if after.is_empty() {
            default_port
        } else if let Some(port_part) = after.strip_prefix(':') {
            match port_part.parse::<u16>() {
                Ok(port) if port > 0 => port,
                _ => return Err("invalid"),
            }
        } else {
            return Err("invalid");
        };
        (host.to_string(), port)
    } else if let Some(colon_idx) = authority.rfind(':') {
        let host_part = &authority[..colon_idx];
        let port_part = &authority[colon_idx + 1..];
        if host_part.is_empty() || host_part.contains(':') {
            return Err("invalid");
        }
        let port = match port_part.parse::<u16>() {
            Ok(port) if port > 0 => port,
            _ => return Err("invalid"),
        };
        (host_part.to_string(), port)
    } else {
        (authority.to_string(), default_port)
    };

    if host.is_empty() || host.bytes().any(|b| b <= 0x20 || b == 0x7f) {
        return Err("invalid");
    }

    Ok((is_https, host, port, base_path.to_string()))
}

pub fn handle_connection(mut stream: TcpStream, cfg: &Config, home: &Path) {
    let client_read_timeout = Some(Duration::from_secs(CONNECT_TIMEOUT_SECS));
    let client_write_timeout = Some(Duration::from_secs(UPSTREAM_IO_TIMEOUT_SECS));
    let _ = stream.set_read_timeout(client_read_timeout);
    let _ = stream.set_write_timeout(client_write_timeout);

    let mut buf: Vec<u8> = Vec::with_capacity(4096);
    let mut tmp = [0u8; 2048];
    let header_end = loop {
        if let Some(pos) = find_header_end(&buf) {
            if pos > MAX_HEADER_BYTES {
                send_error_json(&mut stream, 400, "Bad Request", "headers too large");
                return;
            }
            break pos;
        }
        if buf.len() >= MAX_HEADER_BYTES {
            send_error_json(&mut stream, 400, "Bad Request", "headers too large");
            return;
        }
        match stream.read(&mut tmp) {
            Ok(0) => {
                send_error_json(&mut stream, 400, "Bad Request", "incomplete headers");
                return;
            }
            Ok(n) => buf.extend_from_slice(&tmp[..n]),
            Err(_) => {
                send_error_json(&mut stream, 400, "Bad Request", "read error");
                return;
            }
        }
    };

    let header_bytes = &buf[..header_end];
    let header_str = match std::str::from_utf8(header_bytes) {
        Ok(s) => s,
        Err(_) => {
            send_error_json(&mut stream, 400, "Bad Request", "invalid utf8 headers");
            return;
        }
    };

    let mut lines = header_str.split("\r\n");
    let request_line = match lines.next() {
        Some(l) if !l.is_empty() => l,
        _ => {
            send_error_json(&mut stream, 400, "Bad Request", "missing request line");
            return;
        }
    };

    let mut req_parts = request_line.split(' ');
    let method = match req_parts.next() {
        Some(m) if !m.is_empty() => m.to_string(),
        _ => {
            send_error_json(&mut stream, 400, "Bad Request", "missing method");
            return;
        }
    };
    let raw_target = match req_parts.next() {
        Some(t) if t.starts_with('/') && !t.bytes().any(|b| b <= 0x20 || b == 0x7f) => t.to_string(),
        _ => {
            send_error_json(&mut stream, 400, "Bad Request", "invalid target");
            return;
        }
    };
    let version = match req_parts.next() {
        Some(v) if matches!(v, "HTTP/1.1" | "HTTP/1.0") => v,
        _ => {
            send_error_json(&mut stream, 400, "Bad Request", "invalid http version");
            return;
        }
    };
    let _ = version;
    if req_parts.next().is_some()
        || request_line.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        send_error_json(&mut stream, 400, "Bad Request", "invalid request line");
        return;
    }

    let mut headers: Vec<(String, String)> = Vec::new();
    let mut host_val: Option<String> = None;
    let mut origin_val: Option<String> = None;
    let mut content_length: Option<usize> = None;
    let mut seen_transfer_encoding = false;

    for line in lines {
        if line.is_empty() {
            break;
        }
        if line.starts_with(' ')
            || line.starts_with('\t')
            || line.bytes().any(|b| b < 0x20 || b == 0x7f)
        {
            send_error_json(&mut stream, 400, "Bad Request", "invalid header line");
            return;
        }
        let Some((name, val)) = line.split_once(':') else {
            send_error_json(&mut stream, 400, "Bad Request", "malformed header");
            return;
        };
        let k = name.to_string();
        if k.is_empty()
            || !k.bytes().all(|b| {
                b.is_ascii_alphanumeric()
                    || matches!(
                        b,
                        b'!' | b'#'
                            | b'$'
                            | b'%'
                            | b'&'
                            | b'\''
                            | b'*'
                            | b'+'
                            | b'-'
                            | b'.'
                            | b'^'
                            | b'_'
                            | b'`'
                            | b'|'
                            | b'~'
                    )
            })
        {
            send_error_json(&mut stream, 400, "Bad Request", "invalid header name");
            return;
        }
        let v = val.trim().to_string();
        if k.eq_ignore_ascii_case("host") {
            if host_val.is_some() {
                send_error_json(&mut stream, 400, "Bad Request", "duplicate host");
                return;
            }
            host_val = Some(v.clone());
        } else if k.eq_ignore_ascii_case("origin") {
            if origin_val.is_some() {
                send_error_json(&mut stream, 400, "Bad Request", "duplicate origin");
                return;
            }
            origin_val = Some(v.clone());
        } else if k.eq_ignore_ascii_case("content-length") {
            if content_length.is_some() {
                send_error_json(&mut stream, 400, "Bad Request", "duplicate content-length");
                return;
            }
            match v.parse::<usize>() {
                Ok(len) => content_length = Some(len),
                Err(_) => {
                    send_error_json(&mut stream, 400, "Bad Request", "invalid content-length");
                    return;
                }
            }
        } else if k.eq_ignore_ascii_case("transfer-encoding") {
            seen_transfer_encoding = true;
        }
        headers.push((k, v));
    }
    if seen_transfer_encoding {
        send_error_json(&mut stream, 400, "Bad Request", "transfer-encoding is not supported");
        return;
    }

    let host_ok = host_val
        .as_deref()
        .map(|h| is_host_allowed(h, cfg.port))
        .unwrap_or(false);
    let origin_ok = match origin_val.as_deref() {
        None => true,
        Some(origin) => !origin.is_empty() && is_origin_allowed(origin, cfg.port),
    };

    if !host_ok || !origin_ok {
        send_error_json(&mut stream, 403, "Forbidden", "forbidden host or origin");
        return;
    }

    let body_len = content_length.unwrap_or(0);
    if body_len > MAX_BODY_BYTES {
        send_error_json(&mut stream, 413, "Payload Too Large", "body too large");
        return;
    }

    let mut body = Vec::with_capacity(body_len.min(64 * 1024));
    let leftover = &buf[header_end..];
    let take_from_buf = leftover.len().min(body_len);
    body.extend_from_slice(&leftover[..take_from_buf]);

    while body.len() < body_len {
        let rem = body_len - body.len();
        let to_read = rem.min(tmp.len());
        match stream.read(&mut tmp[..to_read]) {
            Ok(0) => {
                send_error_json(&mut stream, 400, "Bad Request", "unexpected eof reading body");
                return;
            }
            Ok(n) => body.extend_from_slice(&tmp[..n]),
            Err(_) => {
                send_error_json(&mut stream, 400, "Bad Request", "error reading body");
                return;
            }
        }
    }

    let (path_part, query_part) = match raw_target.find('?') {
        Some(idx) => (&raw_target[..idx], &raw_target[idx..]),
        None => (raw_target.as_str(), ""),
    };

    if !safe_subpath(path_part) {
        send_error_json(&mut stream, 400, "Bad Request", "invalid path");
        return;
    }

    let live_cfg = effective_config(cfg, home);
    let cfg = &live_cfg;

    if matches!(path_part, "/" | "/settings" | "/ui") && method.eq_ignore_ascii_case("GET") {
        let key_refs = crate::settings::sorted_key_refs(cfg);
        let html = crate::settings::render_html(cfg.port, &key_refs);
        send_html_response(&mut stream, 200, "OK", html.as_bytes());
        return;
    }

    if method.eq_ignore_ascii_case("GET") && path_part == "/health" {
        let mut payload = crate::health::build_health_json(cfg);
        let stamped = json!({
            "version": "1.0.0",
            "name": "arc-gateway-rs"
        });
        if let (Some(dst), Some(src)) = (payload.as_object_mut(), stamped.as_object()) {
            for (k, v) in src {
                dst.insert(k.clone(), v.clone());
            }
        }
        let health = payload.to_string();
        send_json_response(&mut stream, 200, "OK", health.as_bytes());
        return;
    }

    if path_part.starts_with("/_arc-roam/invite/") {
        let roam_resp = {
            let mut relay = roam_relay().lock().unwrap_or_else(|e| e.into_inner());
            handle_roam_public_route(&method, path_part, &body, &mut relay, now_epoch_ms())
        };
        if let Some((status, reason, payload)) = roam_resp {
            send_json_response_no_store(&mut stream, status, reason, payload.as_bytes());
            return;
        }
    }

    // Enforce .gateway-token authentication across /api/config, /cammut/*, and all proxy routes.
    let expected_token = match load_or_create_gateway_token(home) {
        Ok(tok) => tok,
        Err(_) => {
            send_error_json(&mut stream, 500, "Internal Server Error", "gateway token unavailable");
            return;
        }
    };
    let used_bearer_gateway_token = match verify_gateway_auth(&headers, &expected_token) {
        Ok(used_bearer) => used_bearer,
        Err(()) => {
            send_error_json(&mut stream, 401, "Unauthorized", "gateway token required");
            return;
        }
    };

    // Handle GET/POST /api/config strictly BEFORE any proxy route fallback.
    if path_part == "/api/config" {
        if method.eq_ignore_ascii_case("GET") {
            let key_refs = crate::settings::sorted_key_refs(cfg);
            let payload = crate::settings::config_json(cfg, &key_refs, home).to_string();
            send_json_response(&mut stream, 200, "OK", payload.as_bytes());
        } else if method.eq_ignore_ascii_case("POST") {
            match crate::settings::save_config_update(home, cfg, &body) {
                Ok(updated) => {
                    let payload = json!({
                        "ok": true,
                        "saved": true,
                        "defaultReasoningEffort": updated.default_reasoning_effort,
                        "forceReasoningEffort": updated.force_reasoning_effort,
                        "temperature": updated.temperature,
                        "maxTokens": updated.max_tokens,
                    })
                    .to_string();
                    send_json_response(&mut stream, 200, "OK", payload.as_bytes());
                }
                Err((413, msg)) => send_error_json(&mut stream, 413, "Payload Too Large", &msg),
                Err((400, msg)) => send_error_json(&mut stream, 400, "Bad Request", &msg),
                Err((_, msg)) => send_error_json(&mut stream, 500, "Internal Server Error", &msg),
            }
        } else {
            send_error_json(&mut stream, 405, "Method Not Allowed", "method not allowed");
        }
        return;
    }

    if path_part.starts_with("/_arc-roam/") {
        let roam_resp = {
            let mut relay = roam_relay().lock().unwrap_or_else(|e| e.into_inner());
            handle_roam_authed_route(&method, path_part, &body, &mut relay, now_epoch_ms())
        };
        if let Some((status, reason, payload)) = roam_resp {
            if path_part == "/_arc-roam/pair" {
                send_json_response_no_store(&mut stream, status, reason, payload.as_bytes());
            } else {
                send_json_response(&mut stream, status, reason, payload.as_bytes());
            }
            return;
        }
        send_error_json(&mut stream, 404, "Not Found", "unknown roam relay endpoint");
        return;
    }

    let forwarded_headers: Vec<(String, String)> = headers
        .iter()
        .filter(|(k, _)| {
            !k.eq_ignore_ascii_case("x-arc-gateway-token")
                && !(used_bearer_gateway_token && k.eq_ignore_ascii_case("authorization"))
        })
        .cloned()
        .collect();

    if let Some(subpath) = crate::cammut::cammut_subpath(path_part) {
        match crate::cammut::forward_with_failover_auth(
            &cfg.cammut_upstreams,
            &method,
            &subpath,
            query_part,
            &forwarded_headers,
            &body,
            Duration::from_secs(UPSTREAM_IO_TIMEOUT_SECS),
            |upstream| crate::config::cammut_auth_for(cfg, home, upstream),
        ) {
            Ok(resp) => {
                let mut out = format!("HTTP/1.1 {} {}\r\n", resp.status, resp.reason);
                for (k, v) in &resp.headers {
                    out.push_str(&format!("{}: {}\r\n", k, v));
                }
                out.push_str(&format!(
                    "Content-Length: {}\r\nConnection: close\r\n\r\n",
                    resp.body.len()
                ));
                let _ = stream.write_all(out.as_bytes());
                let _ = stream.write_all(&resp.body);
                let _ = stream.flush();
            }
            Err(_) => {
                send_error_json(&mut stream, 502, "Bad Gateway", "Cammut is not reachable");
            }
        }
        return;
    }

    if cfg.routes.is_empty() {
        send_error_json(&mut stream, 404, "Not Found", "no route");
        return;
    }

    let Some((route, remainder)) = find_route(cfg, path_part) else {
        send_error_json(&mut stream, 404, "Not Found", "no route");
        return;
    };

    if !safe_subpath(path_part) || !safe_subpath(remainder) {
        send_error_json(&mut stream, 400, "Bad Request", "invalid path");
        return;
    }

    let (is_https, authority, target_port, base_path) = match parse_target_url(&route.target) {
        Ok(v) => v,
        Err("https") => {
            send_error_json(
                &mut stream,
                502,
                "Bad Gateway",
                "https upstream requires TLS transport (R3b)",
            );
            return;
        }
        Err(_) => {
            send_error_json(&mut stream, 502, "Bad Gateway", "invalid upstream target");
            return;
        }
    };

    let mut final_status: u16 = 502;
    let mut final_reason = String::from("Bad Gateway");
    let mut final_headers: Vec<(String, String)> = Vec::new();
    let mut final_body: Vec<u8> = Vec::new();

    let socket_host = authority.as_str();
    let upstream_timeout = Duration::from_secs(UPSTREAM_IO_TIMEOUT_SECS);
    let mut connect_attempt: u8 = 0;
    'upstream_attempt: for attempt in 0..=crate::retry::MAX_RETRIES {
    let mut upstream_stream: Box<dyn crate::tls::Stream> = loop {
        let connect_result: Result<Box<dyn crate::tls::Stream>, String> = if is_https {
            crate::tls::connect_tls(socket_host, target_port, upstream_timeout)
        } else {
            connect_http_upstream(socket_host, target_port, Duration::from_secs(CONNECT_TIMEOUT_SECS))
                .map(|s| {
                    let _ = s.set_read_timeout(Some(upstream_timeout));
                    let _ = s.set_write_timeout(Some(upstream_timeout));
                    Box::new(s) as Box<dyn crate::tls::Stream>
                })
        };
        match connect_result {
            Ok(stream) => break stream,
            Err(err) => {
                let non_retryable_host = err.starts_with("DNS resolution failed")
                    || err.contains("TLS host")
                    || err.contains("invalid TLS server name")
                    || err.contains("disallowed address");
                if !non_retryable_host && connect_attempt < crate::retry::MAX_RETRIES {
                    let delay = crate::retry::backoff_delay_ms(connect_attempt, 200);
                    thread::sleep(Duration::from_millis(delay));
                    connect_attempt += 1;
                    continue;
                }
                send_error_json(
                    &mut stream,
                    502,
                    "Bad Gateway",
                    &format!("upstream connection failed: {err}"),
                );
                return;
            }
        }
    };
    let _ = &mut upstream_stream;

    let mut outbound_body = body.clone();
    if route.anthropic && cfg.prompt_caching_enabled && !outbound_body.is_empty() {
        if let Some(cached) =
            apply_anthropic_cache(&outbound_body, true, &cfg.prompt_caching_ttl)
        {
            outbound_body = cached;
        }
    }
    if !outbound_body.is_empty() {
        if let Ok(mut value) = serde_json::from_slice::<Value>(&outbound_body) {
            let changed = match sig_store().lock() {
                Ok(mut store) => {
                    store.inject(&mut value, route.auth.eq_ignore_ascii_case("vertex"))
                }
                Err(_) => false,
            };
            if changed {
                if let Ok(bytes) = serde_json::to_vec(&value) {
                    outbound_body = bytes;
                }
            }
        }
    }

    let base_trimmed = base_path.trim_end_matches('/');
    let mut upstream_path = String::new();
    upstream_path.push_str(base_trimmed);
    if !remainder.is_empty() {
        if !remainder.starts_with('/') {
            upstream_path.push('/');
        }
        upstream_path.push_str(remainder);
    }
    if upstream_path.is_empty() {
        upstream_path.push('/');
    }
    upstream_path.push_str(query_part);

    let default_port: u16 = if is_https { 443 } else { 80 };
    let host_header = if authority.contains(':') {
        if target_port == default_port {
            format!("[{}]", authority)
        } else {
            format!("[{}]:{}", authority, target_port)
        }
    } else if target_port == default_port {
        authority.clone()
    } else {
        format!("{}:{}", authority, target_port)
    };
    let resolved = resolve_key(home, &route.key_ref);
    let injected_auth = if let Some((ak, av)) = auth_header(route, resolved.as_deref()) {
        Some((ak, av))
    } else if route.auth.eq_ignore_ascii_case("vertex") && resolved.is_none() {
        let token = match vertex_auth().lock() {
            Ok(mut auth) => auth.token(),
            Err(_) => Err("Vertex authentication lock unavailable".to_string()),
        };
        match token {
            Ok(token) => Some(("authorization".to_string(), format!("Bearer {}", token))),
            Err(err) => {
                send_error_json(
                    &mut stream,
                    502,
                    "Bad Gateway",
                    &format!("Vertex authentication failed: {err}"),
                );
                return;
            }
        }
    } else {
        None
    };

    let mut req_out = format!("{} {} HTTP/1.1\r\nHost: {}\r\n", method, upstream_path, host_header);
    for (k, v) in &forwarded_headers {
        if drop_request_header(k) {
            continue;
        }
        if let Some((ref ak, _)) = injected_auth {
            if k.eq_ignore_ascii_case(ak) {
                continue;
            }
        }
        req_out.push_str(&format!("{}: {}\r\n", k, v));
    }

    if let Some((ak, av)) = injected_auth {
        req_out.push_str(&format!("{}: {}\r\n", ak, av));
    }

    req_out.push_str(&format!(
        "Content-Length: {}\r\nConnection: close\r\n\r\n",
        outbound_body.len()
    ));

    if upstream_stream.write_all(req_out.as_bytes()).is_err()
        || upstream_stream.write_all(&outbound_body).is_err()
        || upstream_stream.flush().is_err()
    {
        send_error_json(&mut stream, 502, "Bad Gateway", "failed writing to upstream");
        return;
    }

    let mut resp_buf: Vec<u8> = Vec::with_capacity(4096);
    let resp_header_end = loop {
        if let Some(pos) = find_header_end(&resp_buf) {
            break pos;
        }
        if resp_buf.len() > MAX_HEADER_BYTES {
            send_error_json(&mut stream, 502, "Bad Gateway", "upstream headers too large");
            return;
        }
        match upstream_stream.read(&mut tmp) {
            Ok(0) => break resp_buf.len(),
            Ok(n) => resp_buf.extend_from_slice(&tmp[..n]),
            Err(_) => {
                send_error_json(&mut stream, 502, "Bad Gateway", "upstream read error");
                return;
            }
        }
    };

    let resp_head_str = String::from_utf8_lossy(&resp_buf[..resp_header_end]);
    let mut resp_lines = resp_head_str.split("\r\n");
    let status_line = resp_lines.next().unwrap_or("");
    let mut status_parts = status_line.split_whitespace();
    let _http_ver = status_parts.next();
    let status_code: u16 = status_parts
        .next()
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(502);
    let reason_phrase: String = status_parts.collect::<Vec<_>>().join(" ");
    let reason = if reason_phrase.is_empty() {
        "OK"
    } else {
        reason_phrase.as_str()
    };

    let mut resp_headers: Vec<(String, String)> = Vec::new();
    let mut resp_content_length: Option<usize> = None;
    let mut resp_chunked = false;

    for line in resp_lines {
        if line.is_empty() {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            let kn = k.trim().to_string();
            let kv = v.trim().to_string();
            if kn.eq_ignore_ascii_case("content-length") {
                resp_content_length = kv.parse::<usize>().ok();
            }
            if kn.eq_ignore_ascii_case("transfer-encoding")
                && kv.to_ascii_lowercase().contains("chunked")
            {
                resp_chunked = true;
            }
            if !drop_response_header(&kn) {
                resp_headers.push((kn, kv));
            }
        }
    }

    let ctype_lower = resp_headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("content-type"))
        .map(|(_, v)| v.to_ascii_lowercase())
        .unwrap_or_default();
    let is_live_sse = (200..300).contains(&status_code) && ctype_lower.contains("text/event-stream");

    if is_live_sse {
        let _ = stream.set_nodelay(true);
        let mut out_headers = format!("HTTP/1.1 {} {}\r\n", status_code, reason);
        for (k, v) in &resp_headers {
            if k.eq_ignore_ascii_case("content-length") || k.eq_ignore_ascii_case("transfer-encoding") {
                continue;
            }
            out_headers.push_str(&format!("{}: {}\r\n", k, v));
        }
        out_headers.push_str("Cache-Control: no-cache\r\nConnection: close\r\n\r\n");
        if stream.write_all(out_headers.as_bytes()).is_err() || stream.flush().is_err() {
            return;
        }

        let capture_sse_lines = |pending: &mut Vec<u8>, incoming: &[u8], fin: bool| {
            pending.extend_from_slice(incoming);
            if pending.len() > 2 * 1024 * 1024 {
                pending.clear();
                return;
            }
            while let Some(nl) = pending.iter().position(|&b| b == b'\n') {
                let line_bytes: Vec<u8> = pending.drain(..=nl).collect();
                let line = String::from_utf8_lossy(&line_bytes);
                if let Some(data) = line.trim_start().strip_prefix("data:") {
                    let trimmed = data.trim();
                    if !trimmed.is_empty() && trimmed != "[DONE]" {
                        if let Ok(value) = serde_json::from_str::<Value>(trimmed) {
                            if let Ok(mut store) = sig_store().lock() {
                                store.capture(&value);
                            }
                        }
                    }
                }
            }
            if fin && !pending.is_empty() {
                let line = String::from_utf8_lossy(pending);
                if let Some(data) = line.trim_start().strip_prefix("data:") {
                    let trimmed = data.trim();
                    if !trimmed.is_empty() && trimmed != "[DONE]" {
                        if let Ok(value) = serde_json::from_str::<Value>(trimmed) {
                            if let Ok(mut store) = sig_store().lock() {
                                store.capture(&value);
                            }
                        }
                    }
                }
                pending.clear();
            }
        };

        let mut sse_line_buf: Vec<u8> = Vec::with_capacity(4096);
        let initial = if resp_header_end <= resp_buf.len() {
            &resp_buf[resp_header_end..]
        } else {
            &[]
        };

        if !resp_chunked {
            let mut forwarded = 0usize;
            if !initial.is_empty() {
                let slice = match resp_content_length {
                    Some(max_len) => &initial[..initial.len().min(max_len)],
                    None => initial,
                };
                if stream.write_all(slice).is_err() || stream.flush().is_err() {
                    return;
                }
                capture_sse_lines(&mut sse_line_buf, slice, false);
                forwarded += slice.len();
            }
            loop {
                if let Some(max_len) = resp_content_length {
                    if forwarded >= max_len {
                        break;
                    }
                }
                if forwarded >= MAX_BODY_BYTES {
                    break;
                }
                let to_read = match resp_content_length {
                    Some(max_len) => (max_len - forwarded).min(tmp.len()),
                    None => tmp.len(),
                };
                match upstream_stream.read(&mut tmp[..to_read]) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        if stream.write_all(&tmp[..n]).is_err() || stream.flush().is_err() {
                            return;
                        }
                        capture_sse_lines(&mut sse_line_buf, &tmp[..n], false);
                        forwarded += n;
                    }
                }
            }
            capture_sse_lines(&mut sse_line_buf, &[], true);
        } else {
            let mut chunk_buf: Vec<u8> = Vec::from(initial);
            let mut total_decoded = 0usize;
            'chunk_stream: loop {
                loop {
                    let Some(line_end) = chunk_buf.windows(2).position(|w| w == b"\r\n") else {
                        break;
                    };
                    let Ok(line_str) = std::str::from_utf8(&chunk_buf[..line_end]) else {
                        break 'chunk_stream;
                    };
                    let hex_part = line_str.split(';').next().unwrap_or("").trim();
                    let Ok(chunk_size) = usize::from_str_radix(hex_part, 16) else {
                        break 'chunk_stream;
                    };
                    if chunk_size == 0 {
                        capture_sse_lines(&mut sse_line_buf, &[], true);
                        break 'chunk_stream;
                    }
                    let needed = line_end + 2 + chunk_size + 2;
                    if chunk_buf.len() < needed {
                        break;
                    }
                    let payload = &chunk_buf[line_end + 2..line_end + 2 + chunk_size];
                    if stream.write_all(payload).is_err() || stream.flush().is_err() {
                        return;
                    }
                    capture_sse_lines(&mut sse_line_buf, payload, false);
                    total_decoded += chunk_size;
                    chunk_buf.drain(..needed);
                    if total_decoded >= MAX_BODY_BYTES {
                        break 'chunk_stream;
                    }
                }
                if chunk_buf.len() > MAX_BODY_BYTES {
                    break;
                }
                match upstream_stream.read(&mut tmp) {
                    Ok(0) | Err(_) => {
                        capture_sse_lines(&mut sse_line_buf, &[], true);
                        break;
                    }
                    Ok(n) => chunk_buf.extend_from_slice(&tmp[..n]),
                }
            }
        }
        return;
    }

    let mut resp_body = Vec::new();
    if resp_header_end <= resp_buf.len() {
        resp_body.extend_from_slice(&resp_buf[resp_header_end..]);
    }

    if !resp_chunked {
        if let Some(expected_len) = resp_content_length {
            if expected_len > MAX_BODY_BYTES {
                send_error_json(&mut stream, 502, "Bad Gateway", "upstream response exceeds maximum body size");
                return;
            }
            while resp_body.len() < expected_len {
                let rem = expected_len - resp_body.len();
                let to_read = rem.min(tmp.len());
                match upstream_stream.read(&mut tmp[..to_read]) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => resp_body.extend_from_slice(&tmp[..n]),
                }
            }
            if resp_body.len() < expected_len {
                send_error_json(&mut stream, 502, "Bad Gateway", "truncated upstream response body");
                return;
            }
            if resp_body.len() > expected_len {
                resp_body.truncate(expected_len);
            }
        } else {
            loop {
                if resp_body.len() > MAX_BODY_BYTES {
                    send_error_json(&mut stream, 502, "Bad Gateway", "upstream response exceeds maximum body size");
                    return;
                }
                match upstream_stream.read(&mut tmp) {
                    Ok(0) => break,
                    Err(_) => {
                        send_error_json(&mut stream, 502, "Bad Gateway", "upstream read error");
                        return;
                    }
                    Ok(n) => resp_body.extend_from_slice(&tmp[..n]),
                }
            }
        }
    } else {
        loop {
            if resp_body.len() > MAX_BODY_BYTES {
                send_error_json(&mut stream, 502, "Bad Gateway", "upstream chunked response exceeds maximum body size");
                return;
            }
            match upstream_stream.read(&mut tmp) {
                Ok(0) => break,
                Err(_) => {
                    send_error_json(&mut stream, 502, "Bad Gateway", "upstream chunked read error");
                    return;
                }
                Ok(n) => resp_body.extend_from_slice(&tmp[..n]),
            }
        }
        resp_body = match decode_chunked_body(&resp_body) {
            Ok(decoded) => decoded,
            Err(_) => {
                send_error_json(&mut stream, 502, "Bad Gateway", "invalid chunked upstream body");
                return;
            }
        };
    }

    if !resp_body.is_empty() {
        let ctype = resp_headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("content-type"))
            .map(|(_, v)| v.to_ascii_lowercase())
            .unwrap_or_default();
        if ctype.contains("application/json") {
            if let Ok(value) = serde_json::from_slice::<Value>(&resp_body) {
                if let Ok(mut store) = sig_store().lock() {
                    store.capture(&value);
                }
            }
        } else if ctype.contains("text/event-stream") {
            let text = String::from_utf8_lossy(&resp_body);
            for line in text.lines() {
                if let Some(data) = line.trim_start().strip_prefix("data:") {
                    let data = data.trim();
                    if !data.is_empty() && data != "[DONE]" {
                        if let Ok(value) = serde_json::from_str::<Value>(data) {
                            if let Ok(mut store) = sig_store().lock() {
                                store.capture(&value);
                            }
                        }
                    }
                }
            }
        }
    }

    if crate::retry::should_retry_status(status_code) && attempt < crate::retry::MAX_RETRIES {
        let retry_after = resp_headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("retry-after"))
            .map(|(_, v)| v.as_str());
        let delay = crate::retry::retry_after_ms(retry_after, attempt, 200);
        thread::sleep(Duration::from_millis(delay));
        continue 'upstream_attempt;
    }

    final_status = status_code;
    final_reason = reason.to_string();
    final_headers = resp_headers;
    final_body = resp_body;
    break;
    }

    let mut out_headers = format!(
        "HTTP/1.1 {} {}\r\n",
        final_status, final_reason
    );
    for (k, v) in &final_headers {
        out_headers.push_str(&format!("{}: {}\r\n", k, v));
    }
    out_headers.push_str(&format!(
        "Content-Length: {}\r\nConnection: close\r\n\r\n",
        final_body.len()
    ));

    let _ = stream.write_all(out_headers.as_bytes());
    let _ = stream.write_all(&final_body);
    let _ = stream.flush();
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::Route;
    use std::env;
    use std::fs;
    use std::io::{BufRead, BufReader};
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_home(name: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = { let p = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../build/test-tmp"); let _ = std::fs::create_dir_all(&p); p }.join(format!("arc_srv_test_{}_{}_{}", name, std::process::id(), nanos));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn spawn_fake_upstream() -> (u16, thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut req_line = String::new();
                let _ = reader.read_line(&mut req_line);

                let mut seen_auth = String::new();
                let mut seen_token = false;
                let mut seen_host = String::new();
                let mut content_len = 0usize;

                loop {
                    let mut line = String::new();
                    let n = reader.read_line(&mut line).unwrap_or(0);
                    if n == 0 || line == "\r\n" || line == "\n" {
                        break;
                    }
                    let trimmed = line.trim();
                    let lower = trimmed.to_ascii_lowercase();
                    if lower.starts_with("authorization:") {
                        seen_auth = trimmed["authorization:".len()..].trim().to_string();
                    } else if lower.starts_with("x-arc-gateway-token:") {
                        seen_token = true;
                    } else if lower.starts_with("host:") {
                        seen_host = trimmed["host:".len()..].trim().to_string();
                    } else if lower.starts_with("content-length:") {
                        content_len = trimmed["content-length:".len()..]
                            .trim()
                            .parse()
                            .unwrap_or(0);
                    }
                }

                if content_len > 0 {
                    let mut b = vec![0u8; content_len];
                    let _ = reader.read_exact(&mut b);
                }

                let echo = json!({
                    "req_line": req_line.trim(),
                    "auth": seen_auth,
                    "token_stripped": !seen_token,
                    "host": seen_host
                })
                .to_string();

                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    echo.len(),
                    echo
                );
                let _ = stream.write_all(resp.as_bytes());
                let _ = stream.flush();
            }
        });
        (port, handle)
    }

    #[test]
    fn test_health_and_upstream_proxy_via_serve_on() {
        let dir = temp_home("proxy");
        fs::write(dir.join(".gateway-token"), "secret-gw-tok\n").unwrap();
        fs::write(
            dir.join(".credentials.yaml"),
            "refs:\n  TEST_REF: \"sk-test-secret\"\n",
        )
        .unwrap();

        let (upstream_port, up_handle) = spawn_fake_upstream();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let gw_port = listener.local_addr().unwrap().port();

        let cfg = Config {
            port: gw_port,
            routes: vec![Route {
                prefix: "/proxy".to_string(),
                target: format!("http://127.0.0.1:{}", upstream_port),
                key_ref: "TEST_REF".to_string(),
                auth: "bearer".to_string(),
                anthropic: false,
                normalize_models: false,
            }],
            ..Config::default()
        };

        let cfg_srv = cfg.clone();
        let dir_srv = dir.clone();
        thread::spawn(move || {
            let _ = serve_on(listener, cfg_srv, dir_srv);
        });

        // 1. Health check
        {
            let mut client = TcpStream::connect(format!("127.0.0.1:{}", gw_port)).unwrap();
            let req = format!(
                "GET /health HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n\r\n",
                gw_port
            );
            client.write_all(req.as_bytes()).unwrap();
            let mut resp = String::new();
            client.read_to_string(&mut resp).unwrap();
            assert!(resp.starts_with("HTTP/1.1 200 OK"));
            assert!(resp.contains("\"ok\":true"));
            assert!(resp.contains("\"status\":\"ok\""));
            assert!(resp.contains("\"/proxy\""));
        }

        // 2. Proxy route with auth injection and token stripping
        {
            let mut client = TcpStream::connect(format!("127.0.0.1:{}", gw_port)).unwrap();
            let req = format!(
                "POST /proxy/v1/chat HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nX-Arc-Gateway-Token: secret-gw-tok\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}",
                gw_port
            );
            client.write_all(req.as_bytes()).unwrap();
            let mut resp = String::new();
            client.read_to_string(&mut resp).unwrap();
            assert!(resp.starts_with("HTTP/1.1 200 OK"));
            assert!(resp.contains("\"auth\":\"Bearer sk-test-secret\""));
            assert!(resp.contains("\"token_stripped\":true"));
            assert!(resp.contains(&format!("\"host\":\"127.0.0.1:{}\"", upstream_port)));
        }

        let _ = up_handle.join();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_chunked_upstream_body_is_dechunked() {
        let dir = temp_home("chunked");
        let gw_tok = load_or_create_gateway_token(&dir).unwrap();
        let cfg = Config {
            port: 7424,
            routes: vec![Route {
                prefix: "/proxy".to_string(),
                target: "http://127.0.0.1:1".to_string(),
                key_ref: String::new(),
                auth: "none".to_string(),
                anthropic: false,
                normalize_models: false,
            }],
            ..Config::default()
        };
        let up_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let up_port = up_listener.local_addr().unwrap().port();
        let up_handle = thread::spawn(move || {
            let (mut stream, _) = up_listener.accept().unwrap();
            let mut buf = [0u8; 4096];
            let _ = stream.read(&mut buf);
            let _ = stream.write_all(
                b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n5\r\nhello\r\n0\r\n\r\n",
            );
            let _ = stream.flush();
        });
        let mut cfg = cfg;
        cfg.routes[0].target = format!("http://127.0.0.1:{}", up_port);

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let gw_port = listener.local_addr().unwrap().port();
        cfg.port = gw_port;
        let cfg_srv = cfg.clone();
        let dir_srv = dir.clone();
        let serve_handle = thread::spawn(move || {
            let _ = serve_on(listener, cfg_srv, dir_srv);
        });
        let mut client = TcpStream::connect(format!("127.0.0.1:{}", gw_port)).unwrap();
        let req = format!(
            "GET /proxy/test HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nX-Arc-Gateway-Token: {}\r\nConnection: close\r\n\r\n",
            gw_port, gw_tok
        );
        client.write_all(req.as_bytes()).unwrap();
        let mut resp = String::new();
        client.read_to_string(&mut resp).unwrap();
        assert!(resp.starts_with("HTTP/1.1 200 OK"));
        assert!(resp.ends_with("\r\n\r\nhello"), "unexpected chunked relay: {resp:?}");
        assert!(resp.contains("Content-Length: 5"));
        let _ = up_handle.join();
        drop(serve_handle);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_guards_and_traversal_via_handle_connection() {
        let dir = temp_home("guards");
        let cfg = Config {
            port: 7424,
            routes: vec![Route {
                prefix: "/v1".to_string(),
                target: "http://127.0.0.1:9999".to_string(),
                key_ref: String::new(),
                auth: "none".to_string(),
                anthropic: false,
                normalize_models: false,
            }],
            ..Config::default()
        };

        // Bad Host -> 403
        {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let addr = listener.local_addr().unwrap();
            let mut client = TcpStream::connect(addr).unwrap();
            let (server_stream, _) = listener.accept().unwrap();
            client
                .write_all(b"GET /health HTTP/1.1\r\nHost: evil.example:7424\r\nConnection: close\r\n\r\n")
                .unwrap();
            handle_connection(server_stream, &cfg, &dir);
            let mut resp = String::new();
            client.read_to_string(&mut resp).unwrap();
            assert!(resp.starts_with("HTTP/1.1 403"));
        }

        // Bad Origin -> 403
        {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let addr = listener.local_addr().unwrap();
            let mut client = TcpStream::connect(addr).unwrap();
            let (server_stream, _) = listener.accept().unwrap();
            client
                .write_all(b"GET /health HTTP/1.1\r\nHost: 127.0.0.1:7424\r\nOrigin: http://evil.example\r\nConnection: close\r\n\r\n")
                .unwrap();
            handle_connection(server_stream, &cfg, &dir);
            let mut resp = String::new();
            client.read_to_string(&mut resp).unwrap();
            assert!(resp.starts_with("HTTP/1.1 403"));
        }

        // Traversal -> 400
        {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let addr = listener.local_addr().unwrap();
            let mut client = TcpStream::connect(addr).unwrap();
            let (server_stream, _) = listener.accept().unwrap();
            client
                .write_all(b"GET /v1/../etc/passwd HTTP/1.1\r\nHost: 127.0.0.1:7424\r\nConnection: close\r\n\r\n")
                .unwrap();
            handle_connection(server_stream, &cfg, &dir);
            let mut resp = String::new();
            client.read_to_string(&mut resp).unwrap();
            assert!(resp.starts_with("HTTP/1.1 400"));
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_gateway_token_auth_post_api_config_before_catchall_proxy_and_no_127_hostname_leak() {
        let dir = temp_home("p1_6_security");
        let gw_tok = load_or_create_gateway_token(&dir).unwrap();
        assert_eq!(gw_tok.len(), 64);

        // Local canary listener that MUST NEVER receive any traffic or API keys
        // when a catch-all `/` route or hostname route fails or when `/api/config` is POSTed!
        let canary = TcpListener::bind("127.0.0.1:0").unwrap();
        canary.set_nonblocking(true).unwrap();
        let canary_port = canary.local_addr().unwrap().port();

        fs::write(
            dir.join(".credentials.yaml"),
            "refs:\n  LEAK_CHECK_KEY: \"test-never-send-to-loopback\"\n",
        )
        .unwrap();

        let cfg = Config {
            port: 7424,
            routes: vec![
                // Catch-all route `/` pointing to canary: POST /api/config MUST NOT fall through to this!
                Route {
                    prefix: "/".to_string(),
                    target: format!("http://127.0.0.1:{}", canary_port),
                    key_ref: "LEAK_CHECK_KEY".to_string(),
                    auth: "bearer".to_string(),
                    anthropic: false,
                    normalize_models: false,
                },
                // Hostname http:// and https:// routes on canary_port: MUST NOT rewrite hostname to 127.0.0.1!
                Route {
                    prefix: "/ext-http".to_string(),
                    target: format!("http://nonexistent.arc-test.invalid:{}", canary_port),
                    key_ref: "LEAK_CHECK_KEY".to_string(),
                    auth: "bearer".to_string(),
                    anthropic: false,
                    normalize_models: false,
                },
                Route {
                    prefix: "/ext-https".to_string(),
                    target: format!("https://nonexistent.arc-test.invalid:{}", canary_port),
                    key_ref: "LEAK_CHECK_KEY".to_string(),
                    auth: "bearer".to_string(),
                    anthropic: false,
                    normalize_models: false,
                },
            ],
            ..Config::default()
        };

        let run_one = |raw_req: String| -> String {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let addr = listener.local_addr().unwrap();
            let mut client = TcpStream::connect(addr).unwrap();
            let (srv_stream, _) = listener.accept().unwrap();
            client.write_all(raw_req.as_bytes()).unwrap();
            handle_connection(srv_stream, &cfg, &dir);
            let mut resp = String::new();
            client.read_to_string(&mut resp).unwrap();
            resp
        };

        // 1. Unauthenticated GET /api/config, POST /api/config, and proxy route -> 401 Unauthorized
        let unauth_get = run_one("GET /api/config HTTP/1.1\r\nHost: 127.0.0.1:7424\r\nConnection: close\r\n\r\n".to_string());
        assert!(unauth_get.starts_with("HTTP/1.1 401"), "expected 401, got {unauth_get}");

        let unauth_post = run_one("POST /api/config HTTP/1.1\r\nHost: 127.0.0.1:7424\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}".to_string());
        assert!(unauth_post.starts_with("HTTP/1.1 401"), "expected 401, got {unauth_post}");

        let wrong_tok = run_one("GET /ext-http/v1/models HTTP/1.1\r\nHost: 127.0.0.1:7424\r\nAuthorization: Bearer wrong-token\r\nConnection: close\r\n\r\n".to_string());
        assert!(wrong_tok.starts_with("HTTP/1.1 401"), "expected 401, got {wrong_tok}");

        // Multi-byte UTF-8 crossing byte index 7 in Authorization header must return 401 without panicking
        let utf8_auth = vec![
            ("Authorization".to_string(), "🔑🔑".to_string()),
        ];
        assert!(verify_gateway_auth(&utf8_auth, &gw_tok).is_err());

        // 2. Authenticated POST /api/config via Authorization: Bearer <gw_tok> saves config + key BEFORE catch-all `/` route
        let update_body = r#"{"defaultReasoningEffort":"xhigh","forceReasoningEffort":"max","temperature":0.2,"maxTokens":8192,"keys":{"LEAK_CHECK_KEY":"test-rotated-key-98765"}}"#;
        let auth_post = run_one(format!(
            "POST /api/config HTTP/1.1\r\nHost: 127.0.0.1:7424\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            gw_tok,
            update_body.len(),
            update_body
        ));
        assert!(auth_post.starts_with("HTTP/1.1 200 OK"), "expected 200 on POST /api/config, got {auth_post}");
        assert!(auth_post.contains("\"saved\":true"));

        // 3. Authenticated GET /api/config reflects saved values without leaking secret values
        let auth_get = run_one(format!(
            "GET /api/config HTTP/1.1\r\nHost: 127.0.0.1:7424\r\nX-Arc-Gateway-Token: {}\r\nConnection: close\r\n\r\n",
            gw_tok
        ));
        assert!(auth_get.starts_with("HTTP/1.1 200 OK"));
        assert!(auth_get.contains("\"defaultReasoningEffort\":\"xhigh\""));
        assert!(auth_get.contains("\"forceReasoningEffort\":\"max\""));
        assert!(auth_get.contains("\"LEAK_CHECK_KEY\":true"));
        assert!(!auth_get.contains("test-rotated-key-98765"));

        // 4. Hostname http:// and https:// upstreams preserve TLS SNI validation and NEVER fall back to 127.0.0.1:<canary_port>!
        assert!(crate::tls::server_name_for_host("api.meta.ai").is_ok());
        let ext_http_resp = run_one(format!(
            "POST /ext-http/v1/responses HTTP/1.1\r\nHost: 127.0.0.1:7424\r\nX-Arc-Gateway-Token: {}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}",
            gw_tok
        ));
        assert!(ext_http_resp.starts_with("HTTP/1.1 502"), "expected 502 on bad hostname, got {ext_http_resp}");

        let ext_https_resp = run_one(format!(
            "POST /ext-https/v1/responses HTTP/1.1\r\nHost: 127.0.0.1:7424\r\nAuthorization: Bearer {}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}",
            gw_tok
        ));
        assert!(ext_https_resp.starts_with("HTTP/1.1 502"), "expected 502 on bad https hostname, got {ext_https_resp}");

        // Canary listener on 127.0.0.1:<canary_port> MUST have received ZERO connections!
        assert!(
            canary.accept().is_err(),
            "CRITICAL: canary listener on 127.0.0.1 received an unauthorized fallback connection!"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_live_sse_streaming_passthrough_delivers_chunks_before_upstream_eof() {
        let dir = temp_home("sse_live");
        let gw_tok = load_or_create_gateway_token(&dir).unwrap();
        let (first_received_tx, first_received_rx) = std::sync::mpsc::channel::<()>();

        let upstream_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let upstream_port = upstream_listener.local_addr().unwrap().port();
        let upstream_handle = thread::spawn(move || {
            let (mut up_sock, _) = upstream_listener.accept().unwrap();
            let mut rdr = BufReader::new(up_sock.try_clone().unwrap());
            loop {
                let mut line = String::new();
                if rdr.read_line(&mut line).unwrap_or(0) == 0 || line == "\r\n" {
                    break;
                }
            }
            let mut req_body = [0u8; 2];
            let _ = std::io::Read::read_exact(&mut rdr, &mut req_body);
            let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n";
            up_sock.write_all(head.as_bytes()).unwrap();
            let evt1 = "data: {\"chunk\":1}\n\n";
            up_sock
                .write_all(format!("{:x}\r\n{}\r\n", evt1.len(), evt1).as_bytes())
                .unwrap();
            up_sock.flush().unwrap();

            // Block upstream EOF until the client confirms it ALREADY received chunk 1!
            first_received_rx
                .recv_timeout(Duration::from_secs(5))
                .expect("gateway buffered SSE instead of streaming chunk 1 live!");

            let evt2 = "data: [DONE]\n\n";
            up_sock
                .write_all(format!("{:x}\r\n{}\r\n0\r\n\r\n", evt2.len(), evt2).as_bytes())
                .unwrap();
            up_sock.flush().unwrap();
        });

        let gw_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let gw_port = gw_listener.local_addr().unwrap().port();
        let cfg = Config {
            port: gw_port,
            routes: vec![Route {
                prefix: "/sse".to_string(),
                target: format!("http://127.0.0.1:{upstream_port}"),
                auth: "none".to_string(),
                key_ref: String::new(),
                anthropic: false,
                normalize_models: false,
            }],
            ..Config::default()
        };
        let dir_clone = dir.clone();
        let gw_handle = thread::spawn(move || {
            if let Ok((sock, _)) = gw_listener.accept() {
                handle_connection(sock, &cfg, &dir_clone);
            }
        });

        let mut client = TcpStream::connect(format!("127.0.0.1:{gw_port}")).unwrap();
        client
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let req = format!(
            "POST /sse/v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1:{gw_port}\r\nX-Arc-Gateway-Token: {gw_tok}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}"
        );
        client.write_all(req.as_bytes()).unwrap();
        client.flush().unwrap();

        let mut rdr = BufReader::new(client);
        let mut collected = String::new();
        loop {
            let mut line = String::new();
            let n = rdr.read_line(&mut line).unwrap();
            assert!(n > 0, "unexpected EOF before chunk 1 arrived");
            collected.push_str(&line);
            if collected.contains("\"chunk\":1") {
                first_received_tx.send(()).unwrap();
                break;
            }
        }
        let mut tail = String::new();
        rdr.read_to_string(&mut tail).unwrap();
        assert!(tail.contains("[DONE]"));

        upstream_handle.join().unwrap();
        gw_handle.join().unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_roam_relay_http_invite_snapshot_forward_revoke_and_pair() {
        let mut relay = crate::roam_relay::RoamRelayState::new();

        // 1. POST /_arc-roam/pair creates channel-bound HMAC pairing metadata (zero cookies)
        let (st_pair, _, pair_body) = handle_roam_authed_route(
            "POST",
            "/_arc-roam/pair",
            br#"{"id":"p1","workspaceId":"ws-1","role":"Participant","maxUses":1,"ttlMs":60000}"#,
            &mut relay,
            1_000,
        )
        .unwrap();
        assert_eq!(st_pair, 200);
        let pair_json: Value = serde_json::from_str(&pair_body).unwrap();
        let invite_path = pair_json["invitePath"].as_str().unwrap().to_string();
        assert_eq!(pair_json["zeroCookies"], true);
        assert_eq!(pair_json["offlineRevocable"], true);
        assert_eq!(pair_json["channelHmac"].as_str().unwrap().len(), 64);

        // 2. GET /_arc-roam/invite/<token> is side-effect-free (repeatable)
        for _ in 0..2 {
            let (st_prev, _, prev_body) =
                handle_roam_public_route("GET", &invite_path, b"", &mut relay, 1_100).unwrap();
            assert_eq!(st_prev, 200);
            let prev: Value = serde_json::from_str(&prev_body).unwrap();
            assert_eq!(prev["consumed"], false);
            assert_eq!(prev["workspaceId"], "ws-1");
        }

        // 3. POST /_arc-roam/invite/<token> redeems once and rejects reuse
        let (st_red, _, red_body) = handle_roam_public_route(
            "POST",
            &invite_path,
            br#"{"kind":"relay_user","id":"u1"}"#,
            &mut relay,
            1_200,
        )
        .unwrap();
        assert_eq!(st_red, 200);
        let red: Value = serde_json::from_str(&red_body).unwrap();
        assert_eq!(red["consumed"], true);
        assert!(red["token"].as_str().unwrap().len() >= 32);

        let (st_reuse, _, _) = handle_roam_public_route(
            "POST",
            &invite_path,
            br#"{"kind":"relay_user","id":"u2"}"#,
            &mut relay,
            1_250,
        )
        .unwrap();
        assert_eq!(st_reuse, 404);
        let (st_malformed, _, malformed_body) = handle_roam_public_route(
            "GET",
            "/_arc-roam/invite/bad/nested",
            b"",
            &mut relay,
            1_260,
        )
        .unwrap();
        assert_eq!(st_malformed, 404);
        assert!(malformed_body.contains("invalid_or_expired_invite"));

        // 4. GET /_arc-roam/snapshot shows active user u1
        let (st_snap, _, snap_body) =
            handle_roam_authed_route("GET", "/_arc-roam/snapshot", b"", &mut relay, 1_300).unwrap();
        assert_eq!(st_snap, 200);
        let snap: Value = serde_json::from_str(&snap_body).unwrap();
        assert_eq!(snap["users"], json!(["u1"]));

        // 5. POST /_arc-roam/forward blocks 7423/7424/7430 and non-loopback hosts; defaults 5173 to private
        let (st_ext, _, _) = handle_roam_authed_route(
            "POST",
            "/_arc-roam/forward",
            br#"{"host":"198.51.100.7","port":5173,"label":"ext"}"#,
            &mut relay,
            1_340,
        )
        .unwrap();
        assert_eq!(st_ext, 403);
        for reserved in [7423u16, 7424u16, 7430u16] {
            let payload = json!({ "port": reserved, "label": "bad" }).to_string();
            let (st_blk, _, _) = handle_roam_authed_route(
                "POST",
                "/_arc-roam/forward",
                payload.as_bytes(),
                &mut relay,
                1_350,
            )
            .unwrap();
            assert_eq!(st_blk, 403);
        }
        let fake_lbl = ["sk", "-SNAPLEAK1234567890abcdef"].join("");
        let fwd_req = json!({ "port": 5173, "label": format!("vite {fake_lbl}") }).to_string();
        let (st_fwd, _, fwd_body) = handle_roam_authed_route(
            "POST",
            "/_arc-roam/forward",
            fwd_req.as_bytes(),
            &mut relay,
            1_360,
        )
        .unwrap();
        assert_eq!(st_fwd, 200);
        let fwd: Value = serde_json::from_str(&fwd_body).unwrap();
        assert_eq!(fwd["visibility"], "private");
        let (_, _, snap_secret_body) =
            handle_roam_authed_route("GET", "/_arc-roam/snapshot", b"", &mut relay, 1_370).unwrap();
        assert!(!snap_secret_body.contains(&fake_lbl));

        // 6. POST /_arc-roam/revoke removes u1 immediately offline
        let (st_rev, _, rev_body) = handle_roam_authed_route(
            "POST",
            "/_arc-roam/revoke",
            br#"{"kind":"relay_user","id":"u1"}"#,
            &mut relay,
            1_400,
        )
        .unwrap();
        assert_eq!(st_rev, 200);
        let rev: Value = serde_json::from_str(&rev_body).unwrap();
        assert_eq!(rev["offlineEffective"], true);
        assert_eq!(rev["snapshot"]["users"], json!([]));

        // 7. End-to-end handle_connection rejects unauthenticated GET /_arc-roam/snapshot -> 401
        let dir = temp_home("roam_auth");
        let _ = load_or_create_gateway_token(&dir).unwrap();
        let cfg = Config {
            port: 7424,
            ..Config::default()
        };
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let mut client = TcpStream::connect(addr).unwrap();
        let (srv_stream, _) = listener.accept().unwrap();
        client
            .write_all(b"GET /_arc-roam/snapshot HTTP/1.1\r\nHost: 127.0.0.1:7424\r\nConnection: close\r\n\r\n")
            .unwrap();
        handle_connection(srv_stream, &cfg, &dir);
        let mut resp = String::new();
        client.read_to_string(&mut resp).unwrap();
        assert!(resp.starts_with("HTTP/1.1 401"));
        assert!(!resp.to_ascii_lowercase().contains("set-cookie:"));

        // 8. End-to-end /_arc-roam/invite/missing returns uniform 404 with Cache-Control: no-store
        let listener2 = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr2 = listener2.local_addr().unwrap();
        let mut client2 = TcpStream::connect(addr2).unwrap();
        let (srv_stream2, _) = listener2.accept().unwrap();
        client2
            .write_all(b"GET /_arc-roam/invite/unknown.deadbeef HTTP/1.1\r\nHost: 127.0.0.1:7424\r\nConnection: close\r\n\r\n")
            .unwrap();
        handle_connection(srv_stream2, &cfg, &dir);
        let mut resp2 = String::new();
        client2.read_to_string(&mut resp2).unwrap();
        assert!(resp2.starts_with("HTTP/1.1 404"));
        assert!(resp2.contains("Cache-Control: no-store"));
        assert!(!resp2.to_ascii_lowercase().contains("set-cookie:"));

        let _ = fs::remove_dir_all(&dir);
    }
}
