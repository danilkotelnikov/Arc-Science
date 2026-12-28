#![forbid(unsafe_code)]

//! Pi Roam search, sanitized handoff, and section-addressable harness documentation catalog.
//! Pure-Rust BM25 inverted index with pre-index R007/PAN redaction and `thought_signature` exclusion.

use arc_validators::security::redact_text;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionSearchRecord {
    pub session_id: String,
    pub record_id: String,
    pub kind: String,
    pub text: String,
}

#[derive(Debug, Clone)]
struct IndexedDoc {
    session_id: String,
    record_id: String,
    kind: String,
    snippet: String,
    len: usize,
    freqs: HashMap<String, usize>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SearchHit {
    pub session_id: String,
    pub record_id: String,
    pub kind: String,
    pub snippet: String,
    pub score_millis: i64,
}

#[derive(Debug, Default)]
pub struct DerivedSessionIndex {
    docs: Vec<IndexedDoc>,
    doc_freq: HashMap<String, usize>,
    total_len: usize,
}

fn tokenize(text: &str) -> Vec<String> {
    text.to_ascii_lowercase()
        .split(|c: char| !c.is_ascii_alphanumeric() && c != '_' && c != '-')
        .filter(|tok| tok.len() >= 2)
        .map(ToString::to_string)
        .collect()
}

fn is_allowed_kind(kind: &str) -> bool {
    let normalized: String = kind
        .trim()
        .to_ascii_lowercase()
        .chars()
        .map(|c| if c == '-' || c.is_ascii_whitespace() { '_' } else { c })
        .collect();
    matches!(
        normalized.as_str(),
        "message" | "claim" | "note" | "summary" | "artifact" | "tool_result"
    )
}

impl DerivedSessionIndex {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn index_record(
        &mut self,
        session_id: &str,
        record_id: &str,
        kind: &str,
        raw_text: &str,
    ) -> bool {
        if !is_allowed_kind(kind) {
            return false;
        }
        let redacted = redact_text(raw_text);
        let tokens = tokenize(&redacted);
        let len = tokens.len();
        let mut freqs: HashMap<String, usize> = HashMap::new();
        for tok in tokens {
            *freqs.entry(tok).or_insert(0) += 1;
        }
        for term in freqs.keys() {
            *self.doc_freq.entry(term.clone()).or_insert(0) += 1;
        }
        self.total_len += len;
        let snippet: String = redacted.chars().take(240).collect();
        self.docs.push(IndexedDoc {
            session_id: session_id.to_string(),
            record_id: record_id.to_string(),
            kind: kind.to_string(),
            snippet,
            len,
            freqs,
        });
        true
    }

    pub fn rebuild(&mut self, records: &[SessionSearchRecord]) {
        self.docs.clear();
        self.doc_freq.clear();
        self.total_len = 0;
        for rec in records {
            self.index_record(&rec.session_id, &rec.record_id, &rec.kind, &rec.text);
        }
    }

    pub fn search(&self, query: &str, limit: usize) -> Vec<SearchHit> {
        self.search_scoped(query, None, limit)
    }

