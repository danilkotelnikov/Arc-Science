use serde_json::{Map, Value};
use std::collections::{HashMap, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

pub const MAX_SIGS: usize = 2000;
pub const SKIP_SIG: &str = "skip_thought_signature_validator";
pub const SIG_FILE: &str = "thought-sigs.json";

#[derive(Debug, Clone)]
pub struct SigStore {
    map: HashMap<String, String>,
    order: VecDeque<String>,
    max: usize,
    path: Option<PathBuf>,
}

impl SigStore {
    pub fn new(path: Option<PathBuf>) -> Self {
        Self::with_max(path, MAX_SIGS)
    }

    pub fn with_max(path: Option<PathBuf>, max: usize) -> Self {
        let mut store = Self {
            map: HashMap::new(),
            order: VecDeque::new(),
            max,
            path,
        };
        if let Some(ref p) = store.path.clone() {
            if let Ok(raw) = fs::read_to_string(p) {
                if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                    match val {
                        Value::Array(items) => {
                            for item in items {
                                if let Some(pair) = item.as_array() {
                                    if pair.len() >= 2 {
                                        if let (Some(id), Some(sig)) =
                                            (pair[0].as_str(), pair[1].as_str())
                                        {
                                            store.insert_in_memory(id, sig);
                                        }
                                    }
                                }
                            }
                        }
                        Value::Object(obj) => {
                            for (id, sig_val) in obj {
                                if let Some(sig) = sig_val.as_str() {
                                    store.insert_in_memory(&id, sig);
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
        }
        store
    }

    pub fn load(path: &Path) -> Self {
        Self::new(Some(path.to_path_buf()))
    }

    pub fn save(&self) -> Result<(), String> {
        let Some(ref path) = self.path else {
            return Ok(());
        };
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent)
                    .map_err(|e| format!("create signature directory: {e}"))?;
            }
        }
        let pairs: Vec<[&str; 2]> = self
            .order
            .iter()
            .filter_map(|id| self.map.get(id).map(|sig| [id.as_str(), sig.as_str()]))
            .collect();
        let encoded =
            serde_json::to_vec(&pairs).map_err(|e| format!("serialize signatures: {e}"))?;

        static TMP_SEQ: AtomicU64 = AtomicU64::new(0);
        let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let file_name = path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(SIG_FILE);
        let tmp_path = path.with_file_name(format!(".{file_name}.{}.{seq}.tmp", std::process::id()));

        fs::write(&tmp_path, &encoded).map_err(|e| format!("write temp signatures: {e}"))?;
        if let Err(e) = fs::rename(&tmp_path, path) {
            let _ = fs::remove_file(&tmp_path);
            return Err(format!("rename temp signatures: {e}"));
        }
        Ok(())
    }

    pub fn get(&self, id: &str) -> Option<&str> {
        self.map.get(id).map(String::as_str)
    }

    pub fn remember(&mut self, id: &str, sig: &str) {
        if !self.insert_in_memory(id, sig) {
            return;
        }
        if self.path.is_some() {
            let _ = self.save();
        }
    }

    fn insert_in_memory(&mut self, id: &str, sig: &str) -> bool {
        if id.is_empty() || sig.is_empty() || sig == SKIP_SIG || self.max == 0 {
            return false;
        }
        if let Some(existing) = self.map.get(id) {
            if existing == sig {
                return false;
            }
            self.map.insert(id.to_string(), sig.to_string());
            return true;
        }
        self.map.insert(id.to_string(), sig.to_string());
        self.order.push_back(id.to_string());
        while self.order.len() > self.max {
            if let Some(oldest) = self.order.pop_front() {
                self.map.remove(&oldest);
            }
        }
        true
    }

    pub fn inject(&mut self, body: &mut Value, vertex: bool) -> bool {
        let model = body
            .get("model")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        let needs = vertex || model.starts_with("google/") || model.starts_with("gemini");

        let Some(messages) = body.get_mut("messages").and_then(Value::as_array_mut) else {
            return false;
        };

        let mut changed = false;

        for msg in messages.iter_mut() {
            if msg.get("role").and_then(Value::as_str) != Some("assistant") {
                continue;
            }
            let Some(tool_calls) = msg.get_mut("tool_calls").and_then(Value::as_array_mut) else {
                continue;
            };
            if tool_calls.is_empty() {
                continue;
            }

            for tc in tool_calls.iter_mut() {
                let id = tc.get("id").and_then(Value::as_str).unwrap_or("");
                if let Some(sig) = tool_signature(tc) {
                    if !id.is_empty() {
                        self.remember(id, sig);
                    }
                } else if needs && !id.is_empty() {
                    if let Some(stored) = self.get(id).map(str::to_owned) {
                        set_tool_signature(tc, &stored);
                        changed = true;
                    }
                }
            }

            if needs && tool_signature(&tool_calls[0]).is_none() {
                let fallback = tool_calls
                    .iter()
                    .skip(1)
                    .find_map(|tc| tool_signature(tc).map(str::to_owned))
                    .unwrap_or_else(|| SKIP_SIG.to_string());
                set_tool_signature(&mut tool_calls[0], &fallback);
                changed = true;
            }
        }

        changed
    }

    pub fn capture(&mut self, payload: &Value) {
        let mut cap = SigCapture::new();
        cap.capture_chunk(payload, self);
    }
}

#[derive(Debug, Clone, Default)]
pub struct SigCapture {
    pending: HashMap<usize, (String, String)>,
}

impl SigCapture {
    pub fn new() -> Self {
        Self {
            pending: HashMap::new(),
        }
    }

    pub fn capture_chunk(&mut self, payload: &Value, store: &mut SigStore) {
        let Some(choices) = payload.get("choices").and_then(Value::as_array) else {
            return;
        };
        for choice in choices {
            for container_key in ["delta", "message"] {
                let Some(tool_calls) = choice
                    .get(container_key)
                    .and_then(|c| c.get("tool_calls"))
                    .and_then(Value::as_array)
                else {
                    continue;
                };
                for (pos, tc) in tool_calls.iter().enumerate() {
                    let idx = tc
                        .get("index")
                        .and_then(Value::as_u64)
                        .map(|n| n as usize)
                        .unwrap_or(pos);
                    let entry = self.pending.entry(idx).or_default();
                    if let Some(id) = tc
                        .get("id")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                    {
                        if !entry.0.is_empty() && entry.0 != id {
                            entry.1.clear();
                        }
                        entry.0 = id.to_string();
                    }
                    if let Some(sig) = tool_signature(tc) {
                        entry.1 = sig.to_string();
                    }
                    if !entry.0.is_empty() && !entry.1.is_empty() {
                        store.remember(&entry.0, &entry.1);
                    }
                }
            }
        }
    }
}

pub fn capture(store: &mut SigStore, payload: &Value) {
    store.capture(payload);
}

pub fn tool_signature(tc: &Value) -> Option<&str> {
    tc.get("extra_content")
        .and_then(|v| v.get("google"))
        .and_then(|v| v.get("thought_signature"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
}

pub fn set_tool_signature(tc: &mut Value, sig: &str) {
    let Some(tc_obj) = tc.as_object_mut() else {
        return;
    };
    let extra = tc_obj
        .entry("extra_content")
        .or_insert_with(|| Value::Object(Map::new()));
    if !extra.is_object() {
        *extra = Value::Object(Map::new());
    }
    let Some(extra_obj) = extra.as_object_mut() else {
        return;
    };
    let google = extra_obj
        .entry("google")
        .or_insert_with(|| Value::Object(Map::new()));
    if !google.is_object() {
        *google = Value::Object(Map::new());
    }
    if let Some(google_obj) = google.as_object_mut() {
        google_obj.insert(
            "thought_signature".to_string(),
            Value::String(sig.to_string()),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn temp_dir(name: &str) -> PathBuf {
        static TEST_SEQ: AtomicU64 = AtomicU64::new(0);
        let n = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = { let p = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../build/test-tmp"); let _ = std::fs::create_dir_all(&p); p }.join(format!(
            "arc_gateway_sigs_{name}_{}_{n}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn remember_get_trim_and_skip_constant() {
        let mut store = SigStore::with_max(None, 3);
        store.remember("", "sig_empty_id");
        store.remember("id_empty_sig", "");
        store.remember("id_skip", SKIP_SIG);
        assert_eq!(store.get("id_empty_sig"), None);
        assert_eq!(store.get("id_skip"), None);

        store.remember("c1", "s1");
        store.remember("c2", "s2");
        store.remember("c3", "s3");
        assert_eq!(store.get("c1"), Some("s1"));
        assert_eq!(store.get("c2"), Some("s2"));
        assert_eq!(store.get("c3"), Some("s3"));

        // Updating existing key does not evict oldest
        store.remember("c2", "s2_updated");
        assert_eq!(store.get("c1"), Some("s1"));
        assert_eq!(store.get("c2"), Some("s2_updated"));

        // Adding 4th key evicts oldest ("c1")
        store.remember("c4", "s4");
        assert_eq!(store.get("c1"), None);
        assert_eq!(store.get("c2"), Some("s2_updated"));
        assert_eq!(store.get("c3"), Some("s3"));
        assert_eq!(store.get("c4"), Some("s4"));
    }

    #[test]
    fn inject_google_vertex_and_non_google() {
        let mut store = SigStore::new(None);
        store.remember("call_known", "sig_stored");

        // 1. Native Google model injects stored signature and remembers existing signature
        let mut google_body = json!({
            "model": "google/gemini-2.5-pro",
            "messages": [
                {
                    "role": "assistant",
                    "tool_calls": [
                        { "id": "call_known", "type": "function" },
                        {
                            "id": "call_existing",
                            "type": "function",
                            "extra_content": {
                                "google": { "thought_signature": "sig_kept" }
                            }
                        }
                    ]
                }
            ]
        });
        assert!(store.inject(&mut google_body, false));
        assert_eq!(
            tool_signature(&google_body["messages"][0]["tool_calls"][0]),
            Some("sig_stored")
        );
        assert_eq!(
            tool_signature(&google_body["messages"][0]["tool_calls"][1]),
            Some("sig_kept")
        );
        assert_eq!(store.get("call_existing"), Some("sig_kept"));

        // 2. Non-google model untouched unless vertex=true
        let mut openai_body = json!({
            "model": "openai/gpt-4o",
            "messages": [
                {
                    "role": "assistant",
                    "tool_calls": [
                        { "id": "call_known", "type": "function" },
                        { "id": "call_unknown", "type": "function" }
                    ]
                }
            ]
        });
        let snapshot = openai_body.clone();
        assert!(!store.inject(&mut openai_body, false));
        assert_eq!(openai_body, snapshot);

        // 3. Vertex=true injects even when model name is not prefixed with google/gemini
        assert!(store.inject(&mut openai_body, true));
        assert_eq!(
            tool_signature(&openai_body["messages"][0]["tool_calls"][0]),
            Some("sig_stored")
        );
        assert_eq!(
            tool_signature(&openai_body["messages"][0]["tool_calls"][1]),
            None
        );

        // 4. First tool call gets SKIP_SIG if no signature exists on any tool call
        let mut no_sig_body = json!({
            "model": "gemini-2.5-flash",
            "messages": [
                {
                    "role": "assistant",
                    "tool_calls": [
                        { "id": "call_a", "type": "function" },
                        { "id": "call_b", "type": "function" }
                    ]
                }
            ]
        });
        assert!(store.inject(&mut no_sig_body, false));
        assert_eq!(
            tool_signature(&no_sig_body["messages"][0]["tool_calls"][0]),
            Some(SKIP_SIG)
        );
        assert_eq!(
            tool_signature(&no_sig_body["messages"][0]["tool_calls"][1]),
            None
        );
    }

    #[test]
    fn capture_non_stream_and_streaming_chunks() {
        let mut store = SigStore::new(None);

        // Non-streaming response
        let full_resp = json!({
            "choices": [{
                "message": {
                    "role": "assistant",
                    "tool_calls": [{
                        "id": "call_full",
                        "type": "function",
                        "extra_content": {
                            "google": { "thought_signature": "sig_full" }
                        }
                    }]
                }
            }]
        });
        capture(&mut store, &full_resp);
        assert_eq!(store.get("call_full"), Some("sig_full"));

        // Streaming chunks split across id and signature by index
        let mut cap = SigCapture::new();
        let chunk1 = json!({
            "choices": [{
                "delta": {
                    "tool_calls": [
                        { "index": 0, "id": "call_stream_0", "function": { "name": "fn0" } },
                        { "index": 1, "id": "call_stream_1", "function": { "name": "fn1" } }
                    ]
                }
            }]
        });
        let chunk2 = json!({
            "choices": [{
                "delta": {
                    "tool_calls": [
                        {
                            "index": 1,
                            "extra_content": { "google": { "thought_signature": "sig_stream_1" } }
                        },
                        {
                            "index": 0,
                            "extra_content": { "google": { "thought_signature": "sig_stream_0" } }
                        }
                    ]
                }
            }]
        });
        cap.capture_chunk(&chunk1, &mut store);
        assert_eq!(store.get("call_stream_0"), None);
        cap.capture_chunk(&chunk2, &mut store);
        assert_eq!(store.get("call_stream_0"), Some("sig_stream_0"));
        assert_eq!(store.get("call_stream_1"), Some("sig_stream_1"));
    }

    #[test]
    fn load_and_save_roundtrip() {
        let dir = temp_dir("roundtrip");
        let file_path = dir.join("nested").join(SIG_FILE);

        {
            let mut store = SigStore::with_max(Some(file_path.clone()), 2);
            store.remember("k1", "v1");
            store.remember("k2", "v2");
            store.remember("k3", "v3"); // evicts k1
        }

        let loaded = SigStore::load(&file_path);
        assert_eq!(loaded.get("k1"), None);
        assert_eq!(loaded.get("k2"), Some("v2"));
        assert_eq!(loaded.get("k3"), Some("v3"));

        // Also supports plain JSON object format on load
        let obj_path = dir.join("obj.json");
        fs::write(&obj_path, r#"{"obj_k":"obj_v","empty":""}"#).unwrap();
        let loaded_obj = SigStore::load(&obj_path);
        assert_eq!(loaded_obj.get("obj_k"), Some("obj_v"));
        assert_eq!(loaded_obj.get("empty"), None);

        let _ = fs::remove_dir_all(&dir);
    }
}