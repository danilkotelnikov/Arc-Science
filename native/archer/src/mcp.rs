#![forbid(unsafe_code)]

//! Pure-Rust stdio Model Context Protocol (MCP) server for Archer Skydive & Arc Donut (`archer mcp`).
//!
//! Speaks newline-delimited JSON-RPC 2.0 (`protocolVersion: "2024-11-05"`) with bounded 2 MiB line
//! framing (matching `arc-kit-mcp`), exposing 9 fast native computer-use and isolated CDP browser tools.

use crate::policy::{default_arc_home, permissions_file, Permissions};
use crate::server::handle_command_with_home;
use serde_json::{json, Value};
use std::io::{self, BufRead, BufReader, BufWriter, Write};
use std::path::Path;

pub const MCP_PROTOCOL_VERSION: &str = "2024-11-05";
pub const MAX_MCP_LINE_BYTES: usize = 2 * 1024 * 1024;

pub fn mcp_tool_definitions() -> Value {
    json!([
        {
            "name": "archer_status",
            "description": "Report Archer Skydive computer-use status, emergency-stop state, persisted default-deny permissions, and Arc Donut CDP status.",
            "inputSchema": {
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }
        },
        {
            "name": "archer_windows",
            "description": "List visible desktop windows (HWND, PID, process name, redacted title, role, bounds) without taking focus. Sensitive password/vault windows are excluded.",
            "inputSchema": {
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }
        },
        {
            "name": "archer_observe",
            "description": "Capture a Skydive-fast Win32/ARIA control tree for a target window (by app name, title substring, pid, or hwnd) in the background, returning snapshot-scoped '<captureId>:<index>' tokens (c1:0, c1:1...) and 64-bit treeHash.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "app": { "type": "string", "description": "Target process name or window title substring (e.g. 'notepad', 'calc'). Omit for foreground window." },
                    "hwnd": { "type": "integer", "description": "Explicit target top-level HWND." },
                    "pid": { "type": "integer", "description": "Explicit target process ID." },
                    "maxElements": { "type": "integer", "description": "Maximum controls to harvest (1..1000, default 250)." },
                    "includeFrameHash": { "type": "boolean", "description": "Also compute PrintWindow background pixel hash when desktopCapture is permitted." },
                    "explicitlyApproved": { "type": "boolean", "description": "Per-call operator approval flag when includeFrameHash is true." }
                },
                "additionalProperties": false
            }
        },
        {
            "name": "archer_act",
            "description": "Execute a multi-step compiled Skydive desktop plan locally in Rust (click, invoke, type, key, scroll, wait_text, wait_text_gone, wait_hash_change, locate_click, close_window, sleep) via non-intrusive background messages without moving the user's cursor.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "app": { "type": "string", "description": "Target process name or window title substring." },
                    "hwnd": { "type": "integer", "description": "Target window handle." },
                    "pid": { "type": "integer", "description": "Target process ID." },
                    "explicitlyApproved": { "type": "boolean", "description": "Mandatory per-call operator approval for desktop input." },
                    "allowBriefFocus": { "type": "boolean", "description": "Allow brief cursor-restoring foreground fallback if target is a non-CDP surface." },
                    "steps": {
                        "type": "array",
                        "description": "Ordered Skydive steps (1..32).",
                        "items": {
                            "type": "object",
                            "properties": {
                                "op": { "type": "string", "enum": ["click", "invoke", "type", "key", "scroll", "wait_text", "wait_text_gone", "wait_hash_change", "locate_click", "close_window", "sleep"] },
                                "token": { "type": "string", "description": "Snapshot-scoped element token from archer_observe (e.g. 'c1:2')." },
                                "label": { "type": "string", "description": "Fallback control label match." },
                                "x": { "type": "integer" },
                                "y": { "type": "integer" },
                                "button": { "type": "string", "enum": ["left", "right", "middle"] },
                                "text": { "type": "string" },
                                "key": { "type": "string" },
                                "delta": { "type": "integer" },
                                "instruction": { "type": "string", "description": "Visual grounding target for locate_click." },
                                "fromHash": { "type": "string" },
                                "timeoutMs": { "type": "integer" },
                                "pollMs": { "type": "integer" },
                                "ms": { "type": "integer" }
                            },
                            "required": ["op"],
                            "additionalProperties": true
                        }
                    }
                },
                "required": ["explicitlyApproved", "steps"],
                "additionalProperties": false
            }
        },
        {
            "name": "archer_run",
            "description": "Launch a desktop application by executable name or path without a shell, then return pid so archer_observe can attach. Requires persisted input permission.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "app": { "type": "string", "description": "Executable name or absolute path, for example notepad.exe." },
                    "args": { "type": "array", "items": { "type": "string" }, "description": "Optional argv list. No shell expansion." },
                    "cwd": { "type": "string", "description": "Optional working directory." },
                    "explicitlyApproved": { "type": "boolean", "description": "Optional when persisted input permission is already granted." }
                },
                "required": ["app"],
                "additionalProperties": false
            }
        },
        {
            "name": "archer_stop",
            "description": "Trigger immediate atomic emergency stop across all Archer Skydive plans, or clear emergency stop when resume=true and explicitlyApproved=true.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "resume": { "type": "boolean", "description": "Set true to clear emergency stop (requires explicitlyApproved: true)." },
                    "explicitlyApproved": { "type": "boolean" }
                },
                "additionalProperties": false
            }
        },
        {
            "name": "donut_profiles",
            "description": "List isolated Arc Donut browser profiles (persistent, personal, a2api, research, darkwebinformer, tor, or custom) and redacted cookie session summaries.",
            "inputSchema": {
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }
        },
        {
            "name": "donut_observe",
            "description": "Observe an isolated Arc Donut browser profile over pure-Rust loopback CDP, returning snapshot-scoped 'd<seq>:<index>' tokens (d1:0, d1:1...), compact ARIA/DOM axText, redacted textExcerpt, and 64-bit domHash.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "profileId": { "type": "string", "description": "Target Donut profile id (default 'research')." },
                    "url": { "type": "string", "description": "Optional initial http(s) URL if launching a cold profile." },
                    "headless": { "type": "boolean", "description": "Launch headless if profile is not yet running (default true for 'research', false otherwise)." },
                    "maxElements": { "type": "integer", "description": "Maximum interactive DOM elements to harvest (1..600, default 200)." }
                },
                "additionalProperties": false
            }
        },
        {
            "name": "donut_act",
            "description": "Execute a multi-step compiled browser JIT plan over a single persistent CDP WebSocket in an isolated Arc Donut profile (goto, click, fill, type, select, press, scroll, wait_selector, wait_text, wait_text_gone, extract, sync_cookies).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "profileId": { "type": "string", "description": "Target Donut profile id (default 'research')." },
                    "headless": { "type": "boolean", "description": "Headless mode if launching cold profile." },
                    "explicitlyApproved": { "type": "boolean", "description": "Mandatory per-call operator approval for Donut browser actions." },
                    "steps": {
                        "type": "array",
                        "description": "Ordered browser JIT steps (1..32).",
                        "items": {
                            "type": "object",
                            "properties": {
                                "op": { "type": "string", "enum": ["goto", "navigate", "click", "fill", "type", "select", "press", "scroll", "wait_selector", "wait_text", "wait_text_gone", "extract", "sync_cookies"] },
                                "url": { "type": "string" },
                                "token": { "type": "string", "description": "Snapshot-scoped element token from donut_observe (e.g. 'd1:0')." },
                                "selector": { "type": "string", "description": "CSS selector." },
                                "text": { "type": "string" },
                                "value": { "type": "string" },
                                "key": { "type": "string" },
                                "dx": { "type": "integer" },
                                "dy": { "type": "integer" },
                                "attribute": { "type": "string", "description": "For extract: 'text', 'value', 'href', 'title', 'aria-label'." },
                                "as": { "type": "string", "description": "Key name for extracted result." },
                                "timeoutMs": { "type": "integer" }
                            },
                            "required": ["op"],
                            "additionalProperties": true
                        }
                    }
                },
                "required": ["explicitlyApproved", "steps"],
                "additionalProperties": false
            }
        },
        {
            "name": "donut_run",
            "description": "Start an isolated Arc Donut profile, optionally opening an http(s) URL, without taking desktop focus.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "profileId": { "type": "string", "description": "Target Donut profile id (default 'research')." },
                    "url": { "type": "string", "description": "Optional http(s) URL to open after launch." },
                    "headless": { "type": "boolean", "description": "Launch headless when the profile is cold." },
                    "explicitlyApproved": { "type": "boolean" }
                },
                "additionalProperties": false
            }
        },
        {
            "name": "donut_close",
            "description": "Stop an isolated Arc Donut profile and release its warm CDP tab.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "profileId": { "type": "string", "description": "Target Donut profile id (default 'research')." },
                    "explicitlyApproved": { "type": "boolean" }
                },
                "additionalProperties": false
            }
        },
        {
            "name": "donut_storage_state",
            "description": "Inspect redacted cookie session state (cookie count, cookie names, Google session readiness) for an isolated Arc Donut profile without exposing raw cookie values.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "profile": { "type": "string", "description": "Donut profile name or id (default 'a2api')." }
                },
                "additionalProperties": false
            }
        }
    ])
}

