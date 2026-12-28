use std::env;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use arc_validators::security::{constant_time_eq_str as constant_time_eq, generate_random_hex_token};
use arc_runtime::adapters::{read_oauth_statuses, record_oauth_initiation};
use arc_runtime::gates::{evaluate_prose_gate, read_recent_ledger_entries};
use arc_runtime::session::{default_arc_home, SessionEngine};
use arc_runtime::slash::{render_slash_icon_svg, slash_command_specs};
use serde_json::{json, Value};

use crate::desktop_shell::run_sandboxed_terminal;
use crate::memory_cards::{append_memory_note, load_real_memory_rows};
use crate::mermaid;
use crate::roam_surface::{
    render_roam_pairing_card, ReviewBatcher, ReviewDraft, ReviewSurface, StartupCover,
    COVER_FALLBACK_TIMEOUT_MS,
};
use crate::views::{self, ShellRenderOptions};

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

static STARTUP_COVER: OnceLock<Mutex<StartupCover>> = OnceLock::new();
static REVIEW_BATCHER: OnceLock<Mutex<ReviewBatcher>> = OnceLock::new();

fn startup_cover() -> &'static Mutex<StartupCover> {
    STARTUP_COVER.get_or_init(|| Mutex::new(StartupCover::new(now_epoch_ms())))
}

fn review_batcher() -> &'static Mutex<ReviewBatcher> {
    REVIEW_BATCHER.get_or_init(|| Mutex::new(ReviewBatcher::new()))
}

pub fn roam_ui_summary() -> (String, u64, usize) {
    let cover_info = startup_cover()
        .lock()
        .map(|c| (format!("{:?}", c.state), c.hello_generation))
        .unwrap_or_else(|_| ("Covered".to_string(), 1));
    let drafts = review_batcher().lock().map(|b| b.draft_count()).unwrap_or(0);
    (cover_info.0, cover_info.1, drafts)
}

const MAX_HEADER_BYTES: usize = 16 * 1024;
const MAX_BODY_BYTES: usize = 64 * 1024;

static UI_SESSION_TOKEN: OnceLock<String> = OnceLock::new();

pub fn ui_session_token() -> &'static str {
    UI_SESSION_TOKEN
        .get_or_init(|| {
            generate_random_hex_token().expect("OS CSPRNG unavailable for arc-ui session token")
        })
        .as_str()
}

pub fn percent_decode(input: &str) -> Result<String, String> {
    let bytes = input.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' => {
                if i + 2 >= bytes.len() {
                    return Err("incomplete percent-encoding escape".to_string());
                }
                let hex_str = std::str::from_utf8(&bytes[i + 1..i + 3])
                    .map_err(|_| "invalid utf-8 in percent escape".to_string())?;
                let val = u8::from_str_radix(hex_str, 16)
                    .map_err(|_| format!("invalid hex escape: %{}", hex_str))?;
                out.push(val);
                i += 3;
            }
            other => {
                out.push(other);
                i += 1;
            }
        }
    }
    String::from_utf8(out).map_err(|e| e.to_string())
}

fn extract_query_param<'a>(query: &'a str, key: &str) -> Option<&'a str> {
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        if let Some((k, v)) = pair.split_once('=') {
            if k == key {
                return Some(v);
            }
        } else if pair == key {
            return Some("");
        }
    }
    None
}

fn write_response(stream: &mut TcpStream, status: &str, content_type: &str, body: &[u8]) {
    let header = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nX-Content-Type-Options: nosniff\r\nContent-Length: {len}\r\nConnection: close\r\n\r\n",
        status = status,
        content_type = content_type,
        len = body.len()
    );
    let _ = stream.write_all(header.as_bytes());
    let _ = stream.write_all(body);
    let _ = stream.flush();
}

fn write_json(stream: &mut TcpStream, status: &str, val: &Value) {
    let body = val.to_string();
    write_response(stream, status, "application/json; charset=utf-8", body.as_bytes());
}

struct ParsedHttpRequest {
    method: String,
    target: String,
    host: Option<String>,
    origin: Option<String>,
    content_type: Option<String>,
    ui_token: Option<String>,
    body: Vec<u8>,
}

