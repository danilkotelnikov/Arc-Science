use serde_json::{json, Map, Value};
use std::collections::HashSet;

const VALID_TYPES: &[&str] = &["fact", "decision", "lesson", "rule", "artifact"];
const VALID_SCOPES: &[&str] = &["project", "workspace", "global", "session"];
const VALID_STATUSES: &[&str] = &["active", "superseded", "retracted", "draft"];
const VALID_EVIDENCE: &[&str] = &[
    "measured",
    "published",
    "simulated",
    "architecture",
    "target",
    "verified",
];
const VALID_SENSITIVITIES: &[&str] = &["public", "internal", "restricted"];
const MAX_NOTE_BYTES: usize = 65_536;
const MAX_CONTEXT_BYTES: usize = 16_384;
const MAX_TAGS: usize = 64;
const MAX_TAG_BYTES: usize = 256;
const MAX_NOTES: usize = 10_000;
const MAX_RECALL_LIMIT: usize = 500;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NoteLabels {
    pub note_type: String,
    pub scope: String,
    pub status: String,
    pub evidence: String,
    pub sensitivity: String,
}

impl Default for NoteLabels {
    fn default() -> Self {
        Self {
            note_type: "fact".to_string(),
            scope: "project".to_string(),
            status: "active".to_string(),
            evidence: "verified".to_string(),
            sensitivity: "internal".to_string(),
        }
    }
}

