use serde_json::{json, Value};
use std::io::{self, BufRead, Write};

use crate::adapters::read_oauth_statuses;
use crate::session::SessionEngine;
use crate::slash::slash_command_specs;
use crate::VERSION;

pub struct AcpServer {
    engine: SessionEngine,
}

impl Default for AcpServer {
    fn default() -> Self {
        Self {
            engine: SessionEngine::default(),
        }
    }
}

impl AcpServer {
    pub fn new(engine: SessionEngine) -> Self {
        Self { engine }
    }

    pub fn handle(&self, msg: &Value) -> Option<Value> {
        let jsonrpc = msg.get("jsonrpc").and_then(|v| v.as_str());
        if jsonrpc != Some("2.0") {
            return None;
        }

        let id = msg.get("id")?;
        if id.is_null() {
            return None;
        }

        let method = msg.get("method").and_then(|v| v.as_str()).unwrap_or("");
        let params = msg.get("params").unwrap_or(&Value::Null);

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
                    "capabilities": {
                        "sessions": true,
                        "slashCommands": true,
                        "mcpTools": true,
                        "oauthProviders": true,
                        "proseGate": true,
                        "hohGate": true,
                    }
                }
            })),
            "session/new" => {
                if params.is_null() {
                    if let Ok(existing) = self.engine.load_session("arc-session-1") {
                        return Some(json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": existing
                        }));
                    }
                    return match self.engine.create_session_with_id(
                        Some("arc-session-1"),
                        "muse-wonder-full-1.0",
                        "ACP Session",
                    ) {
                        Ok(doc) => Some(json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": doc
                        })),
                        Err(e) => Some(rpc_error(id, -32000, &e)),
                    };
                }
                let model = params
                    .get("model")
                    .and_then(Value::as_str)
                    .unwrap_or("muse-wonder-full-1.0");
                let title = params
                    .get("title")
                    .and_then(Value::as_str)
                    .unwrap_or("ACP Session");
                match self.engine.create_session(model, title) {
                    Ok(doc) => Some(json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": doc
                    })),
                    Err(e) => Some(rpc_error(id, -32000, &e)),
                }
            }
            "session/load" => {
                let sid = params
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                match self.engine.load_session(sid) {
                    Ok(doc) => Some(json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": doc
                    })),
                    Err(e) => Some(rpc_error(id, -32001, &e)),
                }
            }
            "session/list" => Some(json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "sessions": self.engine.list_sessions()
                }
            })),
            "session/prompt" => {
                let sid = params
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let prompt = params
                    .get("prompt")
                    .or_else(|| params.get("text"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let upstream = params.get("upstreamUrl").and_then(Value::as_str);
                let cred = params.get("credential").and_then(Value::as_str);
                match self.engine.execute_prompt(sid, prompt, upstream, cred) {
                    Ok(res) => Some(json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": res
                    })),
                    Err(e) => Some(rpc_error(id, -32602, &e)),
                }
            }
            "session/cancel" => {
                if let Some(sid) = params.get("sessionId").and_then(Value::as_str) {
                    if !sid.is_empty() {
                        let _ = self.engine.cancel_session(sid);
                    }
                }
                Some(json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {}
                }))
            }
            "slash/list" => {
                let items: Vec<Value> = slash_command_specs()
                    .iter()
                    .map(|s| {
                        json!({
                            "name": s.name,
                            "command": format!("/{}", s.name),
                            "description": s.description,
                        })
                    })
                    .collect();
                Some(json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": { "commands": items }
                }))
            }
            "tools/list" => match self.engine.mcp().list_tools() {
                Ok(res) => Some(json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": res
                })),
                Err(e) => Some(rpc_error(id, -32002, &e)),
            },
            "tools/call" => {
                let name = params.get("name").and_then(Value::as_str).unwrap_or("");
                let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
                match self.engine.mcp().call_tool(name, args) {
                    Ok(res) => Some(json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": res
                    })),
                    Err(e) => Some(rpc_error(id, -32002, &e)),
                }
            }
            "oauth/list" => Some(json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "providers": read_oauth_statuses(self.engine.arc_home())
                }
            })),
            _ => Some(rpc_error(id, -32601, "method not found")),
        }
    }
}

