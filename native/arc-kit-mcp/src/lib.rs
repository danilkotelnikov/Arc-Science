#![forbid(unsafe_code)]
#![recursion_limit = "256"]

pub mod credentials;
pub mod deploy;
pub mod gate;
pub mod library;
pub mod memory;
pub mod roam_search;
pub mod shelf;

use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};

use arc_validators::arc_rules::lint_prose;
pub use arc_validators::security::{constant_time_eq_str, generate_random_hex_token};
use serde_json::{json, Map, Value};

pub const PROTOCOL_VERSION: &str = "2024-11-05";
pub const SERVER_NAME: &str = "arc-kit-mcp";
pub const SERVER_VERSION: &str = "1.0.0";
pub const MAX_RPC_LINE_BYTES: usize = 2 * 1024 * 1024;

const DEFAULT_TTL_DAYS: f64 = 30.0;
const MAX_TTL_DAYS: f64 = 365_000.0;
const SECONDS_PER_DAY: f64 = 86_400.0;
const MAX_PROSE_BYTES: u64 = 1_048_576;
const MAX_CLAIMS: usize = 4_096;
const MAX_CLAIM_TEXT_BYTES: usize = 16_384;
const MAX_SOURCE_BYTES: usize = 2_048;
const MAX_TOOL_BYTES: usize = 128;
const MAX_CONSENTS: usize = 4_096;
const TOKEN_HEX_LEN: usize = 64;

const VALID_EVIDENCE_LEVELS: [&str; 5] = [
    "measured",
    "published",
    "simulated",
    "architecture",
    "target",
];

#[derive(Debug, Clone)]
struct ClaimRecord {
    id: u64,
    text: String,
    evidence_level: String,
    source: String,
}

#[derive(Debug, Clone)]
struct IssuedConsent {
    tool: String,
    expires_at: u64,
    last_used_seq: u64,
}

#[derive(Debug, Default)]
struct ServerState {
    claims: Vec<ClaimRecord>,
    consents: HashMap<String, IssuedConsent>,
    consent_seq: u64,
    memory: memory::MemoryStore,
    library: library::LibraryStore,
    roam_index: roam_search::DerivedSessionIndex,
    roam_docs: roam_search::HarnessDocsCatalog,
}

#[derive(Debug)]
struct RpcError {
    code: i64,
    message: String,
}

impl RpcError {
    fn parse_error(msg: impl Into<String>) -> Self {
        Self { code: -32700, message: msg.into() }
    }

    fn invalid_request(msg: impl Into<String>) -> Self {
        Self { code: -32600, message: msg.into() }
    }

    fn method_not_found(method: &str) -> Self {
        Self { code: -32601, message: format!("Method not found: {method}") }
    }

    fn invalid_params(msg: impl Into<String>) -> Self {
        Self { code: -32602, message: msg.into() }
    }

    fn internal(msg: impl Into<String>) -> Self {
        Self { code: -32603, message: msg.into() }
    }
}

#[derive(Debug)]
struct ToolOutcome {
    payload: Value,
    is_error: bool,
}

#[derive(Debug)]
pub struct ArcKitServer {
    root: PathBuf,
    operator_token: Option<String>,
    state: Mutex<ServerState>,
}

fn load_default_operator_token() -> Option<String> {
    if let Ok(raw) = std::env::var("ARC_MCP_CONSENT_TOKEN") {
        let trimmed = raw.trim();
        if trimmed.len() >= 16 {
            return Some(trimmed.to_string());
        }
    }
    let arc_home = std::env::var("ARC_HOME")
        .ok()
        .map(|s| PathBuf::from(s.trim()))
        .filter(|p| !p.as_os_str().is_empty())
        .or_else(|| {
            std::env::var("USERPROFILE")
                .or_else(|_| std::env::var("HOME"))
                .ok()
                .map(|h| PathBuf::from(h).join(".arc"))
        })?;
    let raw = std::fs::read_to_string(arc_home.join(".mcp-consent-token")).ok()?;
    let trimmed = raw.trim();
    if trimmed.len() >= 16 {
        Some(trimmed.to_string())
    } else {
        None
    }
}

impl Default for ArcKitServer {
    fn default() -> Self {
        let root = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
        Self::with_root(root)
    }
}

impl ArcKitServer {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_root(root: impl Into<PathBuf>) -> Self {
        Self {
            root: root.into(),
            operator_token: load_default_operator_token(),
            state: Mutex::new(ServerState::default()),
        }
    }

    pub fn with_operator_token(mut self, token: impl Into<String>) -> Self {
        let tok = token.into();
        let trimmed = tok.trim();
        self.operator_token = if trimmed.len() >= 16 {
            Some(trimmed.to_string())
        } else {
            None
        };
        self
    }

    fn lock_state(&self) -> MutexGuard<'_, ServerState> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Returns the recorded claims as JSON values (process memory only).
    pub fn claims_snapshot(&self) -> Vec<Value> {
        let guard = self.lock_state();
        guard
            .claims
            .iter()
            .map(|claim| {
                json!({
                    "id": claim.id,
                    "text": claim.text,
                    "evidence_level": claim.evidence_level,
                    "source": claim.source,
                })
            })
            .collect()
    }

    /// Processes a single JSON-RPC 2.0 line.
    /// Returns `None` for blank lines and valid notifications.
    pub fn handle_line(&self, line: &str) -> Option<String> {
        if line.trim().is_empty() {
            return None;
        }
        if line.len() > MAX_RPC_LINE_BYTES {
            return Some(
                error_response(
                    Value::Null,
                    RpcError::invalid_request("Request line exceeds maximum size"),
                )
                .to_string(),
            );
        }
        let parsed: Value = match serde_json::from_str(line) {
            Ok(value) => value,
            Err(err) => {
                return Some(
                    error_response(
                        Value::Null,
                        RpcError::parse_error(format!("Parse error: {err}")),
                    )
                    .to_string(),
                );
            }
        };
        self.handle_value(parsed).map(|value| value.to_string())
    }