impl NoteLabels {
    pub fn to_value(&self) -> Value {
        json!({
            "type": self.note_type,
            "scope": self.scope,
            "status": self.status,
            "evidence": self.evidence,
            "sensitivity": self.sensitivity,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Note {
    pub id: String,
    pub text: String,
    pub context: String,
    pub labels: NoteLabels,
    pub supersedes: Option<String>,
    pub tags: Vec<String>,
    pub created_at: u64,
    pub enabled: bool,
}

impl Note {
    pub fn to_value(&self) -> Value {
        let mut obj = json!({
            "id": self.id,
            "text": self.text,
            "context": self.context,
            "labels": self.labels.to_value(),
            "supersedes": self.supersedes,
            "tags": self.tags,
            "createdAt": self.created_at,
        });
        if self.labels.note_type == "rule" || !self.enabled {
            if let Some(map) = obj.as_object_mut() {
                map.insert("enabled".to_string(), Value::Bool(self.enabled));
            }
        }
        obj
    }
}

#[derive(Debug, Clone)]
pub struct MemoryStore {
    pub notes: Vec<Note>,
    next_id: u64,
}

impl Default for MemoryStore {
    fn default() -> Self {
        Self::new()
    }
}

impl MemoryStore {
    pub fn new() -> Self {
        Self {
            notes: Vec::new(),
            next_id: 1,
        }
    }

    pub fn retain(&mut self, args: &Map<String, Value>, now: u64) -> Result<Value, String> {
        let raw_text = args
            .get("text")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "text must be a non-empty string".to_string())?;
        if raw_text.len() > MAX_NOTE_BYTES {
            return Err(format!("text must be at most {MAX_NOTE_BYTES} bytes"));
        }

        let raw_context = match args.get("context") {
            None | Some(Value::Null) => "",
            Some(v) => v
                .as_str()
                .ok_or_else(|| "context must be a string".to_string())?,
        };
        if raw_context.len() > MAX_CONTEXT_BYTES {
            return Err(format!("context must be at most {MAX_CONTEXT_BYTES} bytes"));
        }

        let raw_tags: Vec<String> = match args.get("tags") {
            None | Some(Value::Null) => Vec::new(),
            Some(Value::Array(items)) => {
                if items.len() > MAX_TAGS {
                    return Err(format!("tags must contain at most {MAX_TAGS} items"));
                }
                let mut out = Vec::with_capacity(items.len());
                for item in items {
                    let s = item
                        .as_str()
                        .ok_or_else(|| "tags must be an array of strings".to_string())?;
                    if s.len() > MAX_TAG_BYTES {
                        return Err(format!("each tag must be at most {MAX_TAG_BYTES} bytes"));
                    }
                    out.push(s.to_string());
                }
                out
            }
            Some(_) => return Err("tags must be an array of strings".to_string()),
        };

        let labels = parse_labels(args.get("labels"))?;

        let explicit_supersedes: Option<String> = match args.get("supersedes") {
            None | Some(Value::Null) => None,
            Some(v) => {
                let s = v
                    .as_str()
                    .ok_or_else(|| "supersedes must be a string".to_string())?
                    .trim();
                if s.is_empty() {
                    None
                } else if valid_note_id(s) {
                    Some(s.to_string())
                } else {
                    return Err("supersedes must be a note-N identifier".to_string());
                }
            }
        };

        let reject_on_secret = match args
            .get("reject_on_secret")
            .filter(|v| !v.is_null())
            .or_else(|| args.get("rejectOnSecret"))
        {
            None | Some(Value::Null) => true,
            Some(v) => v
                .as_bool()
                .ok_or_else(|| "reject_on_secret must be a boolean".to_string())?,
        };

        let dedupe_threshold = match args
            .get("dedupe_threshold")
            .filter(|v| !v.is_null())
            .or_else(|| args.get("dedupeThreshold"))
        {
            None | Some(Value::Null) => 0.75,
            Some(v) => {
                let t = v
                    .as_f64()
                    .ok_or_else(|| "dedupe_threshold must be a number".to_string())?;
                if !t.is_finite() || !(0.0..=1.0).contains(&t) {
                    return Err("dedupe_threshold must be between 0 and 1".to_string());
                }
                t
            }
        };

        let enabled = match args.get("enabled") {
            None | Some(Value::Null) => true,
            Some(v) => v
                .as_bool()
                .ok_or_else(|| "enabled must be a boolean".to_string())?,
        };

        let (clean_text, text_redactions) = redact_secrets(raw_text);
        let (clean_context, context_redactions) = redact_secrets(raw_context);
        let mut clean_tags = Vec::with_capacity(raw_tags.len());
        let mut tag_redactions = 0usize;
        for tag in &raw_tags {
            let (clean_tag, count) = redact_secrets(tag);
            tag_redactions += count;
            clean_tags.push(clean_tag);
        }

        let total_redactions = text_redactions + context_redactions + tag_redactions;
        if total_redactions > 0 && reject_on_secret {
            return Ok(json!({
                "ok": false,
                "rule": "R007",
                "error": "Refused to store note containing secret material (R007)",
            }));
        }

        if self.notes.len() >= MAX_NOTES {
            return Ok(json!({
                "ok": false,
                "error": "note capacity reached",
            }));
        }

        if let Some(ref target_id) = explicit_supersedes {
            match self.notes.iter().find(|note| &note.id == target_id) {
                Some(note) if note.labels.status == "active" => {}
                Some(_) => {
                    return Err(format!(
                        "supersedes target '{target_id}' is not active"
                    ));
                }
                None => {
                    return Err(format!("Unknown supersedes note id: {target_id}"));
                }
            }
        }

        let mut superseded_id: Option<String> = None;
        let dedupe_text = clean_text.replace("[REDACTED:R007]", " ");
        let has_dedupe_tokens = !tokenize_words(&dedupe_text).is_empty();
        let incoming_is_active =
            labels.status == "active" && (labels.note_type != "rule" || enabled);
        if incoming_is_active
            && explicit_supersedes.is_none()
            && has_dedupe_tokens
            && dedupe_threshold > 0.0
        {
            let mut best: Option<(String, f64)> = None;
            for existing in &self.notes {
                if existing.labels.status == "active"
                    && existing.labels.note_type == labels.note_type
                {
                    let similarity = jaccard_similarity(&existing.text, &clean_text);
                    if similarity > 0.0
                        && similarity >= dedupe_threshold
                        && best
                            .as_ref()
                            .map_or(true, |(_, best_score)| similarity > *best_score)
                    {
                        best = Some((existing.id.clone(), similarity));
                    }
                }
            }
            if let Some((best_id, _)) = best {
                if let Some(existing) = self.notes.iter_mut().find(|note| note.id == best_id) {
                    existing.labels.status = "superseded".to_string();
                }
                superseded_id = Some(best_id);
            }
        }

        if let Some(ref target_id) = explicit_supersedes {
            if let Some(existing) = self.notes.iter_mut().find(|note| &note.id == target_id) {
                existing.labels.status = "superseded".to_string();
                superseded_id = Some(target_id.clone());
            }
        }

        let id = format!("note-{}", self.next_id);
        self.next_id += 1;

        let final_supersedes = explicit_supersedes.or_else(|| superseded_id.clone());
        let note = Note {
            id,
            text: clean_text,
            context: clean_context,
            labels,
            supersedes: final_supersedes,
            tags: clean_tags,
            created_at: now,
            enabled,
        };
        let note_val = note.to_value();
        self.notes.push(note);

        let mut result = json!({
            "ok": true,
            "note": note_val,
        });
        if let Some(obj) = result.as_object_mut() {
            if let Some(sup_id) = superseded_id {
                obj.insert("supersededId".to_string(), Value::String(sup_id));
            }
            if total_redactions > 0 {
                obj.insert("redacted".to_string(), Value::Bool(true));
            }
        }
        Ok(result)
    }

    pub fn recall(&self, args: &Map<String, Value>) -> Result<Value, String> {
        let query = match args.get("query") {
            None | Some(Value::Null) => "",
            Some(v) => v
                .as_str()
                .ok_or_else(|| "query must be a string".to_string())?,
        };

        let include_inactive = match args
            .get("include_inactive")
            .filter(|v| !v.is_null())
            .or_else(|| args.get("includeInactive"))
        {
            None | Some(Value::Null) => false,
            Some(v) => v
                .as_bool()
                .ok_or_else(|| "include_inactive must be a boolean".to_string())?,
        };

        let type_filter: Option<String> = match args
            .get("type")
            .filter(|v| !v.is_null())
            .or_else(|| args.get("note_type"))
        {
            None | Some(Value::Null) => None,
            Some(v) => {
                let s = v
                    .as_str()
                    .ok_or_else(|| "type must be a string".to_string())?
                    .trim();
                if s.is_empty() {
                    None
                } else if VALID_TYPES.contains(&s) {
                    Some(s.to_string())
                } else {
                    return Err(format!("invalid note type filter: '{s}'"));
                }
            }
        };

        let filter_tags: Vec<String> = match args.get("tags") {
            None | Some(Value::Null) => Vec::new(),
            Some(Value::Array(items)) => {
                if items.len() > MAX_TAGS {
                    return Err(format!("tags must contain at most {MAX_TAGS} items"));
                }
                let mut out = Vec::with_capacity(items.len());
                for item in items {
                    let s = item
                        .as_str()
                        .ok_or_else(|| "tags must be an array of strings".to_string())?;
                    out.push(s.to_string());
                }
                out
            }
            Some(_) => return Err("tags must be an array of strings".to_string()),
        };

        let limit = match args.get("limit") {
            None | Some(Value::Null) => 100usize,
            Some(v) => v
                .as_u64()
                .filter(|n| (1..=MAX_RECALL_LIMIT as u64).contains(n))
                .ok_or_else(|| format!("limit must be an integer between 1 and {MAX_RECALL_LIMIT}"))?
                as usize,
        };

        let query_lower = query.to_lowercase();
        let terms: Vec<&str> = query_lower.split_whitespace().collect();

        let mut matched = Vec::new();
        for note in &self.notes {
            if matched.len() >= limit {
                break;
            }
            if !include_inactive {
                if note.labels.status != "active" {
                    continue;
                }
                if !note.enabled {
                    continue;
                }
            }

            if let Some(ref expected_type) = type_filter {
                if &note.labels.note_type != expected_type {
                    continue;
                }
            }

            if !filter_tags.is_empty()
                && !filter_tags
                    .iter()
                    .all(|wanted| note.tags.iter().any(|tag| tag == wanted))
            {
                continue;
            }

            if !terms.is_empty() {
                let haystack = format!(
                    "{} {} {}",
                    note.text,
                    note.context,
                    note.tags.join(" ")
                )
                .to_lowercase();
                if !terms.iter().all(|term| haystack.contains(term)) {
                    continue;
                }
            }

            matched.push(note.to_value());
        }

        Ok(json!({
            "ok": true,
            "notes": matched,
        }))
    }

    pub fn notes_snapshot(&self) -> Vec<Value> {
        self.notes.iter().map(Note::to_value).collect()
    }
}

fn valid_note_id(value: &str) -> bool {
    let Some(rest) = value.strip_prefix("note-") else {
        return false;
    };
    !rest.is_empty() && rest.bytes().all(|byte| byte.is_ascii_digit())
}

fn parse_labels(raw: Option<&Value>) -> Result<NoteLabels, String> {
    let mut labels = NoteLabels::default();
    let Some(val) = raw else {
        return Ok(labels);
    };
    if val.is_null() {
        return Ok(labels);
    }
    let obj = val
        .as_object()
        .ok_or_else(|| "labels must be an object".to_string())?;

    for (key, v) in obj {
        let s = v
            .as_str()
            .ok_or_else(|| format!("label '{key}' must be a string"))?;
        match key.as_str() {
            "type" => {
                if !VALID_TYPES.contains(&s) {
                    return Err(format!("invalid label value '{s}' for 'type'"));
                }
                labels.note_type = s.to_string();
            }
            "scope" => {
                if !VALID_SCOPES.contains(&s) {
                    return Err(format!("invalid label value '{s}' for 'scope'"));
                }
                labels.scope = s.to_string();
            }
            "status" => {
                if !VALID_STATUSES.contains(&s) {
                    return Err(format!("invalid label value '{s}' for 'status'"));
                }
                labels.status = s.to_string();
            }
            "evidence" => {
                if !VALID_EVIDENCE.contains(&s) {
                    return Err(format!("invalid label value '{s}' for 'evidence'"));
                }
                labels.evidence = s.to_string();
            }
            "sensitivity" => {
                if !VALID_SENSITIVITIES.contains(&s) {
                    return Err(format!("invalid label value '{s}' for 'sensitivity'"));
                }
                labels.sensitivity = s.to_string();
            }
            _ => return Err(format!("unknown label key '{key}'")),
        }
    }

    Ok(labels)
}

pub fn jaccard_similarity(a: &str, b: &str) -> f64 {
    let tokens_a = tokenize_words(a);
    let tokens_b = tokenize_words(b);
    if tokens_a.is_empty() && tokens_b.is_empty() {
        return 1.0;
    }
    let intersection = tokens_a.intersection(&tokens_b).count();
    let union = tokens_a.union(&tokens_b).count();
    if union == 0 {
        0.0
    } else {
        intersection as f64 / union as f64
    }
}

fn tokenize_words(text: &str) -> HashSet<String> {
    let lower = text.to_lowercase();
    let mut set = HashSet::new();
    let mut current = String::new();
    for ch in lower.chars() {
        if ch.is_alphanumeric() {
            current.push(ch);
        } else if !current.is_empty() {
            if current.chars().count() > 1 || current.chars().any(|c| c.is_numeric()) {
                set.insert(std::mem::take(&mut current));
            } else {
                current.clear();
            }
        }
    }
    if !current.is_empty()
        && (current.chars().count() > 1 || current.chars().any(|c| c.is_numeric()))
    {
        set.insert(current);
    }
    set
}

pub fn redact_secrets(text: &str) -> (String, usize) {
    let bytes = text.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut count = 0usize;
    let mut i = 0usize;

    while i < len {
        if let Some(end) = match_pem_private_key(bytes, i) {
            out.push_str("[REDACTED:R007]");
            count += 1;
            i = end;
            continue;
        }

        let at_boundary = i == 0 || !is_word_byte(bytes[i - 1]);
        if at_boundary {
            if let Some(end) = match_bearer(bytes, i)
                .or_else(|| match_sk(bytes, i))
                .or_else(|| match_ghp(bytes, i))
                .or_else(|| match_aiza(bytes, i))
                .or_else(|| match_prefixed(bytes, i, b"github_pat_", 16, b"_-"))
                .or_else(|| match_prefixed(bytes, i, b"gho_", 16, b""))
                .or_else(|| match_prefixed(bytes, i, b"ghu_", 16, b""))
                .or_else(|| match_prefixed(bytes, i, b"ghs_", 16, b""))
                .or_else(|| match_prefixed(bytes, i, b"ghr_", 16, b""))
                .or_else(|| match_prefixed(bytes, i, b"sk_live_", 16, b"_-"))
                .or_else(|| match_prefixed(bytes, i, b"AKIA", 16, b""))
            {
                out.push_str("[REDACTED:R007]");
                count += 1;
                i = end;
                continue;
            }
        }

        if let Some(ch) = text[i..].chars().next() {
            out.push(ch);
            i += ch.len_utf8();
        } else {
            break;
        }
    }

    (out, count)
}

fn is_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric()
}

fn find_subslice(bytes: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || bytes.len() < needle.len() {
        return None;
    }
    bytes.windows(needle.len()).position(|window| window == needle)
}

fn match_pem_private_key(bytes: &[u8], start: usize) -> Option<usize> {
    const BEGIN_PREFIX: &[u8] = b"-----BEGIN ";
    const END_PREFIX: &[u8] = b"-----END ";
    const KEY_MARKER: &[u8] = b"PRIVATE KEY";

    if !bytes.get(start..)?.starts_with(BEGIN_PREFIX) {
        return None;
    }
    let header_start = start + BEGIN_PREFIX.len();
    let close_rel = find_subslice(&bytes[header_start..], b"-----")?;
    let header_end = header_start + close_rel;
    if find_subslice(&bytes[header_start..header_end], KEY_MARKER).is_none() {
        return None;
    }
    let marker_end = header_end + 5;
    let mut pos = marker_end;
    while pos + END_PREFIX.len() <= bytes.len() {
        if bytes[pos..].starts_with(END_PREFIX) {
            let end_body_start = pos + END_PREFIX.len();
            let Some(end_close_rel) = find_subslice(&bytes[end_body_start..], b"-----") else {
                return Some(bytes.len());
            };
            let end_body_end = end_body_start + end_close_rel;
            if find_subslice(&bytes[end_body_start..end_body_end], KEY_MARKER).is_some() {
                return Some(end_body_end + 5);
            }
            pos = end_body_end + 5;
        } else {
            pos += 1;
        }
    }
    Some(bytes.len())
}

fn match_prefixed(
    bytes: &[u8],
    start: usize,
    prefix: &[u8],
    min_len: usize,
    extra: &[u8],
) -> Option<usize> {
    if !bytes.get(start..)?.starts_with(prefix) {
        return None;
    }
    let body_start = start + prefix.len();
    let mut end = body_start;
    while end < bytes.len()
        && (bytes[end].is_ascii_alphanumeric() || extra.contains(&bytes[end]))
    {
        end += 1;
    }
    if end - body_start >= min_len {
        Some(end)
    } else {
        None
    }
}

fn match_sk(bytes: &[u8], start: usize) -> Option<usize> {
    if !bytes.get(start..)?.starts_with(b"sk-") {
        return None;
    }
    let body_start = start + 3;
    let mut end = body_start;
    while end < bytes.len()
        && (bytes[end].is_ascii_alphanumeric() || bytes[end] == b'_' || bytes[end] == b'-')
    {
        end += 1;
    }
    if end - body_start >= 12 {
        Some(end)
    } else {
        None
    }
}

fn match_ghp(bytes: &[u8], start: usize) -> Option<usize> {
    if !bytes.get(start..)?.starts_with(b"ghp_") {
        return None;
    }
    let body_start = start + 4;
    let mut end = body_start;
    while end < bytes.len() && bytes[end].is_ascii_alphanumeric() {
        end += 1;
    }
    if end - body_start >= 16 {
        Some(end)
    } else {
        None
    }
}

fn match_aiza(bytes: &[u8], start: usize) -> Option<usize> {
    if !bytes.get(start..)?.starts_with(b"AIza") {
        return None;
    }
    let body_start = start + 4;
    let mut end = body_start;
    while end < bytes.len()
        && (bytes[end].is_ascii_alphanumeric() || bytes[end] == b'_' || bytes[end] == b'-')
    {
        end += 1;
    }
    if end - body_start >= 16 {
        Some(end)
    } else {
        None
    }
}

fn match_bearer(bytes: &[u8], start: usize) -> Option<usize> {
    let prefix = bytes.get(start..start + 6)?;
    if !prefix.eq_ignore_ascii_case(b"bearer") {
        return None;
    }
    let mut pos = start + 6;
    while pos < bytes.len() && bytes[pos].is_ascii_whitespace() {
        pos += 1;
    }
    if pos == start + 6 {
        return None;
    }
    let body_start = pos;
    let mut end = pos;
    while end < bytes.len() && is_bearer_token_byte(bytes[end]) {
        end += 1;
    }
    if end - body_start >= 12 {
        Some(end)
    } else {
        None
    }
}

fn is_bearer_token_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'~' | b'+' | b'/' | b'-' | b'=')
}