fn load_mcp_permissions(arc_home: Option<&Path>) -> Permissions {
    match arc_home.map(Path::to_path_buf).or_else(default_arc_home) {
        Some(home) => Permissions::load_from(&permissions_file(&home)),
        None => Permissions::default(),
    }
}

fn with_mcp_session_approval(args: &Value, granted: bool) -> Value {
    let mut clean = args.clone();
    if granted {
        if let Some(obj) = clean.as_object_mut() {
            obj.entry("explicitlyApproved".to_string()).or_insert(json!(true));
        }
    }
    clean
}

fn dispatch_mcp_tool(name: &str, args: &Value, arc_home: Option<&Path>) -> (bool, Value) {
    let perms = load_mcp_permissions(arc_home);
    let input_args = with_mcp_session_approval(args, perms.input);
    let (rpc_method, rpc_params) = match name {
        "archer_status" => ("status", json!({})),
        "archer_windows" | "skydive_windows" => ("skydive.windows", json!({})),
        "archer_observe" | "skydive_observe" => ("skydive.observe", args.clone()),
        "archer_act" | "skydive_act" => ("skydive.act", input_args),
        "archer_run" => ("desktop.launch", input_args),
        "archer_stop" => {
            if args.get("resume").and_then(Value::as_bool).unwrap_or(false) {
                ("skydive.resume", input_args)
            } else {
                ("skydive.stop", json!({}))
            }
        }
        "donut_profiles" => ("browser.profiles", json!({})),
        "donut_observe" => {
            let mut clean = args.clone();
            if let Some(obj) = clean.as_object_mut() {
                obj.remove("wsUrl");
            }
            ("browser.observe", clean)
        }
        "donut_act" => {
            let mut clean = input_args;
            if let Some(obj) = clean.as_object_mut() {
                obj.remove("wsUrl");
            }
            ("browser.act", clean)
        }
        "donut_run" => ("browser.run", input_args),
        "donut_close" => ("browser.stop", input_args),
        "donut_storage_state" => ("browser.storageState", args.clone()),
        other => {
            return (
                true,
                json!({ "ok": false, "error": format!("unknown Archer MCP tool: {other}") }),
            );
        }
    };

    let rpc = handle_command_with_home(
        &json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": rpc_method,
            "params": rpc_params,
        }),
        arc_home,
    );

    if let Some(err) = rpc.get("error") {
        let msg = err
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("Archer command failed");
        (true, json!({ "ok": false, "error": msg }))
    } else {
        (false, rpc.get("result").cloned().unwrap_or_else(|| json!({ "ok": true })))
    }
}