    pub fn handle_value(&self, msg: Value) -> Option<Value> {
        if msg.is_array() {
            return Some(error_response(
                Value::Null,
                RpcError::invalid_request("Batch requests are not supported"),
            ));
        }
        let obj = match msg.as_object() {
            Some(map) => map,
            None => {
                return Some(error_response(
                    Value::Null,
                    RpcError::invalid_request("Request must be a JSON object"),
                ));
            }
        };

        let is_notification = !obj.contains_key("id");
        let id = match obj.get("id") {
            None => Value::Null,
            Some(value) if value.is_string() || value.is_number() => value.clone(),
            Some(_) => {
                return Some(error_response(
                    Value::Null,
                    RpcError::invalid_request("Request 'id' must be a string or number"),
                ));
            }
        };

        match obj.get("jsonrpc").and_then(Value::as_str) {
            Some("2.0") => {}
            _ => {
                return Some(error_response(
                    id,
                    RpcError::invalid_request("Field 'jsonrpc' must be \"2.0\""),
                ));
            }
        }

        let method = match obj.get("method").and_then(Value::as_str) {
            Some(method) if !method.is_empty() => method,
            _ => {
                return Some(error_response(
                    id,
                    RpcError::invalid_request("Field 'method' must be a non-empty string"),
                ));
            }
        };

        let params = obj.get("params");
        if let Some(value) = params {
            if !value.is_object() && !value.is_array() {
                return Some(error_response(
                    id,
                    RpcError::invalid_request("Field 'params' must be an object or array"),
                ));
            }
        }

        if is_notification {
            return None;
        }

        let result = match method {
            "initialize" => handle_initialize(params),
            "ping" => handle_ping(params),
            "tools/list" => handle_tools_list_method(params),
            "tools/call" => self.handle_tools_call(params),
            other => Err(RpcError::method_not_found(other)),
        };

        Some(match result {
            Ok(result) => json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": result,
            }),
            Err(err) => error_response(id, err),
        })
    }

    fn handle_tools_call(&self, params: Option<&Value>) -> Result<Value, RpcError> {
        let params_obj = params
            .and_then(Value::as_object)
            .ok_or_else(|| RpcError::invalid_params("'params' must be an object"))?;
        let tool_name = params_obj
            .get("name")
            .and_then(Value::as_str)
            .filter(|name| !name.is_empty())
            .ok_or_else(|| RpcError::invalid_params("'params.name' must be a non-empty string"))?;

        let empty_args = Map::new();
        let args = match params_obj.get("arguments") {
            None | Some(Value::Null) => &empty_args,
            Some(Value::Object(map)) => map,
            Some(_) => {
                return Err(RpcError::invalid_params(
                    "'params.arguments' must be an object",
                ));
            }
        };

        let outcome = match tool_name {
            "prose.check" => self.tool_prose_check(args)?,
            "claim.record" => self.tool_claim_record(args)?,
            "consent.issue" => self.tool_consent_issue(args)?,
            "consent.verify" => self.tool_consent_verify(args)?,
            "memory.retain" => self.tool_memory_retain(args)?,
            "memory.recall" => self.tool_memory_recall(args)?,
            "gate.check" => self.tool_gate_check(args)?,
            "library.index" => self.tool_library_index(args)?,
            "library.search" => self.tool_library_search(args)?,
            "library.get" => self.tool_library_get(args)?,
            "library.stats" => self.tool_library_stats(args)?,
            "shelf.search" => self.tool_shelf_search(args)?,
            "credential.set" => self.tool_credential_set(args)?,
            "credential.get" => self.tool_credential_get(args)?,
            "credential.delete" => self.tool_credential_delete(args)?,
            "deploy.plan" => self.tool_deploy_plan(args)?,
            "deploy.run" => self.tool_deploy_run(args)?,
            "deploy.rollback" => self.tool_deploy_rollback(args)?,
            "roam.search" => self.tool_roam_search(args)?,
            "roam.handoff" => self.tool_roam_handoff(args)?,
            "roam.docs_list" => self.tool_roam_docs_list(args)?,
            "roam.docs_read" => self.tool_roam_docs_read(args)?,
            other => return Err(RpcError::invalid_params(format!("Unknown tool: {other}"))),
        };
        tool_text_content(outcome)
    }

    fn tool_roam_search(&self, args: &Map<String, Value>) -> Result<ToolOutcome, RpcError> {
        validate_keys(args, &["query", "session_id", "limit", "index_records"])?;
        let mut state = self.lock_state();
        if let Some(records) = args.get("index_records").and_then(Value::as_array) {
            for rec in records {
                let Some(obj) = rec.as_object() else { continue };
                let sid = obj.get("session_id").and_then(Value::as_str).unwrap_or("default");
                let rid = obj.get("record_id").and_then(Value::as_str).unwrap_or("rec");
                let kind = obj.get("kind").and_then(Value::as_str).unwrap_or("message");
                let text = obj.get("text").and_then(Value::as_str).unwrap_or("");
                state.roam_index.index_record(sid, rid, kind, text);
            }
        }
        let query = args.get("query").and_then(Value::as_str).unwrap_or("");
        let session_id = args.get("session_id").and_then(Value::as_str);
        let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(10).clamp(1, 50) as usize;
        let hits: Vec<Value> = state
            .roam_index
            .search_scoped(query, session_id, limit)
            .into_iter()
            .map(|h| json!({
                "session_id": h.session_id,
                "record_id": h.record_id,
                "kind": h.kind,
                "snippet": h.snippet,
                "score_millis": h.score_millis
            }))
            .collect();
        Ok(ToolOutcome {
            payload: json!({ "ok": true, "hits": hits }),
            is_error: false,
        })
    }

    fn tool_roam_handoff(&self, args: &Map<String, Value>) -> Result<ToolOutcome, RpcError> {
        validate_keys(args, &["source_session", "revision", "goal", "open_claims", "artifacts", "pending_reviews", "constraints"])?;
        let source_session = args.get("source_session").and_then(Value::as_str).ok_or_else(|| RpcError::invalid_params("source_session is required"))?;
        let revision = args.get("revision").and_then(Value::as_u64).unwrap_or(0);
        let goal = args.get("goal").and_then(Value::as_str).unwrap_or("");
        let list_of = |key: &str| -> Vec<String> {
            args.get(key)
                .and_then(Value::as_array)
                .map(|arr| arr.iter().filter_map(Value::as_str).map(ToString::to_string).collect())
                .unwrap_or_default()
        };
        let handoff = roam_search::build_sanitized_handoff(
            source_session,
            revision,
            goal,
            list_of("open_claims"),
            list_of("artifacts"),
            list_of("pending_reviews"),
            list_of("constraints"),
        );
        Ok(ToolOutcome {
            payload: json!({ "ok": true, "handoff": handoff }),
            is_error: false,
        })
    }

    fn tool_roam_docs_list(&self, args: &Map<String, Value>) -> Result<ToolOutcome, RpcError> {
        validate_keys(args, &[])?;
        let mut state = self.lock_state();
        if state.roam_docs.list_docs().is_empty() {
            state.roam_docs = roam_search::HarnessDocsCatalog::with_builtin_docs();
        }
        Ok(ToolOutcome {
            payload: json!({ "ok": true, "docs": state.roam_docs.list_docs() }),
            is_error: false,
        })
    }

    fn tool_roam_docs_read(&self, args: &Map<String, Value>) -> Result<ToolOutcome, RpcError> {
        validate_keys(args, &["doc", "outline", "section"])?;
        let doc = args.get("doc").and_then(Value::as_str).ok_or_else(|| RpcError::invalid_params("doc is required"))?;
        let outline = args.get("outline").and_then(Value::as_bool).unwrap_or(false);
        let section = args.get("section").and_then(Value::as_str);
        let mut state = self.lock_state();
        if state.roam_docs.list_docs().is_empty() {
            state.roam_docs = roam_search::HarnessDocsCatalog::with_builtin_docs();
        }
        match state.roam_docs.read_doc(doc, outline, section) {
            Some(content) => Ok(ToolOutcome { payload: json!({ "ok": true, "doc": content }), is_error: false }),
            None => Ok(ToolOutcome { payload: json!({ "ok": false, "error": "doc or section not found" }), is_error: true }),
        }
    }

    fn tool_library_index(&self, args: &Map<String, Value>) -> Result<ToolOutcome, RpcError> {
        if args.contains_key("cards") {
            validate_keys(args, &["cards"])?;
            if let Some(cards) = args.get("cards").and_then(Value::as_array) {
                for card in cards {
                    if let Some(obj) = card.as_object() {
                        if card_contains_secret_or_pan(obj) {
                            return Ok(ToolOutcome {
                                payload: json!({
                                    "ok": false,
                                    "rule": "R007",
                                    "error": "Refused to index card containing secret or unmasked card material (R007)"
                                }),
                                is_error: true,
                            });
                        }
                    }
                }
            }
        } else {
            validate_keys(args, &["text", "id", "title", "source", "license", "tags"])?;
            if card_contains_secret_or_pan(args) {
                return Ok(ToolOutcome {
                    payload: json!({
                        "ok": false,
                        "rule": "R007",
                        "error": "Refused to index card containing secret or unmasked card material (R007)"
                    }),
                    is_error: true,
                });
            }
        }
        let mut guard = self.lock_state();
        let payload = guard
            .library
            .index(args)
            .map_err(RpcError::invalid_params)?;
        let is_error = payload.get("ok").and_then(Value::as_bool) == Some(false);
        Ok(ToolOutcome { payload, is_error })
    }

    fn tool_library_search(&self, args: &Map<String, Value>) -> Result<ToolOutcome, RpcError> {
        validate_keys(args, &["query", "limit", "tags"])?;
        let guard = self.lock_state();
        let payload = guard
            .library
            .search(args)
            .map_err(RpcError::invalid_params)?;
        let is_error = payload.get("ok").and_then(Value::as_bool) == Some(false);
        Ok(ToolOutcome { payload, is_error })
    }

    fn tool_library_get(&self, args: &Map<String, Value>) -> Result<ToolOutcome, RpcError> {
        validate_keys(args, &["id"])?;
        let guard = self.lock_state();
        let payload = guard
            .library
            .get_card(args)
            .map_err(RpcError::invalid_params)?;
        let is_error = payload.get("ok").and_then(Value::as_bool) == Some(false);
        Ok(ToolOutcome { payload, is_error })
    }

    fn tool_library_stats(&self, args: &Map<String, Value>) -> Result<ToolOutcome, RpcError> {
        validate_keys(args, &[])?;
        let guard = self.lock_state();
        let payload = guard.library.stats();
        Ok(ToolOutcome { payload, is_error: false })
    }

    fn tool_shelf_search(&self, args: &Map<String, Value>) -> Result<ToolOutcome, RpcError> {
        validate_keys(args, &["query", "k", "limit"])?;
        let payload = shelf::search(args).map_err(RpcError::invalid_params)?;
        let is_error = payload.get("ok").and_then(Value::as_bool) == Some(false);
        Ok(ToolOutcome { payload, is_error })
    }

    fn verify_tool_consent(&self, expected_tool: &str, args: &Map<String, Value>) -> Result<bool, RpcError> {
        let approved = match args.get("user_approved") {
            Some(flag_val) => flag_val
                .as_bool()
                .ok_or_else(|| RpcError::invalid_params("'user_approved' must be a boolean"))?,
            None => false,
        };
        if !approved {
            return Ok(false);
        }
        let Some(tok_val) = args.get("consent_token") else {
            return Ok(false);
        };
        let token = tok_val
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| RpcError::invalid_params("'consent_token' must be a non-empty string"))?;
        if !valid_token_format(token) {
            return Ok(false);
        }
        let now = now_unix_secs()?;
        let mut guard = self.lock_state();
        let next_seq = guard.consent_seq.saturating_add(1);
        match guard.consents.get_mut(token) {
            Some(record) if now < record.expires_at && record.tool == expected_tool => {
                record.last_used_seq = next_seq;
                guard.consent_seq = next_seq;
                Ok(true)
            }
            Some(record) if now >= record.expires_at => {
                guard.consents.remove(token);
                Ok(false)
            }
            _ => Ok(false),
        }
    }

    fn tool_credential_set(&self, args: &Map<String, Value>) -> Result<ToolOutcome, RpcError> {
        validate_keys(
            args,
            &["service", "key", "value", "consent_token", "user_approved"],
        )?;
        let service = args
            .get("service")
            .and_then(Value::as_str)
            .ok_or_else(|| RpcError::invalid_params("service must be a string"))?;
        let key = args
            .get("key")
            .and_then(Value::as_str)
            .ok_or_else(|| RpcError::invalid_params("key must be a string"))?;
        let value = args
            .get("value")
            .and_then(Value::as_str)
            .ok_or_else(|| RpcError::invalid_params("value must be a string"))?;
        credentials::validate_inputs(service, key, Some(value)).map_err(RpcError::invalid_params)?;
        if !self.verify_tool_consent("credential.set", args)? {
            return Ok(ToolOutcome {
                payload: json!({
                    "ok": false,
                    "rule": "R009",
                    "error": "Explicit user consent or a valid consent token is required for credential.set"
                }),
                is_error: true,
            });
        }
        credentials::set_secret(service, key, value).map_err(RpcError::invalid_params)?;
        Ok(ToolOutcome {
            payload: json!({
                "ok": true,
                "backend": credentials::backend_name(),
                "service": service,
                "key": key
            }),
            is_error: false,
        })
    }

    fn tool_credential_get(&self, args: &Map<String, Value>) -> Result<ToolOutcome, RpcError> {
        validate_keys(
            args,
            &["service", "key", "consent_token", "user_approved"],
        )?;
        let service = args
            .get("service")
            .and_then(Value::as_str)
            .ok_or_else(|| RpcError::invalid_params("service must be a string"))?;
        let key = args
            .get("key")
            .and_then(Value::as_str)
            .ok_or_else(|| RpcError::invalid_params("key must be a string"))?;
        credentials::validate_inputs(service, key, None).map_err(RpcError::invalid_params)?;
        if !self.verify_tool_consent("credential.get", args)? {
            return Ok(ToolOutcome {
                payload: json!({
                    "ok": false,
                    "rule": "R009",
                    "error": "Explicit user consent or a valid consent token is required for credential.get"
                }),
                is_error: true,
            });
        }
        let secret = credentials::get_secret(service, key).map_err(RpcError::invalid_params)?;
        let found = secret.is_some();
        Ok(ToolOutcome {
            payload: json!({
                "ok": true,
                "backend": credentials::backend_name(),
                "service": service,
                "key": key,
                "found": found,
                "redacted": found,
                "value": if found { Value::String("[REDACTED:R007]".to_string()) } else { Value::Null }
            }),
            is_error: false,
        })
    }

    fn tool_credential_delete(&self, args: &Map<String, Value>) -> Result<ToolOutcome, RpcError> {
        validate_keys(
            args,
            &["service", "key", "consent_token", "user_approved"],
        )?;
        let service = args
            .get("service")
            .and_then(Value::as_str)
            .ok_or_else(|| RpcError::invalid_params("service must be a string"))?;
        let key = args
            .get("key")
            .and_then(Value::as_str)
            .ok_or_else(|| RpcError::invalid_params("key must be a string"))?;
        credentials::validate_inputs(service, key, None).map_err(RpcError::invalid_params)?;
        if !self.verify_tool_consent("credential.delete", args)? {
            return Ok(ToolOutcome {
                payload: json!({
                    "ok": false,
                    "rule": "R009",
                    "error": "Explicit user consent or a valid consent token is required for credential.delete"
                }),
                is_error: true,
            });
        }
        let deleted = credentials::delete_secret(service, key).map_err(RpcError::invalid_params)?;
        Ok(ToolOutcome {
            payload: json!({
                "ok": true,
                "backend": credentials::backend_name(),
                "service": service,
                "key": key,
                "deleted": deleted
            }),
            is_error: false,
        })
    }

    fn tool_deploy_plan(&self, args: &Map<String, Value>) -> Result<ToolOutcome, RpcError> {
        validate_keys(
            args,
            &[
                "host",
                "user",
                "port",
                "hostFingerprint",
                "authMode",
                "auth_mode",
                "passwordInWebview",
                "password_in_webview",
                "publicDomain",
                "version",
            ],
        )?;
        let payload = deploy::plan(args).map_err(RpcError::invalid_params)?;
        let is_error = payload.get("ok").and_then(Value::as_bool) == Some(false);
        Ok(ToolOutcome { payload, is_error })
    }

    fn tool_deploy_run(&self, args: &Map<String, Value>) -> Result<ToolOutcome, RpcError> {
        validate_keys(args, &["plan", "state"])?;
        let payload = deploy::run(args).map_err(RpcError::invalid_params)?;
        let is_error = payload.get("ok").and_then(Value::as_bool) == Some(false);
        Ok(ToolOutcome { payload, is_error })
    }

    fn tool_deploy_rollback(&self, args: &Map<String, Value>) -> Result<ToolOutcome, RpcError> {
        validate_keys(args, &["state"])?;
        let payload = deploy::rollback(args).map_err(RpcError::invalid_params)?;
        let is_error = payload.get("ok").and_then(Value::as_bool) == Some(false);
        Ok(ToolOutcome { payload, is_error })
    }

    fn tool_memory_retain(&self, args: &Map<String, Value>) -> Result<ToolOutcome, RpcError> {
        validate_keys(
            args,
            &[
                "text",
                "context",
                "tags",
                "labels",
                "supersedes",
                "reject_on_secret",
                "rejectOnSecret",
                "dedupe_threshold",
                "dedupeThreshold",
                "enabled",
            ],
        )?;
        let now = now_unix_millis()?;
        let mut guard = self.lock_state();
        let payload = guard
            .memory
            .retain(args, now)
            .map_err(RpcError::invalid_params)?;
        let is_error = payload.get("ok").and_then(Value::as_bool) == Some(false);
        Ok(ToolOutcome { payload, is_error })
    }

    fn tool_memory_recall(&self, args: &Map<String, Value>) -> Result<ToolOutcome, RpcError> {
        validate_keys(
            args,
            &[
                "query",
                "include_inactive",
                "includeInactive",
                "type",
                "note_type",
                "tags",
                "limit",
            ],
        )?;
        let guard = self.lock_state();
        let payload = guard
            .memory
            .recall(args)
            .map_err(RpcError::invalid_params)?;
        let is_error = payload.get("ok").and_then(Value::as_bool) == Some(false);
        Ok(ToolOutcome { payload, is_error })
    }

    fn tool_gate_check(&self, args: &Map<String, Value>) -> Result<ToolOutcome, RpcError> {
        validate_keys(args, &["candidateHash", "checks", "proseErrors", "texts"])?;
        Ok(ToolOutcome {
            payload: gate::gate_check(args),
            is_error: false,
        })
    }

    fn read_workspace_text(&self, raw: &str) -> Result<String, String> {
        if raw.is_empty() || raw.trim() != raw {
            return Err("'path' must be non-empty without surrounding whitespace".to_string());
        }
        let bytes = raw.as_bytes();
        let double_sep = bytes.len() >= 2
            && matches!(bytes[0], b'/' | b'\\')
            && matches!(bytes[1], b'/' | b'\\');
        if double_sep && !raw.starts_with("\\\\?\\") {
            return Err("Network share paths are not allowed".to_string());
        }
        let requested = Path::new(raw);
        if cfg!(windows)
            && !requested.is_absolute()
            && requested
                .components()
                .any(|component| matches!(component, Component::Prefix(_)))
        {
            return Err("Drive-relative paths are not allowed".to_string());
        }
        if cfg!(windows)
            && requested.components().any(|component| {
                matches!(component, Component::Normal(segment) if segment.to_string_lossy().contains(':'))
            })
        {
            return Err("Alternate data streams are not allowed".to_string());
        }
        if has_reserved_device(requested) {
            return Err("Reserved device paths are not allowed".to_string());
        }
        let root = fs::canonicalize(&self.root)
            .map_err(|err| format!("Workspace root is unavailable: {err}"))?;
        let candidate = if requested.is_absolute() {
            requested.to_path_buf()
        } else {
            root.join(requested)
        };
        let canonical = fs::canonicalize(&candidate)
            .map_err(|err| format!("Cannot resolve path '{raw}': {err}"))?;
        if !canonical.starts_with(&root) {
            return Err("Path is outside the workspace root".to_string());
        }
        let file = fs::File::open(&canonical)
            .map_err(|err| format!("Cannot open path '{raw}': {err}"))?;
        let metadata = file
            .metadata()
            .map_err(|err| format!("Cannot inspect path '{raw}': {err}"))?;
        if !metadata.is_file() {
            return Err("Path is not a regular file".to_string());
        }
        if metadata.len() > MAX_PROSE_BYTES {
            return Err(format!("File exceeds the {MAX_PROSE_BYTES} byte limit"));
        }
        let mut bytes = Vec::new();
        file.take(MAX_PROSE_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|err| format!("Cannot read path '{raw}': {err}"))?;
        if bytes.len() as u64 > MAX_PROSE_BYTES {
            return Err(format!("File exceeds the {MAX_PROSE_BYTES} byte limit"));
        }
        String::from_utf8(bytes).map_err(|_| "File is not valid UTF-8".to_string())
    }

    fn tool_prose_check(&self, args: &Map<String, Value>) -> Result<ToolOutcome, RpcError> {
        validate_keys(args, &["text", "path"])?;
        let has_text = args.contains_key("text");
        let has_path = args.contains_key("path");
        if has_text == has_path {
            return Err(RpcError::invalid_params(
                "Provide exactly one of 'text' or 'path'",
            ));
        }
        let content = if has_text {
            match args.get("text") {
                Some(Value::String(text)) => text.clone(),
                _ => return Err(RpcError::invalid_params("'text' must be a string")),
            }
        } else {
            let path = match args.get("path") {
                Some(Value::String(path)) => path,
                _ => return Err(RpcError::invalid_params("'path' must be a string")),
            };
            match self.read_workspace_text(path) {
                Ok(text) => text,
                Err(message) => {
                    return Ok(ToolOutcome {
                        payload: json!({ "ok": false, "error": message }),
                        is_error: true,
                    });
                }
            }
        };
        let content = content.replace("\r\n", "\n").replace('\r', "\n");
        let hits = lint_prose(&content, true);
        let findings: Vec<Value> = hits
            .into_iter()
            .map(|hit| {
                json!({
                    "line": hit.line,
                    "rule": hit.rule,
                    "detail": hit.detail,
                })
            })
            .collect();
        let count = findings.len();
        Ok(ToolOutcome {
            payload: json!({
                "ok": count == 0,
                "count": count,
                "findings": findings,
            }),
            is_error: false,
        })
    }

    fn tool_claim_record(&self, args: &Map<String, Value>) -> Result<ToolOutcome, RpcError> {
        validate_keys(args, &["text", "evidence_level", "source"])?;
        let text = match args.get("text") {
            Some(Value::String(text)) => text.trim().to_string(),
            _ => return Err(RpcError::invalid_params("'text' must be a string")),
        };
        if text.is_empty() {
            return Err(RpcError::invalid_params("'text' must not be empty"));
        }
        if text.len() > MAX_CLAIM_TEXT_BYTES {
            return Err(RpcError::invalid_params(format!(
                "'text' must be at most {MAX_CLAIM_TEXT_BYTES} bytes"
            )));
        }
        let evidence_level = match args.get("evidence_level") {
            Some(Value::String(level)) if VALID_EVIDENCE_LEVELS.contains(&level.as_str()) => {
                level.clone()
            }
            Some(Value::String(level)) => {
                return Err(RpcError::invalid_params(format!(
                    "Invalid 'evidence_level': '{level}'. Expected one of: {}",
                    VALID_EVIDENCE_LEVELS.join(", ")
                )));
            }
            _ => {
                return Err(RpcError::invalid_params(
                    "'evidence_level' must be a valid evidence level string",
                ));
            }
        };
        let source = match args.get("source") {
            Some(Value::String(source)) => source.trim().to_string(),
            _ => return Err(RpcError::invalid_params("'source' must be a string")),
        };
        if source.is_empty() {
            return Err(RpcError::invalid_params("'source' must not be empty"));
        }
        if source.len() > MAX_SOURCE_BYTES {
            return Err(RpcError::invalid_params(format!(
                "'source' must be at most {MAX_SOURCE_BYTES} bytes"
            )));
        }

        let (_, text_secrets) = memory::redact_secrets(&text);
        let (_, source_secrets) = memory::redact_secrets(&source);
        if text_secrets > 0 || source_secrets > 0 {
            return Ok(ToolOutcome {
                payload: json!({
                    "ok": false,
                    "rule": "R007",
                    "error": "Refused to record claim containing secret or unmasked card material (R007)"
                }),
                is_error: true,
            });
        }

        let mut guard = self.lock_state();
        if guard.claims.len() >= MAX_CLAIMS {
            return Ok(ToolOutcome {
                payload: json!({ "ok": false, "error": "claim capacity reached" }),
                is_error: true,
            });
        }
        let id = guard.claims.len() as u64 + 1;
        guard.claims.push(ClaimRecord {
            id,
            text,
            evidence_level,
            source,
        });
        let count = guard.claims.len();
        Ok(ToolOutcome {
            payload: json!({ "ok": true, "id": id, "count": count }),
            is_error: false,
        })
    }

    fn tool_consent_issue(&self, args: &Map<String, Value>) -> Result<ToolOutcome, RpcError> {
        validate_keys(
            args,
            &["tool", "ttl_days", "user_approved", "operator_token"],
        )?;
        let tool = match args.get("tool") {
            Some(Value::String(tool)) => tool.trim().to_string(),
            _ => return Err(RpcError::invalid_params("'tool' must be a string")),
        };
        if tool.is_empty() {
            return Err(RpcError::invalid_params("'tool' must not be empty"));
        }
        if tool.len() > MAX_TOOL_BYTES {
            return Err(RpcError::invalid_params(format!(
                "'tool' must be at most {MAX_TOOL_BYTES} bytes"
            )));
        }

        let explicit_consent = match args.get("user_approved") {
            None | Some(Value::Null) => None,
            Some(v) => Some(
                v.as_bool()
                    .ok_or_else(|| RpcError::invalid_params("'user_approved' must be a boolean"))?,
            ),
        };
        if explicit_consent == Some(false)
            || (is_privileged_consent_tool(&tool) && explicit_consent != Some(true))
        {
            return Ok(ToolOutcome {
                payload: json!({
                    "ok": false,
                    "rule": "R009",
                    "error": "Explicit user consent is required to issue a consent token"
                }),
                is_error: true,
            });
        }
        if is_privileged_consent_tool(&tool) {
            let provided = match args.get("operator_token") {
                None | Some(Value::Null) => "",
                Some(Value::String(s)) => s.trim(),
                Some(_) => {
                    return Err(RpcError::invalid_params(
                        "'operator_token' must be a string",
                    ));
                }
            };
            let authorized = match self.operator_token.as_deref() {
                Some(expected) if expected.len() >= 16 => constant_time_eq_str(provided, expected),
                _ => false,
            };
            if !authorized {
                return Ok(ToolOutcome {
                    payload: json!({
                        "ok": false,
                        "rule": "R009",
                        "error": "Privileged consent.issue requires out-of-band operator_token matching ARC_HOME/.mcp-consent-token"
                    }),
                    is_error: true,
                });
            }
        }

        let ttl_days = match args.get("ttl_days") {
            None | Some(Value::Null) => DEFAULT_TTL_DAYS,
            Some(value) => match value.as_f64() {
                Some(number) if number.is_finite() && number > 0.0 => number,
                Some(_) => {
                    return Err(RpcError::invalid_params(
                        "'ttl_days' must be a positive finite number",
                    ));
                }
                None => return Err(RpcError::invalid_params("'ttl_days' must be a number")),
            },
        };
        if ttl_days > MAX_TTL_DAYS {
            return Err(RpcError::invalid_params(format!(
                "'ttl_days' must be at most {MAX_TTL_DAYS}"
            )));
        }
        let ttl_secs = (ttl_days * SECONDS_PER_DAY).ceil().max(1.0) as u64;
        let now = now_unix_secs()?;
        let expires_at = now
            .checked_add(ttl_secs)
            .ok_or_else(|| RpcError::invalid_params("'ttl_days' caused timestamp overflow"))?;
        let token = generate_token(expires_at)?;

        let mut guard = self.lock_state();
        guard
            .consents
            .retain(|_, consent| consent.expires_at > now);
        while guard.consents.len() >= MAX_CONSENTS {
            let lru_key = guard
                .consents
                .iter()
                .min_by_key(|(_, c)| c.last_used_seq)
                .map(|(k, _)| k.clone());
            match lru_key {
                Some(k) => {
                    guard.consents.remove(&k);
                }
                None => break,
            }
        }
        guard.consent_seq = guard.consent_seq.saturating_add(1);
        let seq = guard.consent_seq;
        guard.consents.insert(
            token.clone(),
            IssuedConsent {
                tool,
                expires_at,
                last_used_seq: seq,
            },
        );
        Ok(ToolOutcome {
            payload: json!({ "ok": true, "token": token, "expires_at": expires_at }),
            is_error: false,
        })
    }

    fn tool_consent_verify(&self, args: &Map<String, Value>) -> Result<ToolOutcome, RpcError> {
        validate_keys(args, &["token", "tool"])?;
        let token = match args.get("token") {
            Some(Value::String(token)) => token.trim(),
            _ => return Err(RpcError::invalid_params("'token' must be a string")),
        };
        let tool = match args.get("tool") {
            Some(Value::String(tool)) => tool.trim(),
            _ => return Err(RpcError::invalid_params("'tool' must be a string")),
        };
        if token.is_empty() || tool.is_empty() {
            return Err(RpcError::invalid_params("'token' and 'tool' must not be empty"));
        }
        if !valid_token_format(token) {
            return Ok(ToolOutcome {
                payload: json!({ "valid": false, "expired": false, "tool": Value::Null }),
                is_error: false,
            });
        }
        let now = now_unix_secs()?;
        let mut guard = self.lock_state();
        let entry = guard.consents.get(token).cloned();
        let payload = match entry {
            None => json!({ "valid": false, "expired": false, "tool": Value::Null }),
            Some(record) if now >= record.expires_at => {
                guard.consents.remove(token);
                json!({ "valid": false, "expired": true, "tool": record.tool })
            }
            Some(record) if record.tool != tool => {
                json!({ "valid": false, "expired": false, "tool": record.tool })
            }
            Some(record) => {
                let next_seq = guard.consent_seq.saturating_add(1);
                guard.consent_seq = next_seq;
                if let Some(live) = guard.consents.get_mut(token) {
                    live.last_used_seq = next_seq;
                }
                json!({ "valid": true, "expired": false, "tool": record.tool })
            }
        };
        Ok(ToolOutcome { payload, is_error: false })
    }
}