#[cfg(test)]
mod tests {
    use super::*;

    fn obj(val: Value) -> Map<String, Value> {
        val.as_object().cloned().unwrap()
    }

    #[test]
    fn retain_defaults_and_label_validation() {
        let mut store = MemoryStore::new();
        let res = store
            .retain(&obj(json!({ "text": "  Use Rust 2021 edition  " })), 1700000000)
            .expect("retain should succeed");
        assert_eq!(res["ok"], json!(true));
        assert_eq!(res["note"]["id"], json!("note-1"));
        assert_eq!(res["note"]["text"], json!("Use Rust 2021 edition"));
        assert_eq!(res["note"]["context"], json!(""));
        assert_eq!(res["note"]["tags"], json!([]));
        assert_eq!(res["note"]["supersedes"], Value::Null);
        assert_eq!(res["note"]["createdAt"], json!(1700000000));
        assert_eq!(
            res["note"]["labels"],
            json!({
                "type": "fact",
                "scope": "project",
                "status": "active",
                "evidence": "verified",
                "sensitivity": "internal",
            })
        );

        let err_empty = store.retain(&obj(json!({ "text": "   " })), 1);
        assert!(err_empty.is_err());

        let err_unknown_key = store.retain(
            &obj(json!({ "text": "Valid", "labels": { "owner": "alice" } })),
            2,
        );
        assert!(err_unknown_key.is_err());

        let err_unknown_val = store.retain(
            &obj(json!({ "text": "Valid", "labels": { "type": "opinion" } })),
            3,
        );
        assert!(err_unknown_val.is_err());
    }

