use std::io::{self, BufRead, Write};
use serde_json::{json, Value};

use crate::VERSION;

pub fn handle_message(msg: &Value) -> Option<Value> {
    let jsonrpc = msg.get("jsonrpc").and_then(|v| v.as_str());
    if jsonrpc != Some("2.0") {
        return None;
    }

    let id = msg.get("id")?;
    if id.is_null() {
        return None;
    }

    let method = msg.get("method").and_then(|v| v.as_str()).unwrap_or("");
    match method {
        "initialize" => Some(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "protocolVersion": 1,
                "serverInfo": {
                    "name": "arc-runtime",
                    "version": VERSION
                },
                "capabilities": {}
            }
        })),
        "session/new" => Some(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "sessionId": "arc-session-1"
            }
        })),
        "session/cancel" => Some(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {}
        })),
        _ => Some(json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": {
                "code": -32601,
                "message": "method not found"
            }
        })),
    }
}

pub fn serve_stdio() -> Result<(), String> {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = stdout.lock();

    for line_res in stdin.lock().lines() {
        let line = line_res.map_err(|e| e.to_string())?;
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }

        match serde_json::from_str::<Value>(trimmed) {
            Ok(val) => {
                if let Some(resp) = handle_message(&val) {
                    let serialized = serde_json::to_string(&resp).map_err(|e| e.to_string())?;
                    writeln!(out, "{}", serialized).map_err(|e| e.to_string())?;
                    out.flush().map_err(|e| e.to_string())?;
                }
            }
            Err(_) => {
                let err_resp = json!({
                    "jsonrpc": "2.0",
                    "id": Value::Null,
                    "error": {
                        "code": -32700,
                        "message": "parse error"
                    }
                });
                let serialized = serde_json::to_string(&err_resp).map_err(|e| e.to_string())?;
                writeln!(out, "{}", serialized).map_err(|e| e.to_string())?;
                out.flush().map_err(|e| e.to_string())?;
            }
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_acp_handle_message() {
        let init = json!({"jsonrpc": "2.0", "id": 1, "method": "initialize"});
        let init_resp = handle_message(&init).expect("initialize response");
        assert_eq!(init_resp["result"]["serverInfo"]["name"], "arc-runtime");

        let sess = json!({"jsonrpc": "2.0", "id": 2, "method": "session/new"});
        let sess_resp = handle_message(&sess).expect("session/new response");
        assert_eq!(sess_resp["result"]["sessionId"], "arc-session-1");

        let unknown = json!({"jsonrpc": "2.0", "id": 3, "method": "unknown/method"});
        let unk_resp = handle_message(&unknown).expect("unknown error response");
        assert_eq!(unk_resp["error"]["code"], -32601);

        let notif = json!({"jsonrpc": "2.0", "method": "session/cancel"});
        assert!(handle_message(&notif).is_none());
    }
}