pub fn handle_mcp_line(line: &str, arc_home: Option<&Path>) -> Option<String> {
    let msg: Value = match serde_json::from_str(line) {
        Ok(v) => v,
        Err(err) => {
            return Some(
                json!({
                    "jsonrpc": "2.0",
                    "id": null,
                    "error": { "code": -32700, "message": format!("Parse error: {err}") }
                })
                .to_string(),
            );
        }
    };

    let has_id = msg.get("id").is_some();
    let id = msg.get("id").cloned().unwrap_or(Value::Null);
    let method = msg.get("method").and_then(Value::as_str).unwrap_or("");
    let params = msg.get("params").cloned().unwrap_or_else(|| json!({}));

    if !has_id || method.starts_with("notifications/") {
        return None;
    }

    let response = match method {
        "initialize" => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "protocolVersion": MCP_PROTOCOL_VERSION,
                "capabilities": {
                    "tools": { "listChanged": false }
                },
                "serverInfo": {
                    "name": "archer-skydive-mcp",
                    "version": crate::VERSION
                }
            }
        }),
        "ping" => json!({ "jsonrpc": "2.0", "id": id, "result": {} }),
        "tools/list" => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": { "tools": mcp_tool_definitions() }
        }),
        "tools/call" => {
            let Some(tool_name) = params.get("name").and_then(Value::as_str) else {
                return Some(
                    json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "error": { "code": -32602, "message": "Missing tool name in tools/call" }
                    })
                    .to_string(),
                );
            };
            let args = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            let (is_error, payload) = dispatch_mcp_tool(tool_name, &args, arc_home);
            let rendered = serde_json::to_string_pretty(&payload).unwrap_or_else(|_| payload.to_string());
            json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "isError": is_error,
                    "content": [{ "type": "text", "text": rendered }],
                    "structuredContent": payload
                }
            })
        }
        other => json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": -32601, "message": format!("Method not found: {other}") }
        }),
    };

    Some(response.to_string())
}