    #[test]
    fn secret_rejection_and_redaction_r007() {
        let mut store = MemoryStore::new();

        // Default reject_on_secret = true refuses sk- key and stores nothing
        let refused = store
            .retain(
                &obj(json!({ "text": "API key is sk-proj1234567890abcdef" })), // privacy-scan: allow
                100,
            )
            .expect("R007 refusal returns Ok payload");
        assert_eq!(refused["ok"], json!(false));
        assert_eq!(refused["rule"], json!("R007"));
        assert!(store.notes_snapshot().is_empty());

        // reject_on_secret = false redacts sk-, Bearer, and PEM private key block
        let pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA1234567890\n-----END RSA PRIVATE KEY-----"; // privacy-scan: allow
        let input = format!(
            "Token Bearer abcdef1234567890 and key sk-abcdefghijkl and cert:\n{pem}"
        );
        let accepted = store
            .retain(
                &obj(json!({
                    "text": input,
                    "reject_on_secret": false,
                })),
                101,
            )
            .expect("redacted retain succeeds");
        assert_eq!(accepted["ok"], json!(true));
        assert_eq!(accepted["redacted"], json!(true));
        let stored_text = accepted["note"]["text"].as_str().unwrap();
        assert_eq!(
            stored_text,
            "Token [REDACTED:R007] and key [REDACTED:R007] and cert:\n[REDACTED:R007]"
        );
    }