fn rpc_error(id: &Value, code: i32, message: &str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": {
            "code": code,
            "message": message
        }
    })
}

pub fn handle_message(msg: &Value) -> Option<Value> {
    AcpServer::default().handle(msg)
}

pub fn serve_stdio() -> Result<(), String> {
    let server = AcpServer::default();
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
                if let Some(resp) = server.handle(&val) {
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
    use std::env;
    use std::fs;

    #[test]
    fn test_acp_handle_message() {
        let init = json!({"jsonrpc": "2.0", "id": 1, "method": "initialize"});
        let init_resp = handle_message(&init).expect("initialize response");
        assert_eq!(init_resp["result"]["serverInfo"]["name"], "arc-runtime");

        let sess = json!({"jsonrpc": "2.0", "id": 2, "method": "session/new"});
        let tmp = { let p = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../build/test-tmp"); let _ = std::fs::create_dir_all(&p); p }.join(format!("arc-acp-null-params-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let srv = AcpServer::new(SessionEngine::new(&tmp, "."));
        let sess_resp = srv.handle(&sess).expect("session/new response");
        assert_eq!(sess_resp["result"]["sessionId"], "arc-session-1");
        let follow = srv
            .handle(&json!({
                "jsonrpc": "2.0",
                "id": 21,
                "method": "session/prompt",
                "params": { "sessionId": "arc-session-1", "prompt": "/muse hello" }
            }))
            .expect("follow-up prompt on null-params session/new must succeed");
        assert_eq!(follow["result"]["ok"], true);
        let sess_repeat = srv.handle(&sess).expect("repeat null-params session/new response");
        assert_eq!(sess_repeat["result"]["sessionId"], "arc-session-1");
        assert!(
            !sess_repeat["result"]["messages"].as_array().unwrap().is_empty(),
            "repeat null-params session/new must preserve stored messages"
        );
        let _ = fs::remove_dir_all(&tmp);

        let unknown = json!({"jsonrpc": "2.0", "id": 3, "method": "unknown/method"});
        let unk_resp = handle_message(&unknown).expect("unknown error response");
        assert_eq!(unk_resp["error"]["code"], -32601);

        let notif = json!({"jsonrpc": "2.0", "method": "session/cancel"});
        assert!(handle_message(&notif).is_none());
    }

    #[test]
    fn test_acp_stateful_session_slash_and_mcp_methods() {
        let tmp = { let p = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../build/test-tmp"); let _ = std::fs::create_dir_all(&p); p }.join(format!("arc-acp-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let server = AcpServer::new(SessionEngine::new(&tmp, "."));

        let slash_resp = server
            .handle(&json!({"jsonrpc": "2.0", "id": 10, "method": "slash/list"}))
            .unwrap();
        assert_eq!(
            slash_resp["result"]["commands"].as_array().unwrap().len(),
            19
        );

        let created = server
            .handle(&json!({
                "jsonrpc": "2.0",
                "id": 11,
                "method": "session/new",
                "params": { "model": "muse-wonder-full-1.0", "title": "ACP Test" }
            }))
            .unwrap();
        let sid = created["result"]["sessionId"].as_str().unwrap().to_string();

        let prompt_resp = server
            .handle(&json!({
                "jsonrpc": "2.0",
                "id": 12,
                "method": "session/prompt",
                "params": {
                    "sessionId": sid,
                    "prompt": "/muse /goal Verify R4b ACP execution"
                }
            }))
            .unwrap();
        assert_eq!(prompt_resp["result"]["ok"], true);
        assert!(prompt_resp["result"]["response"]
            .as_str()
            .unwrap()
            .contains("[DP1 /muse]"));

        let tools_resp = server
            .handle(&json!({"jsonrpc": "2.0", "id": 13, "method": "tools/list"}))
            .unwrap();
        assert!(tools_resp["result"]["tools"].as_array().unwrap().len() >= 18);

        let _ = fs::remove_dir_all(&tmp);
    }
}