fn handle_initialize(params: Option<&Value>) -> Result<Value, RpcError> {
    let params_obj = params
        .and_then(Value::as_object)
        .ok_or_else(|| RpcError::invalid_params("initialize params must be an object"))?;
    let protocol = params_obj
        .get("protocolVersion")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| RpcError::invalid_params("'protocolVersion' must be a non-empty string"))?;
    if protocol != PROTOCOL_VERSION {
        return Err(RpcError::invalid_params(format!(
            "Unsupported protocolVersion: {protocol}"
        )));
    }
    if !params_obj.get("capabilities").is_some_and(Value::is_object) {
        return Err(RpcError::invalid_params("'capabilities' must be an object"));
    }
    if !params_obj.get("clientInfo").is_some_and(Value::is_object) {
        return Err(RpcError::invalid_params("'clientInfo' must be an object"));
    }
    Ok(json!({
        "protocolVersion": PROTOCOL_VERSION,
        "serverInfo": {
            "name": SERVER_NAME,
            "version": SERVER_VERSION,
        },
        "capabilities": {
            "tools": {}
        }
    }))
}

fn handle_ping(params: Option<&Value>) -> Result<Value, RpcError> {
    if let Some(value) = params {
        if !value.is_object() {
            return Err(RpcError::invalid_params("'params' must be an object"));
        }
    }
    Ok(json!({}))
}