    pub fn search_scoped(&self, query: &str, session_id: Option<&str>, limit: usize) -> Vec<SearchHit> {
        let q_tokens = tokenize(query);
        if q_tokens.is_empty() || self.docs.is_empty() || limit == 0 {
            return Vec::new();
        }
        let n = self.docs.len() as f64;
        let avg_dl = (self.total_len as f64 / n).max(1.0);
        let k1 = 1.2_f64;
        let b = 0.75_f64;

        let mut scored: Vec<SearchHit> = Vec::new();
        for doc in &self.docs {
            if let Some(target_sid) = session_id {
                if doc.session_id != target_sid {
                    continue;
                }
            }
            let mut score = 0.0_f64;
            for term in &q_tokens {
                let Some(&tf_raw) = doc.freqs.get(term) else {
                    continue;
                };
                let df = *self.doc_freq.get(term).unwrap_or(&0) as f64;
                let idf = (((n - df + 0.5) / (df + 0.5)) + 1.0).ln();
                let tf = tf_raw as f64;
                let denom = tf + k1 * (1.0 - b + b * (doc.len as f64 / avg_dl));
                score += idf * ((tf * (k1 + 1.0)) / denom);
            }
            if score > 0.0 {
                scored.push(SearchHit {
                    session_id: doc.session_id.clone(),
                    record_id: doc.record_id.clone(),
                    kind: doc.kind.clone(),
                    snippet: doc.snippet.clone(),
                    score_millis: (score * 1000.0).round() as i64,
                });
            }
        }
        scored.sort_by(|a, b| {
            b.score_millis
                .cmp(&a.score_millis)
                .then_with(|| a.record_id.cmp(&b.record_id))
        });
        scored.truncate(limit);
        scored
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SanitizedHandoff {
    pub schema: u32,
    pub source_session: String,
    pub revision: u64,
    pub goal: String,
    pub open_claims: Vec<String>,
    pub artifacts: Vec<String>,
    pub pending_reviews: Vec<String>,
    pub constraints: Vec<String>,
}

/// Build a sanitized session handoff that transfers context with zero credentials or elevations.
pub fn build_sanitized_handoff(
    source_session: &str,
    revision: u64,
    goal: &str,
    open_claims: Vec<String>,
    artifacts: Vec<String>,
    pending_reviews: Vec<String>,
    constraints: Vec<String>,
) -> Value {
    let handoff = SanitizedHandoff {
        schema: 1,
        source_session: source_session.to_string(),
        revision,
        goal: redact_text(goal),
        open_claims: open_claims.into_iter().map(|s| redact_text(&s)).collect(),
        artifacts: artifacts.into_iter().map(|s| redact_text(&s)).collect(),
        pending_reviews: pending_reviews.into_iter().map(|s| redact_text(&s)).collect(),
        constraints: constraints.into_iter().map(|s| redact_text(&s)).collect(),
    };
    json!({
        "schema": handoff.schema,
        "source_session": handoff.source_session,
        "revision": handoff.revision,
        "goal": handoff.goal,
        "open_claims": handoff.open_claims,
        "artifacts": handoff.artifacts,
        "pending_reviews": handoff.pending_reviews,
        "constraints": handoff.constraints,
        "transfers_permissions": false,
        "transfers_credentials": false,
        "transfers_elevations": false
    })
}

#[derive(Debug, Clone)]
pub struct HarnessDoc {
    pub id: String,
    pub title: String,
    pub markdown: String,
}

#[derive(Debug, Default)]
pub struct HarnessDocsCatalog {
    docs: BTreeMap<String, HarnessDoc>,
}

impl HarnessDocsCatalog {
    pub fn with_builtin_docs() -> Self {
        let mut catalog = Self::default();
        catalog.register(
            "arc:roam",
            "Arc Roam Capabilities",
            "# Overview\nCapabilities acquired from Earendil Pi Roam.\n\n## CodeMode\nLazy namespace api() discovery and bounded tool composition.\n\n## Places\nHierarchical Place and Thing authorization with timed Elevations.\n\n## Search\nDerived redacted BM25 session search and sanitized handoff packets.\n",
        );
        catalog.register(
            "arc:roadmap",
            "Arc Harness Roadmap",
            "# Milestones\nStaged plan from 0.8.x to 1.0.0.\n\n## Foundation\nStabilize manifests, search, CodeMode, and Windows pipe proof.\n\n## Collaborative\nAdd review batching, isolated widgets, and transactional plugin apply.\n\n## Standalone\nShip pure-Rust eight-crate release with zero Node host dependency.\n",
        );
        catalog
    }

    pub fn register(&mut self, id: &str, title: &str, markdown: &str) {
        self.docs.insert(
            id.to_string(),
            HarnessDoc {
                id: id.to_string(),
                title: title.to_string(),
                markdown: markdown.to_string(),
            },
        );
    }

    pub fn list_docs(&self) -> Vec<Value> {
        self.docs
            .values()
            .map(|d| json!({ "id": d.id, "title": d.title }))
            .collect()
    }

    pub fn read_doc(&self, doc_id: &str, outline_only: bool, section: Option<&str>) -> Option<Value> {
        let doc = self.docs.get(doc_id)?;
        let mut sections: Vec<(String, String)> = Vec::new();
        let mut cur_heading = String::new();
        let mut cur_lines: Vec<&str> = Vec::new();
        for line in doc.markdown.lines() {
            if let Some(rest) = line
                .strip_prefix("### ")
                .or_else(|| line.strip_prefix("## "))
                .or_else(|| line.strip_prefix("# "))
            {
                if !cur_heading.is_empty() {
                    sections.push((cur_heading, cur_lines.join("\n").trim().to_string()));
                }
                cur_heading = rest.trim().to_string();
                cur_lines = Vec::new();
            } else {
                cur_lines.push(line);
            }
        }
        if !cur_heading.is_empty() {
            sections.push((cur_heading, cur_lines.join("\n").trim().to_string()));
        }

        if outline_only {
            let headings: Vec<String> = sections.iter().map(|(h, _)| h.clone()).collect();
            return Some(json!({ "id": doc.id, "title": doc.title, "outline": headings }));
        }
        if let Some(want) = section {
            let want_lc = want.trim().to_ascii_lowercase();
            let (h, body) = sections
                .iter()
                .find(|(h, _)| h.to_ascii_lowercase() == want_lc)?;
            return Some(json!({ "id": doc.id, "title": doc.title, "section": h, "body": body }));
        }
        Some(json!({ "id": doc.id, "title": doc.title, "markdown": doc.markdown }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn search_excludes_thought_signature_redacts_secrets_and_rebuilds_deterministically() {
        let fake = ["sk", "-SECRET1234567890abcdefghij"].join("");
        let records = vec![
            SessionSearchRecord {
                session_id: "s1".to_string(),
                record_id: "r1".to_string(),
                kind: "thought_signature".to_string(),
                text: "conformal private sig".to_string(),
            },
            SessionSearchRecord {
                session_id: "s1".to_string(),
                record_id: "r1b".to_string(),
                kind: "private-reasoning".to_string(),
                text: "conformal variant kind".to_string(),
            },
            SessionSearchRecord {
                session_id: "s1".to_string(),
                record_id: "r2".to_string(),
                kind: "message".to_string(),
                text: format!("conformal calibration check key={fake}"),
            },
            SessionSearchRecord {
                session_id: "s2".to_string(),
                record_id: "r3".to_string(),
                kind: "claim".to_string(),
                text: "conformal conformal quantile bound".to_string(),
            },
        ];

        let mut idx = DerivedSessionIndex::new();
        idx.rebuild(&records);
        let hits1 = idx.search("conformal", 10);
        assert_eq!(hits1.len(), 2);
        assert!(hits1.iter().all(|h| h.record_id != "r1" && h.record_id != "r1b"));
        assert!(hits1.iter().all(|h| !h.snippet.contains(&fake)));
        let scoped = idx.search_scoped("conformal", Some("s1"), 10);
        assert_eq!(scoped.len(), 1);
        assert_eq!(scoped[0].session_id, "s1");

        idx.rebuild(&records);
        let hits2 = idx.search("conformal", 10);
        assert_eq!(hits1, hits2);
    }

    #[test]
    fn handoff_scrubs_secrets_and_never_transfers_authority() {
        let fake = ["sk", "-HANDOFF1234567890abcdefghi"].join("");
        let handoff = build_sanitized_handoff(
            "s-104",
            42,
            &format!("Finish check token={fake}"),
            vec!["c-12".to_string()],
            vec!["sha256:abc".to_string()],
            vec!["r-7".to_string()],
            vec!["read-only".to_string()],
        );
        assert_eq!(handoff["schema"], 1);
        assert_eq!(handoff["transfers_permissions"], false);
        assert_eq!(handoff["transfers_credentials"], false);
        assert_eq!(handoff["transfers_elevations"], false);
        assert!(!handoff["goal"].as_str().unwrap().contains(&fake));
    }

    #[test]
    fn docs_catalog_supports_outline_and_single_section_read() {
        let catalog = HarnessDocsCatalog::with_builtin_docs();
        assert!(catalog.list_docs().len() >= 2);
        let outline = catalog.read_doc("arc:roam", true, None).unwrap();
        assert!(outline["outline"].as_array().unwrap().contains(&json!("CodeMode")));
        let sec = catalog.read_doc("arc:roam", false, Some("codemode")).unwrap();
        assert!(sec["body"].as_str().unwrap().contains("api()"));
    }
}
