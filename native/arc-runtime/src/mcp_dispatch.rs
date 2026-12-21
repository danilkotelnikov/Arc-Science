use arc_kit_mcp::ArcKitServer;
use serde_json::{json, Value};
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

fn is_loopback_host_port(host_port: &str) -> bool {
    let trimmed = host_port.trim();
    if let Some(after_bracket) = trimmed.strip_prefix('[') {
        if let Some(end) = after_bracket.find(']') {
            let host = &after_bracket[..end];
            let port_part = &after_bracket[end + 1..];
            return host == "::1"
                && port_part
                    .strip_prefix(':')
                    .and_then(|p| p.parse::<u16>().ok())
                    .is_some_and(|p| p > 0);
        }
        return false;
    }
    let Some((host, port_str)) = trimmed.split_once(':') else {
        return false;
    };
    let port_ok = port_str.parse::<u16>().ok().is_some_and(|p| p > 0);
    port_ok && (host == "127.0.0.1" || host.eq_ignore_ascii_case("localhost"))
}

fn decode_http_chunked(raw: &str) -> Result<String, String> {
    let bytes = raw.as_bytes();
    let mut out: Vec<u8> = Vec::new();
    let mut pos = 0usize;
    loop {
        let Some(rel) = bytes.get(pos..).and_then(|r| r.windows(2).position(|w| w == b"\r\n")) else {
            return Err("truncated chunked MCP body".to_string());
        };
        let line_end = pos + rel;
        let size_line = std::str::from_utf8(&bytes[pos..line_end])
            .map_err(|_| "invalid chunk header".to_string())?;
        let hex_part = size_line.split(';').next().unwrap_or("").trim();
        let size = usize::from_str_radix(hex_part, 16)
            .map_err(|_| "invalid hex chunk size".to_string())?;
        pos = line_end + 2;
        if size == 0 {
            return String::from_utf8(out).map_err(|e| format!("invalid utf8 chunked body: {e}"));
        }
        if pos.checked_add(size).is_none_or(|end| end + 2 > bytes.len()) {
            return Err("chunk exceeds MCP response length".to_string());
        }
        out.extend_from_slice(&bytes[pos..pos + size]);
        pos += size;
        if bytes.get(pos..pos + 2) != Some(b"\r\n") {
            return Err("missing chunk CRLF terminator".to_string());
        }
        pos += 2;
    }
}

fn parse_mcp_http_payload(head: &str, raw_body: &str) -> Result<Value, String> {
    let is_chunked = head.lines().any(|l| {
        let lower = l.to_ascii_lowercase();
        lower.starts_with("transfer-encoding:") && lower.contains("chunked")
    });
    let is_sse = head.lines().any(|l| {
        let lower = l.to_ascii_lowercase();
        lower.starts_with("content-type:") && lower.contains("text/event-stream")
    });
    let body_str = if is_chunked {
        decode_http_chunked(raw_body)?
    } else {
        raw_body.to_string()
    };
    if is_sse {
        let mut last_json: Option<Value> = None;
        for line in body_str.lines() {
            if let Some(data) = line.trim_start().strip_prefix("data:") {
                let payload = data.trim();
                if !payload.is_empty() && payload != "[DONE]" {
                    if let Ok(val) = serde_json::from_str::<Value>(payload) {
                        last_json = Some(val);
                    }
                }
            }
        }
        return last_json.ok_or_else(|| "no JSON-RPC event found in SSE MCP response".to_string());
    }
    serde_json::from_str::<Value>(body_str.trim())
        .map_err(|e| format!("invalid MCP HTTP JSON response: {e}"))
}
#[derive(Clone)]
pub struct McpDispatcher {
    kit: Arc<ArcKitServer>,
}

impl Default for McpDispatcher {
    fn default() -> Self {
        Self::new(std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")))
    }
}

impl McpDispatcher {
    pub fn new(workspace_root: impl Into<PathBuf>) -> Self {
        Self {
            kit: Arc::new(ArcKitServer::with_root(workspace_root)),
        }
    }