fn handle_tools_list_method(params: Option<&Value>) -> Result<Value, RpcError> {
    if let Some(value) = params {
        if !value.is_object() {
            return Err(RpcError::invalid_params("'params' must be an object"));
        }
    }
    Ok(handle_tools_list())
}

fn handle_tools_list() -> Value {
    json!({
        "tools": [
            {
                "name": "prose.check",
                "description": "Run strict prose checks on inline text or a file under the workspace root.",
                "inputSchema": {
                    "type": "object",
                    "additionalProperties": false,
                    "properties": {
                        "text": {
                            "type": "string",
                            "minLength": 1,
                            "description": "Inline prose content to lint."
                        },
                        "path": {
                            "type": "string",
                            "minLength": 1,
                            "description": "File path under the workspace root to lint."
                        }
                    },
                    "anyOf": [
                        { "required": ["text"] },
                        { "required": ["path"] }
                    ]
                }
            },
            {
                "name": "claim.record",
                "description": "Record a technical claim with its evidence level and source in process memory.",
                "inputSchema": {
                    "type": "object",
                    "additionalProperties": false,
                    "properties": {
                        "text": {
                            "type": "string",
                            "minLength": 1,
                            "description": "Claim text."
                        },
                        "evidence_level": {
                            "type": "string",
                            "enum": ["measured", "published", "simulated", "architecture", "target"],
                            "description": "Evidence classification level."
                        },
                        "source": {
                            "type": "string",
                            "minLength": 1,
                            "description": "Source reference for the claim."
                        }
                    },
                    "required": ["text", "evidence_level", "source"]
                }
            },
            {
                "name": "consent.issue",
                "description": "Issue an in-memory feasibility consent token for a tool.",
                "inputSchema": {
                    "type": "object",
                    "additionalProperties": false,
                    "properties": {
                        "tool": {
                            "type": "string",
                            "minLength": 1,
                            "description": "Tool name covered by the consent token."
                        },
                        "ttl_days": {
                            "type": "number",
                            "exclusiveMinimum": 0,
                            "maximum": 365000,
                            "description": "Token time-to-live in days (default: 30)."
                        },
                        "user_approved": {
                            "type": "boolean",
                            "description": "Explicit operator approval flag."
                        },
                        "operator_token": {
                            "type": "string",
                            "minLength": 16,
                            "description": "Out-of-band operator token required when issuing consent for privileged tools."
                        }
                    },
                    "required": ["tool"]
                }
            },
            {
                "name": "consent.verify",
                "description": "Verify whether a consent token is recognized for a tool and unexpired.",
                "inputSchema": {
                    "type": "object",
                    "additionalProperties": false,
                    "properties": {
                        "token": {
                            "type": "string",
                            "minLength": 1,
                            "description": "Consent token to verify."
                        },
                        "tool": {
                            "type": "string",
                            "minLength": 1,
                            "description": "Expected tool name."
                        }
                    },
                    "required": ["token", "tool"]
                }
            },
            {
                "name": "memory.retain",
                "description": "Store a structured memory note with R007 secret scanning and near-twin supersession.",
                "inputSchema": {
                    "type": "object",
                    "additionalProperties": false,
                    "properties": {
                        "text": { "type": "string", "minLength": 1 },
                        "context": { "type": "string" },
                        "tags": { "type": "array", "items": { "type": "string" } },
                        "labels": {
                            "type": "object",
                            "additionalProperties": false,
                            "properties": {
                                "type": { "type": "string", "enum": ["fact", "decision", "lesson", "rule", "artifact"] },
                                "scope": { "type": "string", "enum": ["project", "workspace", "global", "session"] },
                                "status": { "type": "string", "enum": ["active", "superseded", "retracted", "draft"] },
                                "evidence": { "type": "string", "enum": ["measured", "published", "simulated", "architecture", "target", "verified"] },
                                "sensitivity": { "type": "string", "enum": ["public", "internal", "restricted"] }
                            }
                        },
                        "supersedes": { "type": "string", "minLength": 1 },
                        "reject_on_secret": { "type": "boolean" },
                        "rejectOnSecret": { "type": "boolean" },
                        "dedupe_threshold": { "type": "number", "minimum": 0, "maximum": 1 },
                        "dedupeThreshold": { "type": "number", "minimum": 0, "maximum": 1 },
                        "enabled": { "type": "boolean" }
                    },
                    "required": ["text"]
                }
            },
            {
                "name": "memory.recall",
                "description": "Recall stored memory notes filtered by query, type, and active status.",
                "inputSchema": {
                    "type": "object",
                    "additionalProperties": false,
                    "properties": {
                        "query": { "type": "string" },
                        "include_inactive": { "type": "boolean" },
                        "includeInactive": { "type": "boolean" },
                        "type": { "type": "string" },
                        "note_type": { "type": "string" },
                        "tags": { "type": "array", "items": { "type": "string" }, "maxItems": 64 },
                        "limit": { "type": "integer", "minimum": 1, "maximum": 500 }
                    }
                }
            },
            {
                "name": "gate.check",
                "description": "Evaluate candidate hash, check results, proseErrors, and prose lint rules.",
                "inputSchema": {
                    "type": "object",
                    "additionalProperties": false,
                    "properties": {
                        "candidateHash": { "type": "string" },
                        "checks": { "type": "array", "maxItems": 512 },
                        "proseErrors": {
                            "oneOf": [
                                { "type": "null" },
                                { "type": "integer", "minimum": 0 },
                                { "type": "array" }
                            ]
                        },
                        "texts": {
                            "type": "array",
                            "items": {
                                "type": "object",
                                "additionalProperties": false,
                                "properties": {
                                    "id": { "type": "string" },
                                    "text": { "type": "string" }
                                },
                                "required": ["text"]
                            }
                        }
                    },
                    "required": ["candidateHash", "checks"]
                }
            },
            {
                "name": "library.index",
                "description": "Index write-once reference cards by SHA-256 digest and id.",
                "inputSchema": {
                    "oneOf": [
                        {
                            "type": "object",
                            "additionalProperties": false,
                            "properties": {
                                "cards": {
                                    "type": "array",
                                    "minItems": 1,
                                    "maxItems": 1000,
                                    "items": {
                                        "type": "object",
                                        "additionalProperties": false,
                                        "properties": {
                                            "text": { "type": "string", "minLength": 1, "maxLength": 262144 },
                                            "id": { "type": ["string", "null"], "minLength": 1, "maxLength": 128 },
                                            "title": { "type": ["string", "null"], "maxLength": 512 },
                                            "source": { "type": ["string", "null"], "maxLength": 2048 },
                                            "license": { "type": ["string", "null"], "maxLength": 512 },
                                            "tags": {
                                                "type": ["array", "null"],
                                                "maxItems": 32,
                                                "items": { "type": "string", "minLength": 1, "maxLength": 128 }
                                            }
                                        },
                                        "required": ["text"]
                                    }
                                }
                            },
                            "required": ["cards"]
                        },
                        {
                            "type": "object",
                            "additionalProperties": false,
                            "properties": {
                                "text": { "type": "string", "minLength": 1, "maxLength": 262144 },
                                "id": { "type": ["string", "null"], "minLength": 1, "maxLength": 128 },
                                "title": { "type": ["string", "null"], "maxLength": 512 },
                                "source": { "type": ["string", "null"], "maxLength": 2048 },
                                "license": { "type": ["string", "null"], "maxLength": 512 },
                                "tags": {
                                    "type": ["array", "null"],
                                    "maxItems": 32,
                                    "items": { "type": "string", "minLength": 1, "maxLength": 128 }
                                }
                            },
                            "required": ["text"]
                        }
                    ]
                }
            },
            {
                "name": "library.search",
                "description": "Search indexed reference cards by query terms and tags.",
                "inputSchema": {
                    "type": "object",
                    "additionalProperties": false,
                    "properties": {
                        "query": { "type": "string", "minLength": 1, "maxLength": 2048 },
                        "limit": { "type": ["integer", "null"], "minimum": 1, "maximum": 50 },
                        "tags": {
                            "type": ["array", "null"],
                            "maxItems": 32,
                            "items": { "type": "string", "minLength": 1, "maxLength": 128 }
                        }
                    },
                    "required": ["query"]
                }
            },
            {
                "name": "library.get",
                "description": "Return one indexed reference card with its full text by id.",
                "inputSchema": {
                    "type": "object",
                    "additionalProperties": false,
                    "properties": {
                        "id": { "type": "string", "minLength": 1, "maxLength": 128 }
                    },
                    "required": ["id"]
                }
            },
            {
                "name": "library.stats",
                "description": "Report Library card counts and index limits.",
                "inputSchema": {
                    "type": "object",
                    "additionalProperties": false,
                    "properties": {}
                }
            },
            {
                "name": "shelf.search",
                "description": "Search built-in Shelf chunks with license-aware full text caching.",
                "inputSchema": {
                    "type": "object",
                    "additionalProperties": false,
                    "properties": {
                        "query": { "type": "string", "minLength": 1, "maxLength": 2048 },
                        "k": { "type": ["integer", "null"], "minimum": 1, "maximum": 50 },
                        "limit": { "type": ["integer", "null"], "minimum": 1, "maximum": 50 }
                    },
                    "required": ["query"]
                }
            },
            {
                "name": "credential.set",
                "description": "Store a secret in the native OS credential store.",
                "inputSchema": {
                    "type": "object",
                    "additionalProperties": false,
                    "required": ["service", "key", "value"],
                    "properties": {
                        "service": { "type": "string", "minLength": 1, "maxLength": 128 },
                        "key": { "type": "string", "minLength": 1, "maxLength": 128 },
                        "value": { "type": "string", "maxLength": 8192 },
                        "consent_token": { "type": "string", "minLength": 1 },
                        "user_approved": { "type": "boolean" }
                    }
                }
            },
            {
                "name": "credential.get",
                "description": "Retrieve a secret from the native OS credential store.",
                "inputSchema": {
                    "type": "object",
                    "additionalProperties": false,
                    "required": ["service", "key"],
                    "properties": {
                        "service": { "type": "string", "minLength": 1, "maxLength": 128 },
                        "key": { "type": "string", "minLength": 1, "maxLength": 128 },
                        "consent_token": { "type": "string", "minLength": 1 },
                        "user_approved": { "type": "boolean" }
                    }
                }
            },
            {
                "name": "credential.delete",
                "description": "Delete a secret from the native OS credential store.",
                "inputSchema": {
                    "type": "object",
                    "additionalProperties": false,
                    "required": ["service", "key"],
                    "properties": {
                        "service": { "type": "string", "minLength": 1, "maxLength": 128 },
                        "key": { "type": "string", "minLength": 1, "maxLength": 128 },
                        "consent_token": { "type": "string", "minLength": 1 },
                        "user_approved": { "type": "boolean" }
                    }
                }
            },
            {
                "name": "deploy.plan",
                "description": "Validate parameters and build an SSH and Docker Compose deployment plan.",
                "inputSchema": {
                    "type": "object",
                    "additionalProperties": false,
                    "required": ["hostFingerprint"],
                    "properties": {
                        "host": { "type": "string", "default": "memory.example.internal" },
                        "user": { "type": "string", "default": "arc-admin" },
                        "port": { "type": "integer", "minimum": 1, "maximum": 65535, "default": 22 },
                        "hostFingerprint": { "type": "string" },
                        "authMode": { "type": "string", "default": "ssh-key" },
                        "auth_mode": { "type": "string" },
                        "passwordInWebview": { "type": "boolean", "default": false },
                        "password_in_webview": { "type": "boolean" },
                        "publicDomain": { "type": "string", "default": "memory.example.org" },
                        "version": { "type": "string" }
                    }
                }
            },
            {
                "name": "deploy.run",
                "description": "Evaluate deployment state transitions for a validated deploy plan.",
                "inputSchema": {
                    "type": "object",
                    "additionalProperties": false,
                    "required": ["plan"],
                    "properties": {
                        "plan": { "type": "object" },
                        "state": { "type": "object" }
                    }
                }
            },
            {
                "name": "deploy.rollback",
                "description": "Roll back deployment state to the previous version.",
                "inputSchema": {
                    "type": "object",
                    "additionalProperties": false,
                    "required": ["state"],
                    "properties": {
                        "state": { "type": "object" }
                    }
                }
            },
            {
                "name": "roam.search",
                "description": "Search redacted derived session records with BM25 ranking.",
                "inputSchema": {
                    "type": "object",
                    "additionalProperties": false,
                    "required": ["query"],
                    "properties": {
                        "query": { "type": "string", "minLength": 1, "maxLength": 2048 },
                        "session_id": { "type": "string", "minLength": 1, "maxLength": 128 },
                        "limit": { "type": "integer", "minimum": 1, "maximum": 50 },
                        "index_records": { "type": "array" }
                    }
                }
            },
            {
                "name": "roam.handoff",
                "description": "Build a sanitized session handoff record with zero credential transfer.",
                "inputSchema": {
                    "type": "object",
                    "additionalProperties": false,
                    "required": ["source_session"],
                    "properties": {
                        "source_session": { "type": "string", "minLength": 1, "maxLength": 128 },
                        "revision": { "type": "integer", "minimum": 0 },
                        "goal": { "type": "string", "maxLength": 4096 },
                        "open_claims": { "type": "array" },
                        "artifacts": { "type": "array" },
                        "pending_reviews": { "type": "array" },
                        "constraints": { "type": "array" }
                    }
                }
            },
            {
                "name": "roam.docs_list",
                "description": "List built-in harness documentation entries.",
                "inputSchema": {
                    "type": "object",
                    "additionalProperties": false,
                    "properties": {}
                }
            },
            {
                "name": "roam.docs_read",
                "description": "Read a harness documentation outline or a single section.",
                "inputSchema": {
                    "type": "object",
                    "additionalProperties": false,
                    "required": ["doc"],
                    "properties": {
                        "doc": { "type": "string", "minLength": 1, "maxLength": 128 },
                        "outline": { "type": "boolean" },
                        "section": { "type": "string", "maxLength": 128 }
                    }
                }
            }
        ]
    })
}

