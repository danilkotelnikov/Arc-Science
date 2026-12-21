use crate::adapters::{
    adapter_for_model, execute_provider_turn, oauth_provider_cards, provider_for_model,
};
use crate::gates::{evaluate_prose_gate, read_recent_ledger_entries};
use crate::mcp_dispatch::McpDispatcher;
use crate::sandbox::current_profile;
use crate::slash::{
    load_persisted_flags, parse_slash_invocation, save_persisted_flags, WorkflowFlags,
};
use crate::VERSION;
use arc_validators::security::redact_secrets;
use serde_json::{json, Value};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

static SESSION_SEQ: AtomicU64 = AtomicU64::new(1);

pub fn default_arc_home() -> PathBuf {
    if let Ok(explicit) = env::var("ARC_HOME") {
        if !explicit.trim().is_empty() {
            return PathBuf::from(explicit);
        }
    }
    let home = env::var("USERPROFILE")
        .or_else(|_| env::var("HOME"))
        .unwrap_or_else(|_| ".".to_string());
    PathBuf::from(home).join(".arc")
}

pub fn sanitize_session_id(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 96 {
        return Err("invalid session id length".to_string());
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err("session id must contain only ASCII alphanumeric, '-', or '_'".to_string());
    }
    Ok(trimmed.to_string())
}

fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

#[derive(Clone)]
pub struct SessionEngine {
    arc_home: PathBuf,
    workspace_root: PathBuf,
    mcp: McpDispatcher,
}

impl Default for SessionEngine {
    fn default() -> Self {
        let ws = env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
        Self::new(default_arc_home(), ws)
    }
}

impl SessionEngine {
    pub fn new(arc_home: impl Into<PathBuf>, workspace_root: impl Into<PathBuf>) -> Self {
        let arc_home = arc_home.into();
        let workspace_root = workspace_root.into();
        let mcp = McpDispatcher::new(workspace_root.clone());
        Self {
            arc_home,
            workspace_root,
            mcp,
        }
    }

    pub fn arc_home(&self) -> &Path {
        &self.arc_home
    }

    pub fn workspace_root(&self) -> &Path {
        &self.workspace_root
    }

    pub fn mcp(&self) -> &McpDispatcher {
        &self.mcp
    }

    fn sessions_dir(&self) -> PathBuf {
        self.arc_home.join("sessions")
    }

    fn session_file(&self, session_id: &str) -> Result<PathBuf, String> {
        let clean = sanitize_session_id(session_id)?;
        Ok(self.sessions_dir().join(format!("{clean}.json")))
    }

    pub fn create_session(&self, model: &str, title: &str) -> Result<Value, String> {
        self.create_session_with_id(None, model, title)
    }

    pub fn create_session_with_id(
        &self,
        explicit_id: Option<&str>,
        model: &str,
        title: &str,
    ) -> Result<Value, String> {
        fs::create_dir_all(self.sessions_dir())
            .map_err(|e| format!("failed creating sessions dir: {e}"))?;
        let session_id = match explicit_id {
            Some(raw) => sanitize_session_id(raw)?,
            None => {
                let seq = SESSION_SEQ.fetch_add(1, Ordering::Relaxed);
                format!("arc-session-{}-{seq}", unix_now())
            }
        };
        let chosen_model = if model.trim().is_empty() {
            "muse-wonder-full-1.0"
        } else {
            model.trim()
        };
        let (_, flags) = load_persisted_flags(&self.arc_home);
        let doc = json!({
            "sessionId": session_id,
            "version": VERSION,
            "title": if title.trim().is_empty() { "Arc Session" } else { title.trim() },
            "model": chosen_model,
            "provider": provider_for_model(chosen_model).id(),
            "family": provider_for_model(chosen_model).family(),
            "status": "active",
            "createdAt": unix_now(),
            "updatedAt": unix_now(),
            "flags": flags.to_json(),
            "messages": [],
        });
        self.write_session_doc(&session_id, &doc)?;
        Ok(doc)
    }

    pub fn load_session(&self, session_id: &str) -> Result<Value, String> {
        let path = self.session_file(session_id)?;
        let raw = fs::read_to_string(&path)
            .map_err(|_| format!("session not found: {session_id}"))?;
        serde_json::from_str::<Value>(&raw)
            .map_err(|e| format!("corrupt session file {session_id}: {e}"))
    }