    pub fn list_tools(&self) -> Result<Value, String> {
        let req = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/list",
            "params": {}
        });
        let resp = self
            .kit
            .handle_value(req)
            .ok_or_else(|| "arc-kit-mcp returned no response for tools/list".to_string())?;
        if let Some(err) = resp.get("error") {
            return Err(format!("MCP tools/list error: {err}"));
        }
        Ok(resp["result"].clone())
    }

    pub fn call_tool(&self, name: &str, arguments: Value) -> Result<Value, String> {
        let req = json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {
                "name": name,
                "arguments": arguments,
            }
        });
        let resp = self
            .kit
            .handle_value(req)
            .ok_or_else(|| format!("arc-kit-mcp returned no response for {name}"))?;
        if let Some(err) = resp.get("error") {
            return Err(format!(
                "MCP tool error ({}): {}",
                err.get("code").and_then(Value::as_i64).unwrap_or(-1),
                err.get("message").and_then(Value::as_str).unwrap_or("unknown")
            ));
        }
        let result = &resp["result"];
        let is_error = result.get("isError").and_then(Value::as_bool).unwrap_or(false);
        let parsed_text = result
            .pointer("/content/0/text")
            .and_then(Value::as_str)
            .and_then(|txt| serde_json::from_str::<Value>(txt).ok())
            .unwrap_or_else(|| result.clone());
        Ok(json!({
            "ok": !is_error,
            "tool": name,
            "isError": is_error,
            "payload": parsed_text,
        }))
    }

    /// Dispatch a JSON-RPC 2.0 MCP call to a local HTTP MCP endpoint (e.g. `127.0.0.1:7424/cammut/mcp`).
    pub fn call_http_mcp(
        &self,
        host_port: &str,
        path: &str,
        gateway_token: Option<&str>,
        tool_name: &str,
        arguments: Value,
    ) -> Result<Value, String> {
        if !is_loopback_host_port(host_port) {
            return Err(format!(
                "MCP HTTP dispatch requires loopback host:port, rejected {host_port}"
            ));
        }
        if !path.starts_with('/') || path.contains(['\r', '\n', ' ']) {
            return Err("invalid MCP HTTP path".to_string());
        }
        let rpc_body = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": tool_name,
                "arguments": arguments,
            }
        })
        .to_string();

        let mut stream = TcpStream::connect(host_port)
            .map_err(|e| format!("MCP HTTP connect failed ({host_port}): {e}"))?;
        let _ = stream.set_read_timeout(Some(Duration::from_secs(240)));
        let _ = stream.set_write_timeout(Some(Duration::from_secs(30)));

        let mut req = format!(
            "POST {path} HTTP/1.1\r\nHost: {host_port}\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\n"
        );
        if let Some(tok) = gateway_token.filter(|t| !t.trim().is_empty()) {
            req.push_str(&format!("X-Arc-Gateway-Token: {}\r\n", tok.trim()));
        }
        req.push_str(&format!(
            "Content-Length: {}\r\nConnection: close\r\n\r\n{}",
            rpc_body.len(),
            rpc_body
        ));
        stream
            .write_all(req.as_bytes())
            .map_err(|e| format!("MCP HTTP write failed: {e}"))?;
        let mut raw = Vec::new();
        stream
            .read_to_end(&mut raw)
            .map_err(|e| format!("MCP HTTP read failed: {e}"))?;
        let text = String::from_utf8_lossy(&raw);
        let (head, body) = text.split_once("\r\n\r\n").unwrap_or((&text, ""));
        let status: u16 = head
            .lines()
            .next()
            .and_then(|l| l.split_whitespace().nth(1))
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);
        if !(200..300).contains(&status) {
            return Err(format!("MCP HTTP endpoint returned status {status}"));
        }
        parse_mcp_http_payload(head, body)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dispatches_in_process_arc_kit_mcp_tools() {
        let dispatcher = McpDispatcher::default();
        let listed = dispatcher.list_tools().expect("list tools");
        let tools = listed["tools"].as_array().expect("tools array");
        assert!(tools.len() >= 18);

        let prose_ok = dispatcher
            .call_tool(
                "prose.check",
                json!({ "text": "The compiler verified every workspace crate.\n" }),
            )
            .expect("call prose.check");
        assert_eq!(prose_ok["ok"], true);
        assert_eq!(prose_ok["payload"]["ok"], true);

        let mem_ret = dispatcher
            .call_tool(
                "memory.retain",
                json!({
                    "text": "Pure-Rust R4b MCP dispatcher verified.",
                    "tags": ["project:arc-harness", "topic:r4b"]
                }),
            )
            .expect("call memory.retain");
        assert_eq!(mem_ret["ok"], true);

        let mem_rec = dispatcher
            .call_tool("memory.recall", json!({ "query": "R4b MCP dispatcher" }))
            .expect("call memory.recall");
        assert_eq!(
            mem_rec["payload"]["notes"].as_array().unwrap().len(),
            1
        );
    }

    #[test]
    fn mcp_http_guards_non_loopback_and_decodes_chunked_and_sse() {
        let dispatcher = McpDispatcher::default();
        let blocked = dispatcher.call_http_mcp(
            "198.51.100.10:7424",
            "/cammut/mcp",
            None,
            "hindsight/recall",
            json!({}),
        );
        assert!(blocked.is_err());

        let chunked_head = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Type: application/json";
        let payload = r#"{"jsonrpc":"2.0","id":1,"result":{"ok":true}}"#;
        let chunked_body = format!("{:x}\r\n{}\r\n0\r\n\r\n", payload.len(), payload);
        let decoded = parse_mcp_http_payload(chunked_head, &chunked_body).expect("decode chunked");
        assert_eq!(decoded["result"]["ok"], true);

        let sse_head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream";
        let sse_body = "event: message\r\ndata: {\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"sse\":true}}\r\n\r\n";
        let decoded_sse = parse_mcp_http_payload(sse_head, sse_body).expect("decode sse");
        assert_eq!(decoded_sse["result"]["sse"], true);
    }
}