fn read_http_request(stream: &mut TcpStream) -> Option<ParsedHttpRequest> {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
    let mut raw = Vec::with_capacity(2048);
    let mut chunk = [0u8; 2048];
    let header_end = loop {
        match stream.read(&mut chunk) {
            Ok(0) => return None,
            Ok(n) => {
                raw.extend_from_slice(&chunk[..n]);
                if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                    break pos + 4;
                }
                if raw.len() > MAX_HEADER_BYTES {
                    return None;
                }
            }
            Err(_) => return None,
        }
    };

    let head_str = String::from_utf8_lossy(&raw[..header_end]);
    let mut lines = head_str.lines();
    let first_line = lines.next()?;
    let mut parts = first_line.split_whitespace();
    let method = parts.next()?.to_string();
    let target = parts.next().unwrap_or("/").to_string();

    let mut content_len = 0usize;
    let mut host = None;
    let mut origin = None;
    let mut content_type = None;
    let mut ui_token = None;
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            let key = k.trim().to_ascii_lowercase();
            let val = v.trim();
            if key == "content-length" {
                content_len = val.parse::<usize>().unwrap_or(0).min(MAX_BODY_BYTES);
            } else if key == "host" {
                host = Some(val.to_string());
            } else if key == "origin" {
                origin = Some(val.to_string());
            } else if key == "content-type" {
                content_type = Some(val.to_string());
            } else if key == "x-arc-ui-token" {
                ui_token = Some(val.to_string());
            }
        }
    }

    let mut body = raw[header_end..].to_vec();
    while body.len() < content_len {
        let rem = content_len - body.len();
        let to_read = rem.min(chunk.len());
        match stream.read(&mut chunk[..to_read]) {
            Ok(0) => break,
            Ok(n) => body.extend_from_slice(&chunk[..n]),
            Err(_) => break,
        }
    }
    body.truncate(content_len);

    Some(ParsedHttpRequest {
        method,
        target,
        host,
        origin,
        content_type,
        ui_token,
        body,
    })
}

fn is_loopback_host_allowed(host: Option<&str>, port: u16) -> bool {
    let Some(raw) = host else {
        return false;
    };
    let h = raw.trim().to_ascii_lowercase();
    if h == "127.0.0.1" || h == "localhost" || h == "[::1]" {
        return true;
    }
    if port == 0 {
        return false;
    }
    h == format!("127.0.0.1:{}", port)
        || h == format!("localhost:{}", port)
        || h == format!("[::1]:{}", port)
}

fn is_loopback_origin_allowed(origin: Option<&str>, port: u16) -> bool {
    let Some(raw) = origin else {
        return true;
    };
    let orig = raw.trim().to_ascii_lowercase();
    if port == 0 || port == 80 {
        if orig == "http://127.0.0.1" || orig == "http://localhost" || orig == "http://[::1]" {
            return true;
        }
    }
    if port == 0 {
        return false;
    }
    orig == format!("http://127.0.0.1:{}", port)
        || orig == format!("http://localhost:{}", port)
        || orig == format!("http://[::1]:{}", port)
}

fn is_json_content_type(content_type: Option<&str>) -> bool {
    let Some(ct) = content_type else {
        return false;
    };
    let main = ct
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    main == "application/json"
}

pub fn handle_connection(stream: &mut TcpStream, port: u16) {
    handle_connection_with_home(stream, port, &default_arc_home());
}