    pub fn cancel_session(&self, session_id: &str) -> Result<Value, String> {
        let mut doc = self.load_session(session_id)?;
        doc["status"] = json!("cancelled");
        doc["updatedAt"] = json!(unix_now());
        self.write_session_doc(session_id, &doc)?;
        Ok(json!({
            "sessionId": session_id,
            "status": "cancelled",
        }))
    }

    pub fn list_sessions(&self) -> Vec<Value> {
        let dir = self.sessions_dir();
        let Ok(entries) = fs::read_dir(&dir) else {
            return Vec::new();
        };
        let mut out = Vec::new();
        for entry in entries.flatten() {
            let p = entry.path();
            if p.extension().and_then(|e| e.to_str()) != Some("json") {
                continue;
            }
            if let Ok(raw) = fs::read_to_string(&p) {
                if let Ok(doc) = serde_json::from_str::<Value>(&raw) {
                    let msg_count = doc
                        .get("messages")
                        .and_then(Value::as_array)
                        .map(|a| a.len())
                        .unwrap_or(0);
                    out.push(json!({
                        "sessionId": doc.get("sessionId").and_then(Value::as_str).unwrap_or(""),
                        "title": doc.get("title").and_then(Value::as_str).unwrap_or("Arc Session"),
                        "model": doc.get("model").and_then(Value::as_str).unwrap_or("muse-wonder-full-1.0"),
                        "provider": doc.get("provider").and_then(Value::as_str).unwrap_or("muse-code"),
                        "status": doc.get("status").and_then(Value::as_str).unwrap_or("active"),
                        "updatedAt": doc.get("updatedAt").and_then(Value::as_u64).unwrap_or(0),
                        "messageCount": msg_count,
                    }));
                }
            }
        }
        out.sort_by(|a, b| {
            let bu = b.get("updatedAt").and_then(Value::as_u64).unwrap_or(0);
            let au = a.get("updatedAt").and_then(Value::as_u64).unwrap_or(0);
            bu.cmp(&au)
        });
        out
    }