fn tool_text_content(outcome: ToolOutcome) -> Result<Value, RpcError> {
    let serialized = serde_json::to_string(&outcome.payload)
        .map_err(|err| RpcError::internal(format!("Failed to serialize tool payload: {err}")))?;
    Ok(json!({
        "content": [
            {
                "type": "text",
                "text": serialized
            }
        ],
        "isError": outcome.is_error
    }))
}

fn error_response(id: Value, err: RpcError) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": {
            "code": err.code,
            "message": err.message,
        }
    })
}

fn now_unix_secs() -> Result<u64, RpcError> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .map_err(|err| RpcError::internal(format!("System clock error: {err}")))
}

fn now_unix_millis() -> Result<u64, RpcError> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .map_err(|err| RpcError::internal(format!("System clock error: {err}")))
}

fn generate_token(expires_at: u64) -> Result<String, RpcError> {
    let hex = generate_random_hex_token().map_err(RpcError::internal)?;
    Ok(format!("arc1.{expires_at}.{hex}"))
}

fn valid_token_format(token: &str) -> bool {
    let mut parts = token.split('.');
    let Some(prefix) = parts.next() else { return false };
    let Some(expiry) = parts.next() else { return false };
    let Some(hex) = parts.next() else { return false };
    if parts.next().is_some() {
        return false;
    }
    if prefix != "arc1" {
        return false;
    }
    if expiry.is_empty()
        || !expiry.bytes().all(|byte| byte.is_ascii_digit())
        || expiry.parse::<u64>().is_err()
    {
        return false;
    }
    hex.len() == TOKEN_HEX_LEN && hex.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn has_reserved_device(path: &Path) -> bool {
    path.components().any(|component| {
        let Component::Normal(segment) = component else { return false };
        let text = segment.to_string_lossy();
        let stem = text.split('.').next().unwrap_or("").to_ascii_uppercase();
        if matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL") {
            return true;
        }
        stem.len() == 4
            && (stem.starts_with("COM") || stem.starts_with("LPT"))
            && stem.as_bytes()[3].is_ascii_digit()
            && stem.as_bytes()[3] != b'0'
    })
}

fn is_privileged_consent_tool(tool: &str) -> bool {
    let lower = tool.trim().to_ascii_lowercase();
    lower.starts_with("credential.")
        || lower.starts_with("deploy.")
        || lower.starts_with("desktop.")
        || lower.starts_with("clipboard.")
        || lower.starts_with("shell.")
        || lower.starts_with("browser.")
        || lower.starts_with("toolpack.")
}

fn card_contains_secret_or_pan(obj: &Map<String, Value>) -> bool {
    for field in ["text", "title", "source"] {
        if let Some(s) = obj.get(field).and_then(Value::as_str) {
            if memory::redact_secrets(s).1 > 0 {
                return true;
            }
        }
    }
    if let Some(tags) = obj.get("tags").and_then(Value::as_array) {
        for tag in tags {
            if let Some(s) = tag.as_str() {
                if memory::redact_secrets(s).1 > 0 {
                    return true;
                }
            }
        }
    }
    false
}