pub fn handle_connection_with_home(stream: &mut TcpStream, port: u16, arc_home: &PathBuf) {
    let Some(req) = read_http_request(stream) else {
        return;
    };

    if !is_loopback_host_allowed(req.host.as_deref(), port) {
        write_json(
            stream,
            "403 Forbidden",
            &json!({ "ok": false, "error": "non-loopback Host header blocked" }),
        );
        return;
    }

    if req.method == "POST" {
        if !is_loopback_origin_allowed(req.origin.as_deref(), port) {
            write_json(
                stream,
                "403 Forbidden",
                &json!({ "ok": false, "error": "cross-origin POST blocked on loopback shell" }),
            );
            return;
        }
        if !is_json_content_type(req.content_type.as_deref()) {
            write_json(
                stream,
                "415 Unsupported Media Type",
                &json!({ "ok": false, "error": "POST requires Content-Type: application/json" }),
            );
            return;
        }
        let provided = req.ui_token.as_deref().unwrap_or("");
        if !constant_time_eq(provided, ui_session_token()) {
            write_json(
                stream,
                "403 Forbidden",
                &json!({ "ok": false, "error": "missing or invalid X-Arc-Ui-Token" }),
            );
            return;
        }
    }

    let (path, query) = match req.target.split_once('?') {
        Some((p, q)) => (p, Some(q)),
        None => (req.target.as_str(), None),
    };

    let ws = env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let engine = SessionEngine::new(arc_home.clone(), ws.clone());

    match (req.method.as_str(), path) {
        ("GET", "/") => {
            let mut opts = ShellRenderOptions {
                arc_home: arc_home.clone(),
                ..ShellRenderOptions::default()
            };
            if let Some(q) = query {
                if let Some(th) = extract_query_param(q, "theme") {
                    opts.theme = if th.eq_ignore_ascii_case("dark") {
                        "dark".to_string()
                    } else {
                        "paper".to_string()
                    };
                }
                if let Some(surf) = extract_query_param(q, "surface") {
                    if let Ok(dec) = percent_decode(surf) {
                        opts.surface = dec;
                    }
                }
                if let Some(vw) = extract_query_param(q, "view") {
                    if let Ok(dec) = percent_decode(vw) {
                        opts.console_view = dec;
                    }
                }
                if let Some(sk) = extract_query_param(q, "skip_intro") {
                    opts.skip_intro = sk == "1" || sk.eq_ignore_ascii_case("true");
                }
            }
            let html = views::render_shell_with_options(&opts);
            write_response(
                stream,
                "200 OK",
                "text/html; charset=utf-8",
                html.as_bytes(),
            );
        }
        ("GET", "/api/status") => {
            let (cover_state, hello_gen, draft_count) = roam_ui_summary();
            let payload = json!({
                "ok": true,
                "name": "arc-ui",
                "version": env!("CARGO_PKG_VERSION"),
                "dshDependency": false,
                "views": views::CONSOLE_VIEWS.len(),
                "slashCommands": 19,
                "oauthProviders": 6,
                "introMs": 7400,
                "startupCoverState": cover_state,
                "helloGeneration": hello_gen,
                "coverFallbackTimeoutMs": COVER_FALLBACK_TIMEOUT_MS,
                "reviewDraftCount": draft_count,
                "roamPairing": true
            });
            write_json(stream, "200 OK", &payload);
        }
        ("GET", "/api/roam/cover") => {
            let (cover_state, hello_gen, _drafts) = roam_ui_summary();
            let (inert, timed_out) = startup_cover()
                .lock()
                .map(|mut c| {
                    let st = c.check_timeout(now_epoch_ms());
                    (c.inert, st == crate::roam_surface::CoverState::ShowAnywayFallback)
                })
                .unwrap_or((true, false));
            write_json(
                stream,
                "200 OK",
                &json!({
                    "ok": true,
                    "state": cover_state,
                    "helloGeneration": hello_gen,
                    "inert": inert,
                    "timedOutFallback": timed_out,
                    "fallbackTimeoutMs": COVER_FALLBACK_TIMEOUT_MS
                }),
            );
        }
        ("POST", "/api/roam/cover/ready") => {
            let parsed: Value = serde_json::from_slice(&req.body).unwrap_or_else(|_| json!({}));
            let ready_gen = parsed.get("generation").and_then(Value::as_u64).unwrap_or(0);
            let (accepted, state_name, active_gen) = startup_cover()
                .lock()
                .map(|mut c| {
                    let ok = c.on_ready(ready_gen);
                    (ok, format!("{:?}", c.state), c.hello_generation)
                })
                .unwrap_or((false, "Covered".to_string(), 1));
            write_json(
                stream,
                if accepted { "200 OK" } else { "409 Conflict" },
                &json!({
                    "ok": accepted,
                    "accepted": accepted,
                    "state": state_name,
                    "helloGeneration": active_gen
                }),
            );
        }
        ("GET", "/api/roam/reviews") => {
            let count = review_batcher().lock().map(|b| b.draft_count()).unwrap_or(0);
            write_json(stream, "200 OK", &json!({ "ok": true, "draftCount": count }));
        }
        ("POST", "/api/roam/reviews/draft") => {
            let parsed: Value = serde_json::from_slice(&req.body).unwrap_or_else(|_| json!({}));
            let id = parsed.get("id").and_then(Value::as_str).unwrap_or("").trim();
            let artifact_id = parsed.get("artifactId").and_then(Value::as_str).unwrap_or("").trim();
            let base_revision = parsed.get("baseRevision").and_then(Value::as_str).unwrap_or("").trim();
            let anchor = parsed.get("anchor").and_then(Value::as_str).unwrap_or("");
            let body = parsed.get("body").and_then(Value::as_str).unwrap_or("");
            if id.is_empty() || artifact_id.is_empty() || base_revision.is_empty() {
                write_json(
                    stream,
                    "400 Bad Request",
                    &json!({ "ok": false, "error": "id, artifactId, and baseRevision are required" }),
                );
                return;
            }
            let surface = match parsed.get("surface").and_then(Value::as_str).unwrap_or("markdown") {
                "canvas" => ReviewSurface::Canvas,
                "vcs" | "diff" => ReviewSurface::VcsDiff,
                "mermaid" => ReviewSurface::Mermaid,
                "prose" | "scientific-prose" => ReviewSurface::ScientificProse,
                _ => ReviewSurface::Markdown,
            };
            let count = review_batcher()
                .lock()
                .map(|mut b| {
                    b.add_draft(ReviewDraft {
                        id: id.to_string(),
                        artifact_id: artifact_id.to_string(),
                        base_revision: base_revision.to_string(),
                        surface,
                        anchor: anchor.to_string(),
                        body: body.to_string(),
                    });
                    b.draft_count()
                })
                .unwrap_or(0);
            write_json(stream, "200 OK", &json!({ "ok": true, "draftCount": count }));
        }
        ("POST", "/api/roam/reviews/submit") => {
            let parsed: Value = serde_json::from_slice(&req.body).unwrap_or_else(|_| json!({}));
            let artifact_id = parsed.get("artifactId").and_then(Value::as_str).unwrap_or("").trim();
            let current_rev = parsed.get("currentRevision").and_then(Value::as_str).unwrap_or("").trim();
            let res = review_batcher()
                .lock()
                .map_err(|_| "lock_error")
                .and_then(|mut b| b.submit_batch(artifact_id, current_rev));
            match res {
                Ok(batch) => write_json(
                    stream,
                    "200 OK",
                    &json!({
                        "ok": true,
                        "artifactId": batch.artifact_id,
                        "revision": batch.revision,
                        "commentIds": batch.comment_ids,
                        "batchSha256": batch.batch_sha256
                    }),
                ),
                Err("stale_anchor_conflict") => write_json(
                    stream,
                    "409 Conflict",
                    &json!({ "ok": false, "code": "stale_anchor_conflict", "error": "review base revision is stale" }),
                ),
                Err(code) => write_json(
                    stream,
                    "400 Bad Request",
                    &json!({ "ok": false, "code": code, "error": code }),
                ),
            }
        }
        ("GET", "/api/roam/pairing") => {
            let token = ui_session_token();
            let base = format!("http://127.0.0.1:{}", port.max(1));
            let binding = format!("arc-ui-session:{port}");
            match render_roam_pairing_card(&token[..24], &binding, &base) {
                Ok(card) => write_json(
                    stream,
                    "200 OK",
                    &json!({
                        "schema": "arc.roam.pairing/1",
                        "ok": true,
                        "uri": card.uri,
                        "bindingSha256": card.binding_sha256,
                        "svg": card.svg,
                        "channelBound": card.channel_bound,
                        "zeroCookies": card.zero_cookies,
                        "offlineRevocable": card.offline_revocable
                    }),
                ),
                Err(code) => write_json(
                    stream,
                    "400 Bad Request",
                    &json!({ "ok": false, "code": code }),
                ),
            }
        }
        ("GET", "/api/mermaid") => {
            let encoded_src = query.and_then(|q| extract_query_param(q, "src"));
            let Some(raw_src) = encoded_src else {
                write_response(
                    stream,
                    "400 Bad Request",
                    "text/plain; charset=utf-8",
                    b"Missing src query parameter",
                );
                return;
            };
            let decoded = match percent_decode(raw_src) {
                Ok(s) => s,
                Err(err) => {
                    write_response(
                        stream,
                        "400 Bad Request",
                        "text/plain; charset=utf-8",
                        err.as_bytes(),
                    );
                    return;
                }
            };
            match mermaid::render_svg(&decoded) {
                Ok(svg) => {
                    write_response(
                        stream,
                        "200 OK",
                        "image/svg+xml; charset=utf-8",
                        svg.as_bytes(),
                    );
                }
                Err(err) => {
                    write_response(
                        stream,
                        "400 Bad Request",
                        "text/plain; charset=utf-8",
                        err.as_bytes(),
                    );
                }
            }
        }
        ("GET", "/api/slash") => {
            let items: Vec<Value> = slash_command_specs()
                .iter()
                .map(|s| {
                    json!({
                        "name": s.name,
                        "command": format!("/{}", s.name),
                        "description": s.description,
                        "iconSvg": render_slash_icon_svg(s.name, 16).unwrap_or_default(),
                    })
                })
                .collect();
            write_json(
                stream,
                "200 OK",
                &json!({ "ok": true, "count": items.len(), "commands": items }),
            );
        }
        ("GET", "/api/sessions") => {
            write_json(
                stream,
                "200 OK",
                &json!({ "ok": true, "sessions": engine.list_sessions() }),
            );
        }
        ("POST", "/api/session/prompt") => {
            let parsed: Value = serde_json::from_slice(&req.body).unwrap_or_else(|_| json!({}));
            let prompt = parsed
                .get("prompt")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if prompt.is_empty() {
                write_json(
                    stream,
                    "400 Bad Request",
                    &json!({ "ok": false, "error": "prompt cannot be empty" }),
                );
                return;
            }
            let session_id = match parsed.get("sessionId").and_then(Value::as_str) {
                Some(id) if !id.trim().is_empty() => id.trim().to_string(),
                _ => {
                    let existing = engine.list_sessions();
                    if let Some(first_id) = existing
                        .first()
                        .and_then(|s| s.get("sessionId"))
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                    {
                        first_id.to_string()
                    } else {
                        match engine.create_session("muse-wonder-full-1.0", "Arc UI Session") {
                            Ok(doc) => doc["sessionId"].as_str().unwrap_or("").to_string(),
                            Err(e) => {
                                write_json(
                                    stream,
                                    "500 Internal Server Error",
                                    &json!({ "ok": false, "error": e }),
                                );
                                return;
                            }
                        }
                    }
                }
            };
            match engine.execute_prompt(&session_id, prompt, None, None) {
                Ok(out) => write_json(stream, "200 OK", &out),
                Err(e) => write_json(
                    stream,
                    "400 Bad Request",
                    &json!({ "ok": false, "error": e }),
                ),
            }
        }
        ("GET", "/api/models") => {
            write_json(
                stream,
                "200 OK",
                &json!({
                    "ok": true,
                    "version": env!("CARGO_PKG_VERSION"),
                    "providers": read_oauth_statuses(arc_home),
                }),
            );
        }
        ("POST", "/api/oauth/start") => {
            let parsed: Value = serde_json::from_slice(&req.body).unwrap_or_else(|_| json!({}));
            let provider = parsed.get("provider").and_then(Value::as_str).unwrap_or("");
            let account = parsed.get("account").and_then(Value::as_str).unwrap_or("");
            match record_oauth_initiation(arc_home, provider, account) {
                Ok(res) => write_json(stream, "200 OK", &res),
                Err(e) => write_json(
                    stream,
                    "400 Bad Request",
                    &json!({ "ok": false, "error": e }),
                ),
            }
        }
        ("GET", "/api/memory") => {
            let rows: Vec<Value> = load_real_memory_rows(arc_home, 25)
                .into_iter()
                .map(|r| r.to_json())
                .collect();
            write_json(
                stream,
                "200 OK",
                &json!({ "ok": true, "count": rows.len(), "notes": rows }),
            );
        }
        ("POST", "/api/memory") => {
            let parsed: Value = serde_json::from_slice(&req.body).unwrap_or_else(|_| json!({}));
            let text = parsed.get("text").and_then(Value::as_str).unwrap_or("");
            let iso_date = parsed
                .get("date")
                .and_then(Value::as_str)
                .unwrap_or("2026-12-17");
            let tags: Vec<String> = parsed
                .get("tags")
                .and_then(Value::as_array)
                .map(|a| {
                    a.iter()
                        .filter_map(Value::as_str)
                        .map(|s| s.to_string())
                        .collect()
                })
                .unwrap_or_else(|| vec!["project:arc-harness".to_string()]);
            match append_memory_note(arc_home, text, &tags, iso_date) {
                Ok(row) => write_json(
                    stream,
                    "200 OK",
                    &json!({ "ok": true, "note": row.to_json() }),
                ),
                Err(e) => write_json(
                    stream,
                    "400 Bad Request",
                    &json!({ "ok": false, "error": e }),
                ),
            }
        }
        ("GET", "/api/releases") => {
            let ledger = read_recent_ledger_entries(arc_home, 10);
            write_json(
                stream,
                "200 OK",
                &json!({
                    "ok": true,
                    "version": env!("CARGO_PKG_VERSION"),
                    "dshDependency": false,
                    "crates": [
                        "arc-cli",
                        "arc-runtime",
                        "arc-ui",
                        "arc-gateway-rs",
                        "arc-kit-mcp",
                        "arc-hoh-core",
                        "arc-validators",
                        "archer"
                    ],
                    "binaries": [
                        "arc",
                        "arc-runtime",
                        "arc-ui",
                        "arc-gateway-rs",
                        "arc-kit-mcp",
                        "archer",
                        "donut-browser-daemon",
                        "donutbrowser"
                    ],
                    "ledgerTail": ledger,
                }),
            );
        }
        ("POST", "/api/prose") => {
            let parsed: Value = serde_json::from_slice(&req.body).unwrap_or_else(|_| json!({}));
            let text = parsed.get("text").and_then(Value::as_str).unwrap_or("");
            let slide = parsed
                .get("slideMode")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let res = evaluate_prose_gate(text, slide);
            write_json(stream, "200 OK", &res);
        }
        ("POST", "/api/terminal") => {
            let parsed: Value = serde_json::from_slice(&req.body).unwrap_or_else(|_| json!({}));
            let approved = parsed
                .get("explicitlyApproved")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            if !approved {
                write_json(
                    stream,
                    "403 Forbidden",
                    &json!({ "ok": false, "error": "terminal execution requires explicitlyApproved: true" }),
                );
                return;
            }
            let cmd = parsed.get("command").and_then(Value::as_str).unwrap_or("");
            match run_sandboxed_terminal(cmd, &ws) {
                Ok(res) => write_json(stream, "200 OK", &res),
                Err(e) => write_json(
                    stream,
                    "400 Bad Request",
                    &json!({ "ok": false, "error": e }),
                ),
            }
        }
        _ => {
            write_response(
                stream,
                "404 Not Found",
                "text/plain; charset=utf-8",
                b"Not Found",
            );
        }
    }
}