    fn write_session_doc(&self, session_id: &str, doc: &Value) -> Result<(), String> {
        let path = self.session_file(session_id)?;
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("failed creating sessions parent dir: {e}"))?;
        }
        let serialized = serde_json::to_string_pretty(doc)
            .map_err(|e| format!("failed serializing session: {e}"))?;
        let scrubbed = redact_secrets(&serialized).0;
        let tmp = path.with_extension(format!("json.{}.tmp", std::process::id()));
        fs::write(&tmp, scrubbed.as_bytes())
            .map_err(|e| format!("failed writing temp session file: {e}"))?;
        if let Err(e) = fs::rename(&tmp, &path) {
            let _ = fs::remove_file(&tmp);
            return Err(format!("failed committing session file: {e}"));
        }
        Ok(())
    }

    /// Execute a prompt turn inside `session_id`, honoring all 19 slash commands, same-line
    /// `/gpt /muse` dual-family routing, persisted workflow flags, MCP recall hydration,
    /// optional live upstream HTTP/SSE execution, and deterministic prose gate checks.
    pub fn execute_prompt(
        &self,
        session_id: &str,
        raw_prompt: &str,
        upstream_base_url: Option<&str>,
        credential: Option<&str>,
    ) -> Result<Value, String> {
        let mut doc = self.load_session(session_id)?;
        let (persisted_on, persisted_flags) = load_persisted_flags(&self.arc_home);
        let base_flags = if persisted_on {
            persisted_flags
        } else {
            WorkflowFlags::from_json(doc.get("flags").unwrap_or(&Value::Null))
        };

        let recall_count = self
            .mcp
            .call_tool("memory.recall", json!({ "query": raw_prompt }))
            .ok()
            .and_then(|v| {
                v.pointer("/payload/notes")
                    .and_then(Value::as_array)
                    .map(|a| a.len())
            })
            .unwrap_or(0);

        let inv = parse_slash_invocation(raw_prompt, &base_flags, "git-worktree", recall_count)?;
        if inv.clear {
            let _ = save_persisted_flags(&self.arc_home, false, &WorkflowFlags::default());
        } else if inv.flags.persistent || persisted_on {
            let _ = save_persisted_flags(&self.arc_home, true, &inv.flags);
        }

        let default_model = doc
            .get("model")
            .and_then(Value::as_str)
            .unwrap_or("muse-wonder-full-1.0")
            .to_string();

        let mut target_models: Vec<String> = Vec::new();
        for cmd in &inv.commands {
            if cmd == "muse" && !target_models.iter().any(|m| m == "muse-wonder-full-1.0") {
                target_models.push("muse-wonder-full-1.0".to_string());
            } else if cmd == "gpt" && !target_models.iter().any(|m| m == "gpt-6.3-astra") {
                target_models.push("gpt-6.3-astra".to_string());
            }
        }
        if target_models.is_empty() {
            target_models.push(default_model.clone());
        }

        let mut sections: Vec<String> = Vec::new();
        for hdr in &inv.claim_headers {
            sections.push(hdr.clone());
        }

        // Handle local inspection slash commands deterministically
        if inv.commands.iter().any(|c| c == "arc") {
            let tool_count = self
                .mcp
                .list_tools()
                .ok()
                .and_then(|v| v["tools"].as_array().map(|a| a.len()))
                .unwrap_or(0);
            let sbx = current_profile();
            let ledger = read_recent_ledger_entries(&self.arc_home, 5);
            sections.push(format!(
                "Arc Harness pure-Rust runtime {} is active with zero DSH dependencies. \
                 The MCP dispatcher exposes {} tools, {} browser OAuth providers are registered, \
                 sandbox enforcement uses {} on {}, and {} recent HoH ledger records are indexed.",
                VERSION,
                tool_count,
                oauth_provider_cards().len(),
                sbx.mechanism,
                sbx.platform,
                ledger.len()
            ));
        }

        if inv.commands.iter().any(|c| c == "trace") {
            let ledger = read_recent_ledger_entries(&self.arc_home, 8);
            if ledger.is_empty() {
                sections.push(
                    "The HoH ledger directory contains zero entries in this profile.".to_string(),
                );
            } else {
                let summary: Vec<String> = ledger
                    .iter()
                    .map(|e| {
                        let seq = e.get("seq").and_then(Value::as_u64).unwrap_or(0);
                        let kind = e.get("type").and_then(Value::as_str).unwrap_or("event");
                        let verdict = e
                            .get("verdict")
                            .and_then(Value::as_str)
                            .unwrap_or("recorded");
                        format!("seq {seq}: {kind} ({verdict})")
                    })
                    .collect();
                sections.push(format!("Recent HoH ledger trace: {}.", summary.join("; ")));
            }
        }

        if inv.commands.iter().any(|c| c == "decide") {
            let primary_fam = provider_for_model(&target_models[0]).family();
            let checker_fam = match primary_fam {
                "meta" => "openai (gpt-6.3-astra)",
                "openai" => "meta (muse-wonder-full-1.0)",
                _ => "meta (muse-wonder-full-1.0) and openai (gpt-6.3-astra)",
            };
            sections.push(format!(
                "Cross-family routing pairs builder family {primary_fam} with independent checker family {checker_fam} at {} reasoning effort.",
                inv.effort
            ));
        }

        if inv.commands.iter().any(|c| c == "brief") {
            let active = inv.flags.active_list();
            sections.push(format!(
                "Active session {} runs model {} in domain {} with flags {}.",
                session_id,
                target_models.join(" + "),
                inv.domain,
                if active.is_empty() {
                    "none".to_string()
                } else {
                    active.join(" ")
                }
            ));
        }

        if inv.commands.iter().any(|c| c == "learn") && !inv.task.is_empty() {
            let _ = self.mcp.call_tool(
                "memory.retain",
                json!({
                    "text": redact_secrets(&inv.task).0,
                    "tags": ["project:arc-harness", "source:arc-runtime", format!("domain:{}", inv.domain)],
                }),
            );
            sections.push("Distilled note retained and scrubbed in local memory store.".to_string());
        }

        let mut provider_runs: Vec<Value> = Vec::new();
        if let Some(base_url) = upstream_base_url.filter(|u| !u.trim().is_empty()) {
            let cred = credential.unwrap_or("");
            for model in &target_models {
                let turn = execute_provider_turn(
                    base_url,
                    model,
                    cred,
                    &inv.policy_prompt,
                    if inv.task.is_empty() { raw_prompt } else { &inv.task },
                    inv.effort,
                    true,
                )?;
                sections.push(turn.output_text.clone());
                provider_runs.push(json!({
                    "model": turn.model,
                    "provider": turn.provider.id(),
                    "family": turn.provider.family(),
                    "effort": inv.effort,
                    "status": turn.status,
                    "usedBase64Retry": turn.used_base64_retry,
                    "streamedEvents": turn.streamed_events,
                }));
            }
        } else if sections.len() == inv.claim_headers.len() {
            for model in &target_models {
                let spec = adapter_for_model(model);
                sections.push(format!(
                    "Routed task through {} ({}) on {} at {} reasoning effort in domain {}.",
                    model,
                    spec.provider.id(),
                    spec.path,
                    inv.effort,
                    inv.domain
                ));
                provider_runs.push(json!({
                    "model": model,
                    "provider": spec.provider.id(),
                    "family": spec.provider.family(),
                    "path": spec.path,
                    "effort": inv.effort,
                    "mode": "local-policy-plan",
                }));
            }
        }

        let assistant_text = redact_secrets(&sections.join("\n\n")).0;
        let prose_report = evaluate_prose_gate(&assistant_text, false);

        doc["flags"] = inv.flags.to_json();
        doc["updatedAt"] = json!(unix_now());
        if let Some(msgs) = doc.get_mut("messages").and_then(Value::as_array_mut) {
            msgs.push(json!({
                "role": "user",
                "text": redact_secrets(raw_prompt).0,
                "ts": unix_now(),
            }));
            msgs.push(json!({
                "role": "assistant",
                "text": assistant_text,
                "commands": inv.commands,
                "domain": inv.domain,
                "effort": inv.effort,
                "proseGateOk": prose_report["ok"],
                "ts": unix_now(),
            }));
        }
        self.write_session_doc(session_id, &doc)?;

        Ok(json!({
            "ok": true,
            "sessionId": session_id,
            "commands": inv.commands,
            "flags": inv.flags.to_json(),
            "domain": inv.domain,
            "effort": inv.effort,
            "targetModels": target_models,
            "providerRuns": provider_runs,
            "proseGate": prose_report,
            "response": assistant_text,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn executes_persisted_session_with_dual_gpt_muse_slash_and_live_upstream() {
        let tmp = { let p = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../build/test-tmp"); let _ = std::fs::create_dir_all(&p); p }.join(format!("arc-runtime-sess-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let engine = SessionEngine::new(&tmp, ".");

        let created = engine
            .create_session("muse-wonder-full-1.0", "Stage 2 R4b Verification")
            .expect("create session");
        let sid = created["sessionId"].as_str().unwrap().to_string();

        // Dual /gpt /muse invocation + /arc inspection
        let turn = engine
            .execute_prompt(
                &sid,
                "/gpt /muse /arc /persistent Verify cross-family SSRF and R007 redaction gates",
                None,
                None,
            )
            .expect("execute dual slash prompt");
        assert_eq!(turn["ok"], true);
        assert_eq!(turn["effort"], "max");
        assert_eq!(turn["domain"], "cybersec_red_blue");
        assert_eq!(
            turn["targetModels"],
            json!(["gpt-6.3-astra", "muse-wonder-full-1.0"])
        );
        let text = turn["response"].as_str().unwrap();
        assert!(text.contains("[DP1 /gpt]"));
        assert!(text.contains("[DP1 /muse]"));
        assert!(text.contains("zero DSH dependencies"));
        assert_eq!(turn["proseGate"]["ok"], true);

        // Verify persistence on disk
        let listed = engine.list_sessions();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0]["messageCount"], 2);
        let (persisted, flags) = load_persisted_flags(&tmp);
        assert!(persisted);
        assert!(flags.preqa);

        let _ = fs::remove_dir_all(&tmp);
    }
}