fn validate_keys(args: &Map<String, Value>, allowed: &[&str]) -> Result<(), RpcError> {
    for key in args.keys() {
        if !allowed.contains(&key.as_str()) {
            return Err(RpcError::invalid_params(format!(
                "Unknown argument: '{key}'"
            )));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn send_req(server: &ArcKitServer, req: Value) -> Value {
        let raw = server
            .handle_line(&req.to_string())
            .expect("expected JSON-RPC response");
        serde_json::from_str(&raw).expect("valid JSON response")
    }

    fn parse_tool_payload(resp: &Value) -> Value {
        let text = resp["result"]["content"][0]["text"]
            .as_str()
            .expect("tool content[0].text string");
        serde_json::from_str(text).expect("valid JSON inside content text")
    }

    fn init_params() -> Value {
        json!({
            "protocolVersion": PROTOCOL_VERSION,
            "capabilities": {},
            "clientInfo": { "name": "arc-kit-mcp-test", "version": "0.7.0" }
        })
    }

    #[test]
    fn test_initialize_ping_notifications_and_envelopes() {
        let server = ArcKitServer::new();
        let init = send_req(
            &server,
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": init_params()
            }),
        );
        assert_eq!(init["jsonrpc"], "2.0");
        assert_eq!(init["id"], 1);
        assert_eq!(init["result"]["protocolVersion"], "2024-11-05");
        assert_eq!(init["result"]["serverInfo"]["name"], "arc-kit-mcp");
        assert_eq!(init["result"]["serverInfo"]["version"], SERVER_VERSION);
        assert!(init["result"]["capabilities"]["tools"].is_object());

        let notif = server.handle_line(
            &json!({
                "jsonrpc": "2.0",
                "method": "notifications/initialized"
            })
            .to_string(),
        );
        assert!(notif.is_none());
        let unknown_notif = server.handle_line(
            &json!({
                "jsonrpc": "2.0",
                "method": "notifications/unknown"
            })
            .to_string(),
        );
        assert!(unknown_notif.is_none());
        assert!(server.handle_line("   ").is_none());

        let ping = send_req(
            &server,
            json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "ping"
            }),
        );
        assert_eq!(ping["result"], json!({}));

        let invalid_init = send_req(
            &server,
            json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "initialize",
                "params": {}
            }),
        );
        assert_eq!(invalid_init["error"]["code"], -32602);

        let null_id = send_req(
            &server,
            json!({
                "jsonrpc": "2.0",
                "id": null,
                "method": "ping"
            }),
        );
        assert_eq!(null_id["error"]["code"], -32600);

        let bad_envelope = send_req(&server, json!({ "jsonrpc": "2.0" }));
        assert_eq!(bad_envelope["error"]["code"], -32600);

        let batch = send_req(&server, json!([{"jsonrpc":"2.0","id":1,"method":"ping"}]));
        assert_eq!(batch["error"]["code"], -32600);

        let bad_method = send_req(
            &server,
            json!({
                "jsonrpc": "2.0",
                "id": "req-99",
                "method": "unknown/method"
            }),
        );
        assert_eq!(bad_method["id"], "req-99");
        assert_eq!(bad_method["error"]["code"], -32601);

        let raw_parse_err = server
            .handle_line("{malformed json")
            .expect("parse error response");
        let parse_err: Value = serde_json::from_str(&raw_parse_err).expect("valid JSON");
        assert_eq!(parse_err["jsonrpc"], "2.0");
        assert_eq!(parse_err["id"], Value::Null);
        assert_eq!(parse_err["error"]["code"], -32700);
    }

    #[test]
    fn test_tools_list_schemas_and_descriptions() {
        let server = ArcKitServer::new();
        let resp = send_req(
            &server,
            json!({
                "jsonrpc": "2.0",
                "id": 10,
                "method": "tools/list"
            }),
        );
        let tools = resp["result"]["tools"].as_array().expect("tools array");
        let names: Vec<&str> = tools
            .iter()
            .filter_map(|tool| tool["name"].as_str())
            .collect();
        assert_eq!(
            names,
            vec![
                "prose.check",
                "claim.record",
                "consent.issue",
                "consent.verify",
                "memory.retain",
                "memory.recall",
                "gate.check",
                "library.index",
                "library.search",
                "library.get",
                "library.stats",
                "shelf.search",
                "credential.set",
                "credential.get",
                "credential.delete",
                "deploy.plan",
                "deploy.run",
                "deploy.rollback",
                "roam.search",
                "roam.handoff",
                "roam.docs_list",
                "roam.docs_read"
            ]
        );
        for tool in tools {
            let schema = &tool["inputSchema"];
            if let Some(branches) = schema["oneOf"].as_array() {
                assert!(!branches.is_empty());
                for branch in branches {
                    assert_eq!(branch["type"], "object");
                    assert_eq!(branch["additionalProperties"], false);
                }
            } else {
                assert_eq!(schema["type"], "object");
                assert_eq!(schema["additionalProperties"], false);
            }
            let description = tool["description"].as_str().expect("description string");
            assert!(!description.is_empty());
            assert!(lint_prose(description, true).is_empty());
        }
    }

    #[test]
    fn test_prose_check_inline_file_confinement_and_errors() {
        let server = ArcKitServer::new();
        let inline_resp = send_req(
            &server,
            json!({
                "jsonrpc": "2.0",
                "id": 20,
                "method": "tools/call",
                "params": {
                    "name": "prose.check",
                    "arguments": {
                        "text": "We leverage this system.\n"
                    }
                }
            }),
        );
        let payload = parse_tool_payload(&inline_resp);
        assert_eq!(inline_resp["result"]["isError"], false);
        assert!(!payload["ok"].as_bool().unwrap());
        assert!(payload["count"].as_u64().unwrap() > 0);

        let clean = send_req(
            &server,
            json!({
                "jsonrpc": "2.0",
                "id": 21,
                "method": "tools/call",
                "params": { "name": "prose.check", "arguments": { "text": "Clear factual statement.\n" } }
            }),
        );
        let clean_payload = parse_tool_payload(&clean);
        assert_eq!(clean_payload["ok"], true);
        assert_eq!(clean_payload["count"], 0);

        let crlf = send_req(
            &server,
            json!({
                "jsonrpc": "2.0",
                "id": 22,
                "method": "tools/call",
                "params": { "name": "prose.check", "arguments": { "text": "Clear factual statement.\r\nWe leverage this system.\n" } }
            }),
        );
        assert_eq!(parse_tool_payload(&crlf)["count"], payload["count"]);

        let tmp_dir = { let p = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../build/test-tmp"); let _ = std::fs::create_dir_all(&p); p }.join(format!("arc-kit-mcp-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp_dir);
        fs::create_dir_all(&tmp_dir).expect("create temp workspace");
        fs::write(tmp_dir.join("clean.md"), "Clear factual statement.\n").expect("write file");
        let rooted = ArcKitServer::with_root(&tmp_dir);
        let file_resp = send_req(
            &rooted,
            json!({
                "jsonrpc": "2.0",
                "id": 23,
                "method": "tools/call",
                "params": { "name": "prose.check", "arguments": { "path": "clean.md" } }
            }),
        );
        let file_payload = parse_tool_payload(&file_resp);
        assert_eq!(file_payload["ok"], true);
        assert_eq!(file_payload["count"], 0);

        let outside = { let p = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../build/test-tmp"); let _ = std::fs::create_dir_all(&p); p }.join("arc-kit-mcp-outside.txt");
        fs::write(&outside, "outside").expect("write outside file");
        let outside_resp = send_req(
            &rooted,
            json!({
                "jsonrpc": "2.0",
                "id": 24,
                "method": "tools/call",
                "params": { "name": "prose.check", "arguments": { "path": outside.to_string_lossy() } }
            }),
        );
        assert_eq!(outside_resp["result"]["isError"], true);
        assert!(parse_tool_payload(&outside_resp)["error"].as_str().unwrap().contains("outside"));

        let traversal = send_req(
            &rooted,
            json!({
                "jsonrpc": "2.0",
                "id": 25,
                "method": "tools/call",
                "params": { "name": "prose.check", "arguments": { "path": "../outside.txt" } }
            }),
        );
        assert_eq!(traversal["result"]["isError"], true);

        let missing = send_req(
            &rooted,
            json!({
                "jsonrpc": "2.0",
                "id": 26,
                "method": "tools/call",
                "params": { "name": "prose.check", "arguments": { "path": "missing.md" } }
            }),
        );
        assert_eq!(missing["result"]["isError"], true);

        let both = send_req(
            &server,
            json!({
                "jsonrpc": "2.0",
                "id": 27,
                "method": "tools/call",
                "params": { "name": "prose.check", "arguments": { "text": "Clear.", "path": "clean.md" } }
            }),
        );
        assert_eq!(both["error"]["code"], -32602);
        let none = send_req(
            &server,
            json!({
                "jsonrpc": "2.0",
                "id": 28,
                "method": "tools/call",
                "params": { "name": "prose.check", "arguments": {} }
            }),
        );
        assert_eq!(none["error"]["code"], -32602);
        let unknown_arg = send_req(
            &server,
            json!({
                "jsonrpc": "2.0",
                "id": 29,
                "method": "tools/call",
                "params": { "name": "prose.check", "arguments": { "text": "Clear.", "strict": false } }
            }),
        );
        assert_eq!(unknown_arg["error"]["code"], -32602);
        let _ = fs::remove_file(&outside);
        let _ = fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn test_claim_record_and_limits() {
        let server = ArcKitServer::new();
        let first = send_req(
            &server,
            json!({
                "jsonrpc": "2.0",
                "id": 30,
                "method": "tools/call",
                "params": {
                    "name": "claim.record",
                    "arguments": {
                        "text": "  Clean-room workspace builds without unsafe code.  ",
                        "evidence_level": "measured",
                        "source": " cargo test "
                    }
                }
            }),
        );
        let first_payload = parse_tool_payload(&first);
        assert_eq!(first_payload, json!({"ok": true, "id": 1, "count": 1}));
        let snapshot = server.claims_snapshot();
        assert_eq!(snapshot[0]["text"], "Clean-room workspace builds without unsafe code.");
        assert_eq!(snapshot[0]["source"], "cargo test");

        let invalid_level = send_req(
            &server,
            json!({
                "jsonrpc": "2.0",
                "id": 31,
                "method": "tools/call",
                "params": {
                    "name": "claim.record",
                    "arguments": { "text": "Some claim", "evidence_level": "speculative", "source": "notes" }
                }
            }),
        );
        assert_eq!(invalid_level["error"]["code"], -32602);

        let empty_text = send_req(
            &server,
            json!({
                "jsonrpc": "2.0",
                "id": 32,
                "method": "tools/call",
                "params": {
                    "name": "claim.record",
                    "arguments": { "text": "   ", "evidence_level": "measured", "source": "notes" }
                }
            }),
        );
        assert_eq!(empty_text["error"]["code"], -32602);

        let unknown_key = send_req(
            &server,
            json!({
                "jsonrpc": "2.0",
                "id": 33,
                "method": "tools/call",
                "params": {
                    "name": "claim.record",
                    "arguments": { "text": "Some claim", "evidence_level": "measured", "source": "notes", "extra": true }
                }
            }),
        );
        assert_eq!(unknown_key["error"]["code"], -32602);
    }

    #[test]
    fn test_consent_issue_verify_expiry_and_errors() {
        let server = ArcKitServer::new();
        let issued = send_req(
            &server,
            json!({
                "jsonrpc": "2.0",
                "id": 40,
                "method": "tools/call",
                "params": { "name": "consent.issue", "arguments": { "tool": "prose.check" } }
            }),
        );
        let issued_payload = parse_tool_payload(&issued);
        assert_eq!(issued_payload["ok"], true);
        let token = issued_payload["token"].as_str().expect("token string");
        let expires_at = issued_payload["expires_at"].as_u64().expect("expires_at u64");
        let parts: Vec<&str> = token.split('.').collect();
        assert_eq!(parts.len(), 3);
        assert_eq!(parts[0], "arc1");
        assert_eq!(parts[1], expires_at.to_string());
        assert_eq!(parts[2].len(), TOKEN_HEX_LEN);

        let verified = send_req(
            &server,
            json!({
                "jsonrpc": "2.0",
                "id": 41,
                "method": "tools/call",
                "params": { "name": "consent.verify", "arguments": { "token": token, "tool": "prose.check" } }
            }),
        );
        assert_eq!(
            parse_tool_payload(&verified),
            json!({"valid": true, "expired": false, "tool": "prose.check"})
        );

        let wrong_tool = send_req(
            &server,
            json!({
                "jsonrpc": "2.0",
                "id": 42,
                "method": "tools/call",
                "params": { "name": "consent.verify", "arguments": { "token": token, "tool": "claim.record" } }
            }),
        );
        assert_eq!(parse_tool_payload(&wrong_tool)["valid"], false);

        let unknown = send_req(
            &server,
            json!({
                "jsonrpc": "2.0",
                "id": 43,
                "method": "tools/call",
                "params": {
                    "name": "consent.verify",
                    "arguments": {
                        "token": "arc1.9999999999.0000000000000000000000000000000000000000000000000000000000000000",
                        "tool": "prose.check"
                    }
                }
            }),
        );
        assert_eq!(parse_tool_payload(&unknown)["valid"], false);

        {
            let mut guard = server.lock_state();
            guard.consents.insert(
                format!("arc1.1.{}", "a".repeat(TOKEN_HEX_LEN)),
                IssuedConsent {
                    tool: "claim.record".to_string(),
                    expires_at: 1,
                    last_used_seq: 1,
                },
            );
        }
        let expired = send_req(
            &server,
            json!({
                "jsonrpc": "2.0",
                "id": 44,
                "method": "tools/call",
                "params": {
                    "name": "consent.verify",
                    "arguments": { "token": format!("arc1.1.{}", "a".repeat(TOKEN_HEX_LEN)), "tool": "claim.record" }
                }
            }),
        );
        assert_eq!(
            parse_tool_payload(&expired),
            json!({"valid": false, "expired": true, "tool": "claim.record"})
        );

        let bad_ttl = send_req(
            &server,
            json!({
                "jsonrpc": "2.0",
                "id": 45,
                "method": "tools/call",
                "params": { "name": "consent.issue", "arguments": { "tool": "prose.check", "ttl_days": 400000 } }
            }),
        );
        assert!(bad_ttl["error"]["message"].as_str().unwrap().contains("365000"));
    }

    #[test]
    fn test_memory_and_gate_tools() {
        let server = ArcKitServer::new();
        let retained = send_req(
            &server,
            json!({
                "jsonrpc": "2.0",
                "id": 60,
                "method": "tools/call",
                "params": {
                    "name": "memory.retain",
                    "arguments": {
                        "text": "Clean-room Rust builds with locked dependencies.",
                        "context": "ci",
                        "tags": ["project:ArcHarness", "date:2026-12-15"],
                        "labels": { "type": "fact", "evidence": "measured" }
                    }
                }
            }),
        );
        let retained_payload = parse_tool_payload(&retained);
        assert_eq!(retained_payload["ok"], true);
        assert_eq!(retained_payload["note"]["labels"]["status"], "active");

        let secret = send_req(
            &server,
            json!({
                "jsonrpc": "2.0",
                "id": 61,
                "method": "tools/call",
                "params": {
                    "name": "memory.retain",
                    "arguments": { "text": concat!("token sk-", "123456789012345678901234") } // privacy-scan: allow
                }
            }),
        );
        let secret_payload = parse_tool_payload(&secret);
        assert_eq!(secret_payload["ok"], false);
        assert_eq!(secret_payload["rule"], "R007");

        let twin = send_req(
            &server,
            json!({
                "jsonrpc": "2.0",
                "id": 62,
                "method": "tools/call",
                "params": {
                    "name": "memory.retain",
                    "arguments": { "text": "Clean-room Rust builds with locked dependencies." }
                }
            }),
        );
        let twin_payload = parse_tool_payload(&twin);
        assert!(twin_payload["supersededId"].as_str().is_some());

        let recall = send_req(
            &server,
            json!({
                "jsonrpc": "2.0",
                "id": 63,
                "method": "tools/call",
                "params": { "name": "memory.recall", "arguments": { "query": "locked dependencies" } }
            }),
        );
        assert_eq!(parse_tool_payload(&recall)["notes"].as_array().unwrap().len(), 1);
        let recall_all = send_req(
            &server,
            json!({
                "jsonrpc": "2.0",
                "id": 64,
                "method": "tools/call",
                "params": { "name": "memory.recall", "arguments": { "include_inactive": true } }
            }),
        );
        assert_eq!(parse_tool_payload(&recall_all)["notes"].as_array().unwrap().len(), 2);

        let bad_label = send_req(
            &server,
            json!({
                "jsonrpc": "2.0",
                "id": 65,
                "method": "tools/call",
                "params": {
                    "name": "memory.retain",
                    "arguments": { "text": "Another note", "labels": { "type": "unknown" } }
                }
            }),
        );
        assert_eq!(bad_label["error"]["code"], -32602);

        let candidate = format!("sha256:{}", "a".repeat(64));
        let gate_ok = send_req(
            &server,
            json!({
                "jsonrpc": "2.0",
                "id": 66,
                "method": "tools/call",
                "params": {
                    "name": "gate.check",
                    "arguments": {
                        "candidateHash": candidate,
                        "checks": [{ "id": "tests", "passed": true }],
                        "texts": [{ "id": "status", "text": "Model built with random weights." }]
                    }
                }
            }),
        );
        let gate_ok_payload = parse_tool_payload(&gate_ok);
        assert_eq!(gate_ok_payload["ok"], true);
        assert_eq!(gate_ok_payload["verdict"], "accepted");

        let gate_bad = send_req(
            &server,
            json!({
                "jsonrpc": "2.0",
                "id": 67,
                "method": "tools/call",
                "params": {
                    "name": "gate.check",
                    "arguments": {
                        "candidateHash": "a".repeat(64),
                        "checks": [{ "id": "tests", "exit": 1 }],
                        "texts": [{ "id": "status", "text": "We leverage this system." }]
                    }
                }
            }),
        );
        let gate_bad_payload = parse_tool_payload(&gate_bad);
        assert_eq!(gate_bad_payload["ok"], false);
        assert_eq!(gate_bad_payload["verdict"], "unmet");
        assert!(gate_bad_payload["failedChecks"].as_array().unwrap().contains(&json!("prose:status")));
    }

    #[test]
    fn test_memory_secret_edge_cases_and_supersession_rules() {
        for sample in [
            concat!("env_sk", "-proj1234567890abcdef"),
            concat!("Bearer  ", "abcdef1234567890"),
            concat!("Authorization: Basic ", "dXNlcjpwYXNzMTIzNDU2"),
            concat!(
                "Authorization: Digest username=\"alice_digest\", realm=\"arc\", nonce=\"n123\", uri=\"/v1\", response=\"",
                "digest_resp_9876543210\"\r\nHost: localhost"
            ),
            concat!("{\"password\": \"", "s3cr3t_json_pw_123456\"}"),
            concat!("query?token=", "plain_tok_123456abcdef"),
            concat!("token github_pat", "_1234567890abcdef1234"),
            concat!(
                "-----BEGIN ",
                "PGP PRIVATE KEY BLOCK-----\nsecret\n-----END ",
                "PGP PRIVATE KEY BLOCK-----"
            ),
        ] {
            let (clean, count) = memory::redact_secrets(sample);
            assert!(count >= 1, "expected redaction for {sample}");
            assert!(!clean.contains("1234567890abcdef"), "secret left in {sample}");
            assert!(!clean.contains("dXNlcjpwYXNzMTIzNDU2"), "Basic auth payload left in {sample}");
            assert!(!clean.contains("alice_digest"), "Digest username left in {sample}: {clean}");
            assert!(!clean.contains("digest_resp_9876543210"), "Digest response left in {sample}: {clean}");
            assert!(!clean.contains("s3cr3t_json_pw_123456"), "JSON password left in {sample}");
            assert!(!clean.contains("plain_tok_123456abcdef"), "plain token= left in {sample}");
            assert!(!clean.contains("secret"), "PEM body left in {sample}");
        }
        let (clean, count) = memory::redact_secrets(concat!("-----BEGIN ", "RSA PRIVATE KEY-----\nbody"));
        assert_eq!(count, 1);
        assert!(!clean.contains("BEGIN"));

        let mut store = memory::MemoryStore::new();
        let obj = |value: Value| value.as_object().cloned().unwrap();
        let first = store
            .retain(&obj(json!({ "text": "Set max retries to 0" })), 10)
            .unwrap();
        assert_eq!(first["ok"], true);
        let second = store
            .retain(&obj(json!({ "text": "Set max retries to 5" })), 11)
            .unwrap();
        assert!(second.get("supersededId").is_none());
        assert_eq!(store.recall(&obj(json!({}))).unwrap()["notes"].as_array().unwrap().len(), 2);

        let draft = store
            .retain(
                &obj(json!({ "text": "Another note", "labels": { "status": "draft" } })),
                12,
            )
            .unwrap();
        assert_eq!(draft["ok"], true);
        let active = store
            .retain(&obj(json!({ "text": "Another note" })), 13)
            .unwrap();
        assert_eq!(active["ok"], true);

        let bad_supersedes = store.retain(
            &obj(json!({ "text": "Safe text", "supersedes": "sk-1234567890123456" })),
            14,
        );
        assert!(bad_supersedes.is_err());
        let bad_type = store.recall(&obj(json!({ "type": "bogus" })));
        assert!(bad_type.is_err());
    }

    #[test]
    fn test_library_and_shelf_tools() {
        let server = ArcKitServer::new();
        let indexed = send_req(
            &server,
            json!({
                "jsonrpc": "2.0",
                "id": 70,
                "method": "tools/call",
                "params": {
                    "name": "library.index",
                    "arguments": {
                        "cards": [{
                            "id": "card-1",
                            "title": "Calibration packet",
                            "text": "Calibration packet for quotient graph memory reduction.",
                            "tags": ["memory"]
                        }]
                    }
                }
            }),
        );
        let indexed_payload = parse_tool_payload(&indexed);
        assert_eq!(indexed_payload["ok"], true);
        assert_eq!(indexed_payload["indexed"], 1);

        let duplicate = send_req(
            &server,
            json!({
                "jsonrpc": "2.0",
                "id": 71,
                "method": "tools/call",
                "params": {
                    "name": "library.index",
                    "arguments": {
                        "id": "card-2",
                        "text": "Calibration packet for quotient graph memory reduction."
                    }
                }
            }),
        );
        assert_eq!(parse_tool_payload(&duplicate)["skippedBySha256"], 1);

        let searched = send_req(
            &server,
            json!({
                "jsonrpc": "2.0",
                "id": 72,
                "method": "tools/call",
                "params": {
                    "name": "library.search",
                    "arguments": { "query": "calibration memory", "tags": ["memory"] }
                }
            }),
        );
        let hits = parse_tool_payload(&searched);
        assert_eq!(hits["count"], 1);
        assert_eq!(hits["hits"][0]["id"], "card-1");

        let shelf = send_req(
            &server,
            json!({
                "jsonrpc": "2.0",
                "id": 73,
                "method": "tools/call",
                "params": {
                    "name": "shelf.search",
                    "arguments": { "query": "camera-relative deep zoom nanometre frames", "k": 5 }
                }
            }),
        );
        let shelf_payload = parse_tool_payload(&shelf);
        assert_eq!(shelf_payload["hits"][0]["chunkId"], "ms-1");

        let bad = send_req(
            &server,
            json!({
                "jsonrpc": "2.0",
                "id": 74,
                "method": "tools/call",
                "params": { "name": "library.search", "arguments": { "query": "" } }
            }),
        );
        assert_eq!(bad["error"]["code"], -32602);
    }

    #[test]
    fn test_deploy_and_credential_tools() {
        let server = ArcKitServer::new();
        let fingerprint = format!("SHA256:{}", "A".repeat(43));
        let plan_resp = send_req(
            &server,
            json!({
                "jsonrpc": "2.0",
                "id": 80,
                "method": "tools/call",
                "params": {
                    "name": "deploy.plan",
                    "arguments": {
                        "host": "memory.example.org",
                        "user": "arc-admin",
                        "port": 2222,
                        "hostFingerprint": fingerprint,
                        "publicDomain": "mem.example.org"
                    }
                }
            }),
        );
        let plan_payload = parse_tool_payload(&plan_resp);
        assert_eq!(plan_payload["ok"], true);
        assert_eq!(plan_payload["bindings"]["gateway"], "127.0.0.1:8890:8890");
        assert_eq!(plan_payload["steps"].as_array().unwrap().len(), 5);

        let run_resp = send_req(
            &server,
            json!({
                "jsonrpc": "2.0",
                "id": 81,
                "method": "tools/call",
                "params": {
                    "name": "deploy.run",
                    "arguments": {
                        "plan": plan_payload,
                        "state": { "deployedVersion": null, "history": [] }
                    }
                }
            }),
        );
        let run_payload = parse_tool_payload(&run_resp);
        assert_eq!(run_payload["ok"], true);
        assert_eq!(run_payload["state"]["deployedVersion"], "1.0.0");
        assert_eq!(run_payload["idempotent"], false);

        let second = send_req(
            &server,
            json!({
                "jsonrpc": "2.0",
                "id": 82,
                "method": "tools/call",
                "params": {
                    "name": "deploy.run",
                    "arguments": {
                        "plan": plan_payload,
                        "state": run_payload["state"]
                    }
                }
            }),
        );
        assert_eq!(parse_tool_payload(&second)["idempotent"], true);

        let rollback_resp = send_req(
            &server,
            json!({
                "jsonrpc": "2.0",
                "id": 83,
                "method": "tools/call",
                "params": {
                    "name": "deploy.rollback",
                    "arguments": { "state": run_payload["state"] }
                }
            }),
        );
        let rollback_payload = parse_tool_payload(&rollback_resp);
        assert_eq!(rollback_payload["ok"], true);
        assert_eq!(rollback_payload["restoredVersion"], Value::Null);

        let webview = send_req(
            &server,
            json!({
                "jsonrpc": "2.0",
                "id": 84,
                "method": "tools/call",
                "params": {
                    "name": "deploy.plan",
                    "arguments": { "hostFingerprint": fingerprint, "passwordInWebview": true }
                }
            }),
        );
        let webview_payload = parse_tool_payload(&webview);
        assert_eq!(webview_payload["ok"], false);
        assert_eq!(webview_payload["rule"], "R007");

        let bad_credential = send_req(
            &server,
            json!({
                "jsonrpc": "2.0",
                "id": 85,
                "method": "tools/call",
                "params": {
                    "name": "credential.get",
                    "arguments": { "service": "bad service!", "key": "k" }
                }
            }),
        );
        assert_eq!(bad_credential["error"]["code"], -32602);
    }

    #[test]
    fn test_readme_passes_strict_prose_lint() {
        let findings = lint_prose(include_str!("../README.md"), true);
        assert!(findings.is_empty(), "README findings: {findings:?}");
    }

    #[test]
    fn test_p1_6_consent_lru_4096_explicit_user_consent_astral_utf16_and_r007_pan_redaction() {
        let op_tok = "mcp-operator-test-secret-0123456789";
        let server = ArcKitServer::new().with_operator_token(op_tok);

        // 1. Explicit user consent + out-of-band operator_token required for privileged tools & credential operations
        let unapproved_priv = send_req(
            &server,
            json!({
                "jsonrpc": "2.0",
                "id": 201,
                "method": "tools/call",
                "params": {
                    "name": "consent.issue",
                    "arguments": { "tool": "credential.get" }
                }
            }),
        );
        assert_eq!(unapproved_priv["result"]["isError"], true);
        assert_eq!(parse_tool_payload(&unapproved_priv)["rule"], "R009");

        // Same-caller self-grant attempt (user_approved: true WITHOUT out-of-band operator_token) must fail closed (R009)
        let self_grant_priv = send_req(
            &server,
            json!({
                "jsonrpc": "2.0",
                "id": 2011,
                "method": "tools/call",
                "params": {
                    "name": "consent.issue",
                    "arguments": { "tool": "credential.get", "user_approved": true }
                }
            }),
        );
        assert_eq!(self_grant_priv["result"]["isError"], true);
        assert_eq!(parse_tool_payload(&self_grant_priv)["rule"], "R009");

        let unconsented_cred = send_req(
            &server,
            json!({
                "jsonrpc": "2.0",
                "id": 202,
                "method": "tools/call",
                "params": {
                    "name": "credential.get",
                    "arguments": { "service": "arc-harness", "key": "test-key" }
                }
            }),
        );
        assert_eq!(unconsented_cred["result"]["isError"], true);
        assert_eq!(parse_tool_payload(&unconsented_cred)["rule"], "R009");

        let approved_priv = send_req(
            &server,
            json!({
                "jsonrpc": "2.0",
                "id": 203,
                "method": "tools/call",
                "params": {
                    "name": "consent.issue",
                    "arguments": {
                        "tool": "credential.get",
                        "user_approved": true,
                        "operator_token": op_tok
                    }
                }
            }),
        );
        let first_tok = parse_tool_payload(&approved_priv)["token"]
            .as_str()
            .unwrap()
            .to_string();

        // user_approved: true WITHOUT consent_token, token WITHOUT user_approved: true,
        // and user_approved: true WITH wrong-tool or forged consent_token must ALL fail closed (R009)
        for bad_args in [
            json!({ "service": "arc-harness", "key": "test-key", "user_approved": true }),
            json!({ "service": "arc-harness", "key": "test-key", "consent_token": first_tok }),
            json!({
                "service": "arc-harness",
                "key": "test-key",
                "user_approved": true,
                "consent_token": format!("arc1.1.{}", "b".repeat(TOKEN_HEX_LEN))
            }),
        ] {
            let denied = send_req(
                &server,
                json!({
                    "jsonrpc": "2.0",
                    "id": 204,
                    "method": "tools/call",
                    "params": { "name": "credential.get", "arguments": bad_args }
                }),
            );
            assert_eq!(denied["result"]["isError"], true, "expected R009 denial for {bad_args}");
            assert_eq!(parse_tool_payload(&denied)["rule"], "R009");
        }
        // Wrong-tool token (first_tok is for credential.get, NOT credential.delete) + user_approved: true must fail closed
        let wrong_tool_cred = send_req(
            &server,
            json!({
                "jsonrpc": "2.0",
                "id": 205,
                "method": "tools/call",
                "params": {
                    "name": "credential.delete",
                    "arguments": {
                        "service": "arc-harness",
                        "key": "test-key",
                        "user_approved": true,
                        "consent_token": first_tok
                    }
                }
            }),
        );
        assert_eq!(wrong_tool_cred["result"]["isError"], true);
        assert_eq!(parse_tool_payload(&wrong_tool_cred)["rule"], "R009");

        // 2. Bounded 4,096-entry consent LRU eviction: keep first_tok hot via verify,
        //    fill to 4,096, issue #4,097, and verify second_tok (LRU) was evicted while first_tok survived!
        let mut second_tok = String::new();
        for idx in 1..MAX_CONSENTS {
            let r = send_req(
                &server,
                json!({
                    "jsonrpc": "2.0",
                    "id": 300 + idx,
                    "method": "tools/call",
                    "params": {
                        "name": "consent.issue",
                        "arguments": { "tool": "prose.check" }
                    }
                }),
            );
            let tok = parse_tool_payload(&r)["token"].as_str().unwrap().to_string();
            if idx == 1 {
                second_tok = tok;
            }
        }
        assert_eq!(server.lock_state().consents.len(), MAX_CONSENTS);

        // Touch first_tok so second_tok becomes the oldest LRU entry
        let touch = send_req(
            &server,
            json!({
                "jsonrpc": "2.0",
                "id": 5000,
                "method": "tools/call",
                "params": {
                    "name": "consent.verify",
                    "arguments": { "token": first_tok, "tool": "credential.get" }
                }
            }),
        );
        assert_eq!(parse_tool_payload(&touch)["valid"], true);

        // Issue #4,097 -> succeeds without capacity error and evicts second_tok
        let over_cap = send_req(
            &server,
            json!({
                "jsonrpc": "2.0",
                "id": 5001,
                "method": "tools/call",
                "params": {
                    "name": "consent.issue",
                    "arguments": { "tool": "prose.check" }
                }
            }),
        );
        assert_eq!(parse_tool_payload(&over_cap)["ok"], true);
        assert_eq!(server.lock_state().consents.len(), MAX_CONSENTS);

        let check_first = send_req(
            &server,
            json!({
                "jsonrpc": "2.0",
                "id": 5002,
                "method": "tools/call",
                "params": {
                    "name": "consent.verify",
                    "arguments": { "token": first_tok, "tool": "credential.get" }
                }
            }),
        );
        assert_eq!(parse_tool_payload(&check_first)["valid"], true);

        let check_second = send_req(
            &server,
            json!({
                "jsonrpc": "2.0",
                "id": 5003,
                "method": "tools/call",
                "params": {
                    "name": "consent.verify",
                    "arguments": { "token": second_tok, "tool": "prose.check" }
                }
            }),
        );
        assert_eq!(parse_tool_payload(&check_second)["valid"], false);

        // 3. Unified fail-closed R007 + strict 6+4 PAN masking + astral UTF-16 surrogate pairs
        let spaced_pan = concat!("4111", " 1111", " 1111", " 1111");
        let dashed_pan = concat!("4111-", "1111-", "1111-", "1111");
        let plain_pan = concat!("4111", "1111", "1111", "1111");
        let (masked, count) = memory::redact_secrets(&format!(
            "🧬 Card {spaced_pan} and cookie __Secure-1PSID=sec_cookie_value_12345 🔑"
        ));
        assert_eq!(count, 2);
        assert!(masked.contains("411111******1111"));
        assert!(!masked.contains(spaced_pan));
        assert!(!masked.contains("sec_cookie_value_12345"));
        assert!(masked.contains("🧬"));
        assert!(masked.contains("🔑"));

        // Raw JSON-RPC line with \uD83E\uDDEC astral UTF-16 surrogate pair
        let raw_astral_line = format!(
            "{{\"jsonrpc\":\"2.0\",\"id\":6001,\"method\":\"tools/call\",\"params\":{{\"name\":\"memory.retain\",\"arguments\":{{\"text\":\"Astral \\uD83E\\uDDEC card {dashed_pan}\",\"reject_on_secret\":false}}}}}}"
        );
        let raw_resp: Value = serde_json::from_str(&server.handle_line(&raw_astral_line).unwrap()).unwrap();
        let note_payload = parse_tool_payload(&raw_resp);
        assert_eq!(note_payload["ok"], true);
        assert_eq!(note_payload["note"]["text"], "Astral 🧬 card 411111******1111");

        // Fail-closed R007 refusal on unmasked PAN in memory.retain (default), claim.record, and library.index
        let pan_claim = send_req(
            &server,
            json!({
                "jsonrpc": "2.0",
                "id": 6002,
                "method": "tools/call",
                "params": {
                    "name": "claim.record",
                    "arguments": {
                        "text": format!("Billing card {spaced_pan} verified"),
                        "evidence_level": "measured",
                        "source": "audit"
                    }
                }
            }),
        );
        assert_eq!(pan_claim["result"]["isError"], true);
        assert_eq!(parse_tool_payload(&pan_claim)["rule"], "R007");

        let pan_card = send_req(
            &server,
            json!({
                "jsonrpc": "2.0",
                "id": 6003,
                "method": "tools/call",
                "params": {
                    "name": "library.index",
                    "arguments": {
                        "id": "pan-card",
                        "text": format!("Card {plain_pan}")
                    }
                }
            }),
        );
        assert_eq!(pan_card["result"]["isError"], true);
        assert_eq!(parse_tool_payload(&pan_card)["rule"], "R007");
    }
}