    #[test]
    fn near_twin_and_explicit_supersession() {
        let mut store = MemoryStore::new();

        let r1 = store
            .retain(
                &obj(json!({
                    "text": "Deploy service worker with strict memory limits",
                    "labels": { "type": "decision" }
                })),
                10,
            )
            .unwrap();
        assert_eq!(r1["note"]["id"], json!("note-1"));

        // Near-twin with same type supersedes note-1
        let r2 = store
            .retain(
                &obj(json!({
                    "text": "Deploy service worker with strict memory limits enabled",
                    "labels": { "type": "decision" }
                })),
                20,
            )
            .unwrap();
        assert_eq!(r2["note"]["id"], json!("note-2"));
        assert_eq!(r2["supersededId"], json!("note-1"));
        assert_eq!(store.notes[0].labels.status, "superseded");
        assert_eq!(store.notes[1].labels.status, "active");

        // Explicit supersedes marks note-2 superseded
        let r3 = store
            .retain(
                &obj(json!({
                    "text": "Completely unrelated architecture note",
                    "labels": { "type": "decision" },
                    "supersedes": "note-2"
                })),
                30,
            )
            .unwrap();
        assert_eq!(r3["note"]["supersedes"], json!("note-2"));
        assert_eq!(store.notes[1].labels.status, "superseded");
    }