pub fn serve_on(listener: TcpListener) -> Result<(), String> {
    let local_port = listener.local_addr().map(|a| a.port()).unwrap_or(0);
    for conn in listener.incoming() {
        match conn {
            Ok(mut stream) => handle_connection(&mut stream, local_port),
            Err(err) => return Err(format!("accept error: {}", err)),
        }
    }
    Ok(())
}

pub fn serve(port: u16) -> Result<(), String> {
    let addr = format!("127.0.0.1:{}", port);
    let listener =
        TcpListener::bind(&addr).map_err(|e| format!("failed to bind {}: {}", addr, e))?;
    let bound = listener
        .local_addr()
        .map_err(|e| format!("failed to read local_addr: {}", e))?;
    if port == 0 {
        println!("arc-ui listening on http://{}", bound);
    }
    serve_on(listener)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::thread;

    fn send_raw_http(port: u16, raw_req: &str) -> String {
        let mut stream =
            TcpStream::connect(format!("127.0.0.1:{}", port)).expect("connect to test server");
        stream
            .write_all(raw_req.as_bytes())
            .expect("write raw request");
        let mut resp = String::new();
        stream.read_to_string(&mut resp).expect("read response");
        resp
    }

    #[test]
    fn serves_shell_status_mermaid_slash_models_releases_and_prompt_endpoints() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind ephemeral port");
        let port = listener.local_addr().expect("local addr").port();
        thread::spawn(move || {
            let _ = serve_on(listener);
        });

        let root_resp = send_raw_http(
            port,
            "GET /?theme=dark&surface=settings&skip_intro=1 HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
        );
        assert!(root_resp.starts_with("HTTP/1.1 200 OK"));
        assert!(root_resp.contains("<!doctype html>"));
        assert!(root_resp.contains("data-theme=\"dark\""));
        assert!(root_resp.contains("Current version"));
        assert!(root_resp.contains(env!("CARGO_PKG_VERSION")));

        let status_resp =
            send_raw_http(port, "GET /api/status HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
        assert!(status_resp.starts_with("HTTP/1.1 200 OK"));
        assert!(status_resp.contains("\"ok\":true"));
        assert!(status_resp.contains("\"name\":\"arc-ui\""));
        assert!(status_resp.contains(&format!("\"version\":\"{}\"", env!("CARGO_PKG_VERSION"))));
        assert!(status_resp.contains("\"views\":5"));
        assert!(!root_resp.contains("data-view=\"Cammut\""));
        assert!(status_resp.contains("\"slashCommands\":19"));
        assert!(status_resp.contains("\"introMs\":7400"));

        let slash_resp =
            send_raw_http(port, "GET /api/slash HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
        assert!(slash_resp.starts_with("HTTP/1.1 200 OK"));
        assert!(slash_resp.contains("\"count\":19"));
        assert!(slash_resp.contains("AgentRun, Codex CLI, or Databricks"));

        let models_resp =
            send_raw_http(port, "GET /api/models HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
        assert!(models_resp.starts_with("HTTP/1.1 200 OK"));
        assert!(models_resp.contains("Muse Code"));
        assert!(models_resp.contains("A2API (Gemini App)"));

        let releases_resp =
            send_raw_http(port, "GET /api/releases HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
        assert!(releases_resp.starts_with("HTTP/1.1 200 OK"));
        assert!(releases_resp.contains("\"dshDependency\":false"));
        assert!(releases_resp.contains("\"donutbrowser\""));

        // DNS-rebinding Host header must fail closed on GET and POST
        let dns_rebind_403 = send_raw_http(
            port,
            &format!("GET /api/sessions HTTP/1.1\r\nHost: evil.example:{}\r\n\r\n", port),
        );
        assert!(dns_rebind_403.starts_with("HTTP/1.1 403 Forbidden"));

        // Terminal endpoint must fail closed without X-Arc-Ui-Token even if explicitlyApproved: true
        let approved_term = r#"{"command":"arc --version","explicitlyApproved":true}"#;
        let missing_tok_403 = send_raw_http(
            port,
            &format!(
                "POST /api/terminal HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                port,
                approved_term.len(),
                approved_term
            ),
        );
        assert!(missing_tok_403.starts_with("HTTP/1.1 403 Forbidden"));

        // Terminal endpoint must also fail closed with valid X-Arc-Ui-Token when explicitlyApproved is missing
        let unapproved_term = r#"{"command":"echo nope"}"#;
        let tok = ui_session_token();
        let term_403 = send_raw_http(
            port,
            &format!(
                "POST /api/terminal HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nContent-Type: application/json\r\nX-Arc-Ui-Token: {}\r\nContent-Length: {}\r\n\r\n{}",
                port,
                tok,
                unapproved_term.len(),
                unapproved_term
            ),
        );
        assert!(term_403.starts_with("HTTP/1.1 403 Forbidden"));

        // Form Content-Type (text/plain) POST must fail closed with 415 Unsupported Media Type
        let form_415 = send_raw_http(
            port,
            &format!(
                "POST /api/terminal HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nContent-Type: text/plain\r\nX-Arc-Ui-Token: {}\r\nContent-Length: {}\r\n\r\n{}",
                port,
                tok,
                approved_term.len(),
                approved_term
            ),
        );
        assert!(form_415.starts_with("HTTP/1.1 415 Unsupported Media Type"));

        // Cross-origin and cross-port localhost POST must both fail closed with 403 Forbidden
        let csrf_403 = send_raw_http(
            port,
            &format!(
                "POST /api/prose HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nOrigin: https://evil.example\r\nContent-Type: application/json\r\nX-Arc-Ui-Token: {}\r\nContent-Length: {}\r\n\r\n{}",
                port,
                tok,
                unapproved_term.len(),
                unapproved_term
            ),
        );
        assert!(csrf_403.starts_with("HTTP/1.1 403 Forbidden"));

        let wrong_port = if port == 3000 { 3001 } else { 3000 };
        let cross_port_403 = send_raw_http(
            port,
            &format!(
                "POST /api/terminal HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nOrigin: http://localhost:{}\r\nContent-Type: application/json\r\nX-Arc-Ui-Token: {}\r\nContent-Length: {}\r\n\r\n{}",
                port,
                wrong_port,
                tok,
                approved_term.len(),
                approved_term
            ),
        );
        assert!(cross_port_403.starts_with("HTTP/1.1 403 Forbidden"));

        // Valid same-port Origin + JSON Content-Type + X-Arc-Ui-Token succeeds on /api/prose
        let prose_ok_body = r#"{"text":"The runtime verified nineteen slash flags."}"#;
        let prose_200 = send_raw_http(
            port,
            &format!(
                "POST /api/prose HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nOrigin: http://127.0.0.1:{}\r\nContent-Type: application/json\r\nX-Arc-Ui-Token: {}\r\nContent-Length: {}\r\n\r\n{}",
                port,
                port,
                tok,
                prose_ok_body.len(),
                prose_ok_body
            ),
        );
        assert!(prose_200.starts_with("HTTP/1.1 200 OK"));

        let mermaid_resp = send_raw_http(
            port,
            "GET /api/mermaid?src=A%5BStart%5D%20--%3E%20B%5BCheck%5D HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
        );
        assert!(mermaid_resp.starts_with("HTTP/1.1 200 OK"));
        assert!(mermaid_resp.contains("<svg"));
        assert!(mermaid_resp.contains("Start"));
        assert!(mermaid_resp.contains("Check"));

        let bad_resp = send_raw_http(
            port,
            "GET /api/mermaid?src=bad%20syntax HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
        );
        assert!(bad_resp.starts_with("HTTP/1.1 400 Bad Request"));

        let cover_resp = send_raw_http(port, "GET /api/roam/cover HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
        assert!(cover_resp.starts_with("HTTP/1.1 200 OK"));
        assert!(cover_resp.contains("\"fallbackTimeoutMs\":8000"));

        let stale_ready = r#"{"generation":999999}"#;
        let stale_resp = send_raw_http(
            port,
            &format!(
                "POST /api/roam/cover/ready HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: http://127.0.0.1:{port}\r\nContent-Type: application/json\r\nX-Arc-Ui-Token: {tok}\r\nContent-Length: {}\r\n\r\n{stale_ready}",
                stale_ready.len()
            ),
        );
        assert!(stale_resp.starts_with("HTTP/1.1 409 Conflict"));

        let draft_body = r#"{"id":"d1","artifactId":"doc-srv","baseRevision":"rev-1","surface":"markdown","anchor":"h1","body":"Check parity"}"#;
        let draft_resp = send_raw_http(
            port,
            &format!(
                "POST /api/roam/reviews/draft HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: http://127.0.0.1:{port}\r\nContent-Type: application/json\r\nX-Arc-Ui-Token: {tok}\r\nContent-Length: {}\r\n\r\n{draft_body}",
                draft_body.len()
            ),
        );
        assert!(draft_resp.starts_with("HTTP/1.1 200 OK"));

        let stale_submit = r#"{"artifactId":"doc-srv","currentRevision":"rev-2"}"#;
        let conflict_resp = send_raw_http(
            port,
            &format!(
                "POST /api/roam/reviews/submit HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: http://127.0.0.1:{port}\r\nContent-Type: application/json\r\nX-Arc-Ui-Token: {tok}\r\nContent-Length: {}\r\n\r\n{stale_submit}",
                stale_submit.len()
            ),
        );
        assert!(conflict_resp.starts_with("HTTP/1.1 409 Conflict"));
        assert!(conflict_resp.contains("stale_anchor_conflict"));

        let ok_submit = r#"{"artifactId":"doc-srv","currentRevision":"rev-1"}"#;
        let ok_sub_resp = send_raw_http(
            port,
            &format!(
                "POST /api/roam/reviews/submit HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: http://127.0.0.1:{port}\r\nContent-Type: application/json\r\nX-Arc-Ui-Token: {tok}\r\nContent-Length: {}\r\n\r\n{ok_submit}",
                ok_submit.len()
            ),
        );
        assert!(ok_sub_resp.starts_with("HTTP/1.1 200 OK"));
        assert!(ok_sub_resp.contains("\"batchSha256\""));

        let pair_resp = send_raw_http(port, "GET /api/roam/pairing HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
        assert!(pair_resp.starts_with("HTTP/1.1 200 OK"));
        assert!(pair_resp.contains("\"channelBound\":true"));
        assert!(pair_resp.contains("\"zeroCookies\":true"));
        assert!(pair_resp.contains("<svg"));
    }
}