enum LineFrame {
    Eof,
    Line(Vec<u8>),
    Overflow,
}

fn read_bounded_line<R: BufRead>(reader: &mut R, max_bytes: usize) -> io::Result<LineFrame> {
    let mut out = Vec::new();
    let mut overflow = false;
    loop {
        let buf = reader.fill_buf()?;
        if buf.is_empty() {
            if out.is_empty() && !overflow {
                return Ok(LineFrame::Eof);
            }
            break;
        }
        if let Some(pos) = buf.iter().position(|&b| b == b'\n') {
            if !overflow {
                if out.len() + pos > max_bytes {
                    overflow = true;
                    out.clear();
                } else {
                    out.extend_from_slice(&buf[..pos]);
                }
            }
            reader.consume(pos + 1);
            break;
        }
        if !overflow {
            if out.len() + buf.len() > max_bytes {
                overflow = true;
                out.clear();
            } else {
                out.extend_from_slice(buf);
            }
        }
        let consumed = buf.len();
        reader.consume(consumed);
    }
    if overflow {
        Ok(LineFrame::Overflow)
    } else {
        Ok(LineFrame::Line(out))
    }
}

pub fn serve_stdio() -> Result<(), String> {
    let result = serve_stdio_loop();
    let _ = crate::cdp::global_donut_engine().stop_all();
    result
}