    #[test]
    fn recall_filters_query_tags_inactive_and_disabled_rules() {
        let mut store = MemoryStore::new();

        store
            .retain(
                &obj(json!({
                    "text": "Configure TLS certificates before launch",
                    "context": "production checklist",
                    "tags": ["security", "infra"],
                    "labels": { "type": "fact" }
                })),
                1,
            )
            .unwrap();

        // Superseded twin
        store
            .retain(
                &obj(json!({
                    "text": "Configure TLS certificates before production launch",
                    "context": "updated checklist",
                    "tags": ["security", "infra"],
                    "labels": { "type": "fact" }
                })),
                2,
            )
            .unwrap();

        // Disabled rule note
        store
            .retain(
                &obj(json!({
                    "text": "Block unverified third-party binaries",
                    "tags": ["security"],
                    "labels": { "type": "rule" },
                    "enabled": false
                })),
                3,
            )
            .unwrap();

        // Active recall matches only active fact matching both query terms (across text + tags)
        let active_res = store
            .recall(&obj(json!({ "query": "tls infra" })))
            .unwrap();
        let active_notes = active_res["notes"].as_array().unwrap();
        assert_eq!(active_notes.len(), 1);
        assert_eq!(active_notes[0]["id"], json!("note-2"));

        // Rule query skips disabled rule when include_inactive is false
        let rule_res = store
            .recall(&obj(json!({ "type": "rule" })))
            .unwrap();
        assert_eq!(rule_res["notes"].as_array().unwrap().len(), 0);

        // include_inactive returns superseded fact and disabled rule
        let all_res = store
            .recall(&obj(json!({ "include_inactive": true })))
            .unwrap();
        assert_eq!(all_res["notes"].as_array().unwrap().len(), 3);
    }
}