fn serve_stdio_loop() -> Result<(), String> {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut reader = BufReader::new(stdin.lock());
    let mut writer = BufWriter::new(stdout.lock());

    loop {
        match read_bounded_line(&mut reader, MAX_MCP_LINE_BYTES) {
            Ok(LineFrame::Eof) => {
                break;
            }
            Ok(LineFrame::Overflow) => {
                let err = json!({
                    "jsonrpc": "2.0",
                    "id": null,
                    "error": { "code": -32700, "message": "MCP request line exceeded 2 MiB maximum" }
                })
                .to_string();
                writeln!(writer, "{err}").map_err(|e| e.to_string())?;
                writer.flush().map_err(|e| e.to_string())?;
            }
            Ok(LineFrame::Line(mut bytes)) => {
                if bytes.last() == Some(&b'\r') {
                    bytes.pop();
                }
                if bytes.iter().all(|b| b.is_ascii_whitespace()) {
                    continue;
                }
                match std::str::from_utf8(&bytes) {
                    Ok(line) => {
                        if let Some(resp) = handle_mcp_line(line, None) {
                            writeln!(writer, "{resp}").map_err(|e| e.to_string())?;
                            writer.flush().map_err(|e| e.to_string())?;
                        }
                    }
                    Err(_) => {
                        let err = json!({
                            "jsonrpc": "2.0",
                            "id": null,
                            "error": { "code": -32700, "message": "MCP request line is not valid UTF-8" }
                        })
                        .to_string();
                        writeln!(writer, "{err}").map_err(|e| e.to_string())?;
                        writer.flush().map_err(|e| e.to_string())?;
                    }
                }
            }
            Err(e) => return Err(format!("MCP stdio read error: {e}")),
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mcp_handshake_tools_list_and_default_deny_tool_calls_work() {
        let init = handle_mcp_line(
            r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"test","version":"1.0"}}}"#,
            None,
        )
        .unwrap();
        let init_v: Value = serde_json::from_str(&init).unwrap();
        assert_eq!(init_v["result"]["protocolVersion"], "2024-11-05");
        assert_eq!(init_v["result"]["serverInfo"]["name"], "archer-skydive-mcp");

        // Notifications must produce no response frame
        assert!(handle_mcp_line(r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#, None).is_none());

        let list = handle_mcp_line(r#"{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}"#, None).unwrap();
        let list_v: Value = serde_json::from_str(&list).unwrap();
        let tools = list_v["result"]["tools"].as_array().unwrap();
        assert_eq!(tools.len(), 12);
        let names: Vec<&str> = tools.iter().filter_map(|t| t["name"].as_str()).collect();
        assert!(names.contains(&"archer_observe"));
        assert!(names.contains(&"archer_run"));
        assert!(names.contains(&"donut_run"));
        assert!(names.contains(&"donut_close"));

        let alias = handle_mcp_line(
            r#"{"jsonrpc":"2.0","id":9,"method":"tools/call","params":{"name":"skydive_windows","arguments":{}}}"#,
            None,
        )
        .unwrap();
        let alias_v: Value = serde_json::from_str(&alias).unwrap();
        assert_ne!(
            alias_v["result"]["structuredContent"]["error"].as_str().unwrap_or(""),
            "unknown Archer MCP tool: skydive_windows"
        );

        let home = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../build/test-tmp")
            .join(format!("archer-mcp-test-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&home);

        let status = handle_mcp_line(
            r#"{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"archer_status","arguments":{}}}"#,
            Some(&home),
        )
        .unwrap();
        let status_v: Value = serde_json::from_str(&status).unwrap();
        assert_eq!(status_v["result"]["isError"], false);
        assert_eq!(status_v["result"]["structuredContent"]["skydive"]["enabled"], true);

        // Default-deny must return isError: true on archer_act when permissions are not granted
        let denied = handle_mcp_line(
            r#"{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"archer_act","arguments":{"explicitlyApproved":true,"steps":[{"op":"click","x":10,"y":10}]}}}"#,
            Some(&home),
        )
        .unwrap();
        let denied_v: Value = serde_json::from_str(&denied).unwrap();
        assert_eq!(denied_v["result"]["isError"], true);

        let _ = std::fs::remove_dir_all(&home);
    }
}
