use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};

use arc_validators::sha256::sha256_hex;
use serde_json::{json, Map, Value};

pub const MAX_CARDS: usize = 1_000_000;
pub const MAX_TOTAL_BYTES: usize = 64 * 1024 * 1024;
pub const MAX_BATCH: usize = 1_000;
pub const MAX_CARD_TEXT_BYTES: usize = 262_144;
pub const MAX_TITLE_BYTES: usize = 512;
pub const MAX_SOURCE_BYTES: usize = 2048;
pub const MAX_LICENSE_BYTES: usize = 512;
pub const MAX_ID_BYTES: usize = 128;
pub const MAX_TAGS: usize = 32;
pub const MAX_TAG_BYTES: usize = 128;
pub const MAX_QUERY_BYTES: usize = 2048;
pub const MAX_QUERY_TERMS: usize = 32;
pub const MAX_HITS: usize = 50;
pub const DEFAULT_HITS: usize = 10;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Card {
    pub id: String,
    pub explicit_id: bool,
    pub sha256: String,
    pub title: String,
    pub text: String,
    pub source: String,
    pub license: String,
    pub tags: Vec<String>,
}

impl Card {
    fn byte_size(&self) -> usize {
        self.id.len()
            + self.title.len()
            + self.text.len()
            + self.source.len()
            + self.license.len()
            + self.tags.iter().map(String::len).sum::<usize>()
    }
}

#[derive(Debug, Clone, Default)]
pub struct LibraryStore {
    by_id: HashMap<String, Card>,
    by_sha: HashMap<String, String>,
    order: Vec<String>,
    total_bytes: usize,
}

impl LibraryStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn len(&self) -> usize {
        self.order.len()
    }

    pub fn is_empty(&self) -> bool {
        self.order.is_empty()
    }

    pub fn get(&self, id: &str) -> Option<&Card> {
        self.by_id.get(id)
    }

    pub fn get_card(&self, args: &Map<String, Value>) -> Result<Value, String> {
        for key in args.keys() {
            if key != "id" {
                return Err(format!("unknown library get argument: {key}"));
            }
        }
        let id = args
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| "'id' is required and must be a non-empty string".to_string())?;
        match self.by_id.get(id) {
            None => Ok(json!({ "ok": false, "error": "card not found" })),
            Some(card) => Ok(json!({
                "ok": true,
                "card": {
                    "id": card.id,
                    "sha256": card.sha256,
                    "title": card.title,
                    "text": card.text,
                    "source": card.source,
                    "license": card.license,
                    "tags": card.tags,
                }
            })),
        }
    }

    pub fn index(&mut self, args: &Map<String, Value>) -> Result<Value, String> {
        let mut parsed_cards = Vec::new();

        if let Some(cards_val) = args.get("cards") {
            if args.len() > 1 {
                let unknown: Vec<&str> = args
                    .keys()
                    .filter(|k| k.as_str() != "cards")
                    .map(String::as_str)
                    .collect();
                return Err(format!(
                    "unknown top-level keys alongside 'cards': {}",
                    unknown.join(", ")
                ));
            }
            let cards_arr = cards_val
                .as_array()
                .ok_or_else(|| "'cards' must be an array of card objects".to_string())?;

            if cards_arr.is_empty() {
                return Err("'cards' must not be empty".to_string());
            }
            if cards_arr.len() > MAX_BATCH {
                return Err(format!(
                    "batch size {} exceeds MAX_BATCH ({})",
                    cards_arr.len(),
                    MAX_BATCH
                ));
            }

            parsed_cards.reserve(cards_arr.len());
            for (idx, item) in cards_arr.iter().enumerate() {
                let obj = item
                    .as_object()
                    .ok_or_else(|| format!("cards[{idx}] must be an object"))?;
                let card = parse_card(obj).map_err(|e| format!("cards[{idx}]: {e}"))?;
                parsed_cards.push(card);
            }
        } else {
            let card = parse_card(args)?;
            parsed_cards.push(card);
        }

        self.insert_batch(parsed_cards, MAX_CARDS)
    }

    fn insert_batch(&mut self, cards: Vec<Card>, capacity: usize) -> Result<Value, String> {
        let mut skipped_by_id: usize = 0;
        let mut skipped_by_sha256: usize = 0;
        let mut seen_ids: HashSet<String> = HashSet::new();
        let mut seen_shas: HashSet<String> = HashSet::new();
        let mut net_new: usize = 0;
        let mut add_bytes: usize = 0;

        for card in &cards {
            if card.explicit_id
                && (self.by_id.contains_key(&card.id) || seen_ids.contains(&card.id))
            {
                skipped_by_id += 1;
                continue;
            }
            if self.by_sha.contains_key(&card.sha256) || seen_shas.contains(&card.sha256) {
                skipped_by_sha256 += 1;
                continue;
            }
            if self.by_id.contains_key(&card.id) || seen_ids.contains(&card.id) {
                skipped_by_id += 1;
                continue;
            }
            seen_ids.insert(card.id.clone());
            seen_shas.insert(card.sha256.clone());
            net_new += 1;
            add_bytes = add_bytes.saturating_add(card.byte_size());
        }

        if self.by_id.len().saturating_add(net_new) > capacity {
            return Ok(json!({
                "ok": false,
                "error": "library capacity reached",
            }));
        }
        if self.total_bytes.saturating_add(add_bytes) > MAX_TOTAL_BYTES {
            return Ok(json!({
                "ok": false,
                "error": "library total byte budget reached",
            }));
        }

        let mut indexed: usize = 0;
        for card in cards {
            if self.by_id.contains_key(&card.id) || self.by_sha.contains_key(&card.sha256) {
                continue;
            }
            self.total_bytes = self.total_bytes.saturating_add(card.byte_size());
            let id = card.id.clone();
            let sha = card.sha256.clone();
            self.by_id.insert(id.clone(), card);
            self.by_sha.insert(sha, id.clone());
            self.order.push(id);
            indexed += 1;
        }

        Ok(json!({
            "ok": true,
            "indexed": indexed,
            "skippedById": skipped_by_id,
            "skippedBySha256": skipped_by_sha256,
            "total": self.order.len(),
            "uniqueSha256": self.by_sha.len(),
        }))
    }

    pub fn search(&self, args: &Map<String, Value>) -> Result<Value, String> {
        for key in args.keys() {
            match key.as_str() {
                "query" | "limit" | "tags" => {}
                other => return Err(format!("unknown search argument: {other}")),
            }
        }

        let query = args
            .get("query")
            .and_then(Value::as_str)
            .ok_or_else(|| "'query' is required and must be a string".to_string())?;

        if query.chars().count() > MAX_QUERY_BYTES {
            return Err(format!(
                "query length {} exceeds MAX_QUERY_BYTES ({})",
                query.chars().count(),
                MAX_QUERY_BYTES
            ));
        }
        if query.trim().is_empty() {
            return Err("'query' must be a non-empty string".to_string());
        }

        let limit = match args.get("limit") {
            None | Some(Value::Null) => DEFAULT_HITS,
            Some(v) => {
                let raw = v
                    .as_u64()
                    .ok_or_else(|| format!("'limit' must be an integer in 1..={MAX_HITS}"))?;
                let n = usize::try_from(raw)
                    .map_err(|_| format!("'limit' must be an integer in 1..={MAX_HITS}"))?;
                if n == 0 || n > MAX_HITS {
                    return Err(format!("'limit' must be an integer in 1..={MAX_HITS}"));
                }
                n
            }
        };

        let required_tags = match args.get("tags") {
            None | Some(Value::Null) => Vec::new(),
            Some(Value::Array(arr)) => {
                if arr.len() > MAX_TAGS {
                    return Err(format!(
                        "tags filter length {} exceeds MAX_TAGS ({})",
                        arr.len(),
                        MAX_TAGS
                    ));
                }
                let mut seen = HashSet::new();
                let mut parsed = Vec::with_capacity(arr.len());
                for (i, item) in arr.iter().enumerate() {
                    let tag = item
                        .as_str()
                        .ok_or_else(|| format!("tags[{i}] must be a string"))?
                        .trim();
                    if tag.is_empty() {
                        return Err(format!("tags[{i}] must be a non-empty string"));
                    }
                    if tag.chars().count() > MAX_TAG_BYTES {
                        return Err(format!(
                            "tags[{i}] length {} exceeds MAX_TAG_BYTES ({})",
                            tag.chars().count(),
                            MAX_TAG_BYTES
                        ));
                    }
                    let normalized = tag.to_lowercase();
                    if seen.insert(normalized.clone()) {
                        parsed.push(normalized);
                    }
                }
                parsed
            }
            Some(_) => return Err("'tags' must be an array of strings".to_string()),
        };

        let terms = tokenize_query(query);
        if terms.is_empty() {
            return Ok(json!({
                "ok": true,
                "count": 0,
                "hits": [],
            }));
        }
        if terms.len() > MAX_QUERY_TERMS {
            return Err(format!(
                "query has {} terms, exceeding MAX_QUERY_TERMS ({MAX_QUERY_TERMS})",
                terms.len()
            ));
        }
        let need_words = terms.iter().any(|term| term.chars().count() <= 2);

        struct ScoredCard<'a> {
            score: usize,
            card: &'a Card,
        }

        let mut scored: Vec<ScoredCard<'_>> = Vec::new();

        for id in &self.order {
            let Some(card) = self.by_id.get(id) else {
                continue;
            };

            if !required_tags.is_empty()
                && !required_tags.iter().all(|req| {
                    card.tags
                        .iter()
                        .any(|tag| tag.trim().eq_ignore_ascii_case(req))
                })
            {
                continue;
            }

            let title_lower = card.title.to_lowercase();
            let text_lower = card.text.to_lowercase();
            let tags_lower: Vec<String> = card.tags.iter().map(|t| t.to_lowercase()).collect();
            let tag_words: HashSet<String> = tags_lower
                .iter()
                .flat_map(|tag| word_set(tag))
                .collect();
            let title_words = if need_words {
                word_set(&title_lower)
            } else {
                HashSet::new()
            };
            let text_words = if need_words {
                word_set(&text_lower)
            } else {
                HashSet::new()
            };

            let mut score: usize = 0;
            for term in &terms {
                let short = term.chars().count() <= 2;
                let in_title = if short {
                    title_words.contains(term.as_str())
                } else {
                    title_lower.contains(term.as_str())
                };
                let in_text = if short {
                    text_words.contains(term.as_str())
                } else {
                    text_lower.contains(term.as_str())
                };
                let in_tags = tag_words.contains(term.as_str());

                if in_title || in_text || in_tags {
                    score += 1;
                }
                if in_title {
                    score += 2;
                }
                if in_tags {
                    score += 1;
                }
            }

            if score > 0 {
                scored.push(ScoredCard { score, card });
            }
        }

        scored.sort_by(|a, b| match b.score.cmp(&a.score) {
            Ordering::Equal => a.card.id.cmp(&b.card.id),
            other => other,
        });
        scored.truncate(limit);

        let hits: Vec<Value> = scored
            .into_iter()
            .map(|entry| {
                json!({
                    "id": entry.card.id,
                    "sha256": entry.card.sha256,
                    "title": entry.card.title,
                    "score": entry.score,
                    "source": entry.card.source,
                    "license": entry.card.license,
                    "tags": entry.card.tags,
                })
            })
            .collect();

        Ok(json!({
            "ok": true,
            "count": hits.len(),
            "hits": hits,
        }))
    }

    pub fn stats(&self) -> Value {
        json!({
            "ok": true,
            "total": self.order.len(),
            "uniqueSha256": self.by_sha.len(),
            "maxCards": MAX_CARDS,
            "maxBatch": MAX_BATCH,
        })
    }
}

fn parse_card(obj: &Map<String, Value>) -> Result<Card, String> {
    for key in obj.keys() {
        match key.as_str() {
            "text" | "id" | "title" | "source" | "license" | "tags" => {}
            other => return Err(format!("invalid unknown key '{other}'")),
        }
    }

    let text = obj
        .get("text")
        .and_then(Value::as_str)
        .ok_or_else(|| "'text' is required and must be a string".to_string())?;

    if text.trim().is_empty() {
        return Err("'text' must be a non-empty string".to_string());
    }
    if text.chars().count() > MAX_CARD_TEXT_BYTES {
        return Err(format!(
            "'text' length {} exceeds MAX_CARD_TEXT_BYTES ({})",
            text.chars().count(),
            MAX_CARD_TEXT_BYTES
        ));
    }

    let sha256 = sha256_hex(text.as_bytes());

    let (id, explicit_id) = match obj.get("id") {
        None | Some(Value::Null) => (format!("card-{sha256}"), false),
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                return Err("'id' must be a non-empty string".to_string());
            }
            if trimmed.chars().count() > MAX_ID_BYTES {
                return Err(format!(
                    "'id' length {} exceeds MAX_ID_BYTES ({})",
                    trimmed.chars().count(),
                    MAX_ID_BYTES
                ));
            }
            (trimmed.to_string(), true)
        }
        Some(_) => return Err("'id' must be a string".to_string()),
    };

    let title = parse_optional_string(obj.get("title"), "title", MAX_TITLE_BYTES)?;
    let source = parse_optional_string(obj.get("source"), "source", MAX_SOURCE_BYTES)?;
    let license = parse_optional_string(obj.get("license"), "license", MAX_LICENSE_BYTES)?;

    let tags = match obj.get("tags") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(arr)) => {
            if arr.len() > MAX_TAGS {
                return Err(format!(
                    "'tags' count {} exceeds MAX_TAGS ({})",
                    arr.len(),
                    MAX_TAGS
                ));
            }
            let mut seen = HashSet::with_capacity(arr.len());
            let mut out = Vec::with_capacity(arr.len());
            for (idx, item) in arr.iter().enumerate() {
                let tag = item
                    .as_str()
                    .ok_or_else(|| format!("tags[{idx}] must be a string"))?
                    .trim();
                if tag.is_empty() {
                    return Err(format!("tags[{idx}] must be a non-empty string"));
                }
                if tag.chars().count() > MAX_TAG_BYTES {
                    return Err(format!(
                        "tags[{idx}] length {} exceeds MAX_TAG_BYTES ({})",
                        tag.chars().count(),
                        MAX_TAG_BYTES
                    ));
                }
                let normalized = tag.to_lowercase();
                if seen.insert(normalized) {
                    out.push(tag.to_string());
                }
            }
            out
        }
        Some(_) => return Err("'tags' must be an array of strings".to_string()),
    };

    Ok(Card {
        id,
        explicit_id,
        sha256,
        title,
        text: text.to_string(),
        source,
        license,
        tags,
    })
}

fn parse_optional_string(
    val: Option<&Value>,
    field: &str,
    max_bytes: usize,
) -> Result<String, String> {
    match val {
        None | Some(Value::Null) => Ok(String::new()),
        Some(Value::String(s)) => {
            if s.chars().count() > max_bytes {
                return Err(format!(
                    "'{field}' length {} exceeds limit ({max_bytes})",
                    s.chars().count()
                ));
            }
            Ok(s.clone())
        }
        Some(_) => Err(format!("'{field}' must be a string")),
    }
}

fn word_set(lower: &str) -> HashSet<String> {
    lower
        .split(|ch: char| !ch.is_alphanumeric())
        .filter(|part| !part.is_empty())
        .map(ToString::to_string)
        .collect()
}

fn tokenize_query(query: &str) -> Vec<String> {
    let lower = query.to_lowercase();
    let mut seen = HashSet::new();
    let mut terms = Vec::new();

    for raw in lower.split(|c: char| !c.is_alphanumeric()) {
        if raw.is_empty() {
            continue;
        }
        if seen.insert(raw.to_string()) {
            terms.push(raw.to_string());
        }
    }

    terms
}

#[cfg(test)]
mod tests {
    use super::*;

    fn obj(val: Value) -> Map<String, Value> {
        val.as_object().expect("expected JSON object").clone()
    }

    #[test]
    fn write_once_dedup_by_id_and_sha256_without_overwrite() {
        let mut store = LibraryStore::new();

        // First insert with explicit ID
        let res1 = store
            .index(&obj(json!({
                "id": "card-alpha",
                "title": "Original Title",
                "text": "Deterministic clean-room verification kernel.",
                "source": "spec.md",
                "license": "MIT",
                "tags": ["rust", "kernel"]
            })))
            .unwrap();
        assert_eq!(res1["ok"], true);
        assert_eq!(res1["indexed"], 1);
        assert_eq!(res1["skippedById"], 0);
        assert_eq!(res1["skippedBySha256"], 0);
        assert_eq!(res1["total"], 1);
        assert_eq!(res1["uniqueSha256"], 1);

        // Batch containing:
        // 1. Same ID with different text -> skippedById, original preserved
        // 2. Different ID with identical text -> skippedBySha256, duplicate not inserted
        // 3. New card without explicit ID -> derived id card-<sha256>
        let res2 = store
            .index(&obj(json!({
                "cards": [
                    {
                        "id": "card-alpha",
                        "title": "Overwritten Attempt",
                        "text": "Completely new body that must not overwrite."
                    },
                    {
                        "id": "card-beta",
                        "title": "Duplicate Content",
                        "text": "Deterministic clean-room verification kernel."
                    },
                    {
                        "text": "Second distinct card with derived identifier."
                    }
                ]
            })))
            .unwrap();

        assert_eq!(res2["ok"], true);
        assert_eq!(res2["indexed"], 1);
        assert_eq!(res2["skippedById"], 1);
        assert_eq!(res2["skippedBySha256"], 1);
        assert_eq!(res2["total"], 2);
        assert_eq!(res2["uniqueSha256"], 2);

        // Verify write-once invariant: original card-alpha was not overwritten
        let alpha = store.get("card-alpha").unwrap();
        assert_eq!(alpha.title, "Original Title");
        assert_eq!(alpha.text, "Deterministic clean-room verification kernel.");
        assert!(store.get("card-beta").is_none());

        // Verify derived ID format and empty default title
        let expected_sha = sha256_hex(b"Second distinct card with derived identifier.");
        let derived_id = format!("card-{expected_sha}");
        let derived = store.get(&derived_id).unwrap();
        assert_eq!(derived.title, "");
        assert_eq!(derived.sha256, expected_sha);
    }

    #[test]
    fn invalid_card_and_bounds_errors() {
        let mut store = LibraryStore::new();

        // Missing text
        assert!(store.index(&obj(json!({ "title": "No text" }))).is_err());

        // Empty/whitespace text
        assert!(store.index(&obj(json!({ "text": "   " }))).is_err());

        // Unknown key
        assert!(store
            .index(&obj(json!({ "text": "valid", "extra": 123 })))
            .is_err());

        // ID > 128 bytes
        let long_id = "x".repeat(MAX_ID_BYTES + 1);
        assert!(store
            .index(&obj(json!({ "id": long_id, "text": "valid" })))
            .is_err());

        // Text > MAX_CARD_TEXT_BYTES
        let huge_text = "a".repeat(MAX_CARD_TEXT_BYTES + 1);
        assert!(store.index(&obj(json!({ "text": huge_text }))).is_err());

        // Title > MAX_TITLE_BYTES
        let huge_title = "t".repeat(MAX_TITLE_BYTES + 1);
        assert!(store
            .index(&obj(json!({ "text": "valid", "title": huge_title })))
            .is_err());

        // Tags > MAX_TAGS
        let too_many_tags: Vec<String> = (0..=MAX_TAGS).map(|i| format!("tag-{i}")).collect();
        assert!(store
            .index(&obj(json!({ "text": "valid", "tags": too_many_tags })))
            .is_err());

        // Batch > MAX_BATCH
        let huge_batch: Vec<Value> = (0..=MAX_BATCH)
            .map(|i| json!({ "text": format!("card-{i}") }))
            .collect();
        assert!(store.index(&obj(json!({ "cards": huge_batch }))).is_err());

        // Ensure failed batches did not mutate store
        assert_eq!(store.len(), 0);
    }

    #[test]
    fn capacity_enforcement_on_insert() {
        let mut store = LibraryStore::new();
        let c1 = parse_card(&obj(json!({ "id": "c1", "text": "first" }))).unwrap();
        let c2 = parse_card(&obj(json!({ "id": "c2", "text": "second" }))).unwrap();

        let ok = store.insert_batch(vec![c1], 1).unwrap();
        assert_eq!(ok["indexed"], 1);

        let err = store.insert_batch(vec![c2], 1).unwrap();
        assert_eq!(err["ok"], false);
        assert!(err["error"].as_str().unwrap().contains("capacity"));
        assert_eq!(store.len(), 1);
    }

    #[test]
    fn batch_empty_idless_and_case_tags() {
        let mut store = LibraryStore::new();
        assert!(store.index(&obj(json!({ "cards": [] }))).is_err());

        let first = store.index(&obj(json!({ "text": "Alpha unique body." }))).unwrap();
        assert_eq!(first["indexed"], 1);
        let duplicate = store
            .index(&obj(json!({ "text": "Alpha unique body." })))
            .unwrap();
        assert_eq!(duplicate["skippedBySha256"], 1);
        assert_eq!(duplicate["skippedById"], 0);

        let case_card = store
            .index(&obj(json!({
                "id": "CaseCard",
                "text": "Different body.",
                "tags": ["Rust"]
            })))
            .unwrap();
        assert_eq!(case_card["indexed"], 1);
        let tagged = store
            .search(&obj(json!({ "query": "different", "tags": ["rust"] })))
            .unwrap();
        assert_eq!(tagged["count"], 1);
        let fetched = store.get_card(&obj(json!({ "id": "CaseCard" }))).unwrap();
        assert_eq!(fetched["ok"], true);
        assert_eq!(fetched["card"]["text"], "Different body.");

        let mut small = LibraryStore::new();
        let cards = vec![
            parse_card(&obj(json!({ "id": "n1", "text": "one" }))).unwrap(),
            parse_card(&obj(json!({ "id": "n2", "text": "two" }))).unwrap(),
            parse_card(&obj(json!({ "id": "n3", "text": "three" }))).unwrap(),
        ];
        let full = small.insert_batch(cards, 2).unwrap();
        assert_eq!(full["ok"], false);
        assert_eq!(small.len(), 0);
    }

    #[test]
    fn search_ranking_tag_filtering_and_stats() {
        let mut store = LibraryStore::new();
        store
            .index(&obj(json!({
                "cards": [
                    {
                        "id": "doc-1",
                        "title": "General Guide",
                        "text": "This handbook mentions telemetry pipelines in passing.",
                        "source": "guide.md",
                        "license": "MIT",
                        "tags": ["ops"]
                    },
                    {
                        "id": "doc-2",
                        "title": "Telemetry Architecture",
                        "text": "Overview of streaming metrics and traces.",
                        "source": "arch.md",
                        "license": "MIT",
                        "tags": ["telemetry", "rust"]
                    },
                    {
                        "id": "doc-3",
                        "title": "Pipeline Collector",
                        "text": "Collects structured events for downstream storage.",
                        "source": "collector.md",
                        "license": "Apache-2.0",
                        "tags": ["telemetry", "rust"]
                    }
                ]
            })))
            .unwrap();

        // Query "telemetry" matches:
        // - doc-2: in title (+1 + 2 = 3) and tags (+1) => score 4
        // - doc-3: in tags (+1 + 1 = 2) => score 2
        // - doc-1: in text (+1) => score 1
        let res = store
            .search(&obj(json!({
                "query": "telemetry",
                "limit": 10
            })))
            .unwrap();

        assert_eq!(res["ok"], true);
        assert_eq!(res["count"], 3);
        let hits = res["hits"].as_array().unwrap();
        assert_eq!(hits[0]["id"], "doc-2");
        assert_eq!(hits[0]["score"], 4);
        assert_eq!(hits[1]["id"], "doc-3");
        assert_eq!(hits[1]["score"], 2);
        assert_eq!(hits[2]["id"], "doc-1");
        assert_eq!(hits[2]["score"], 1);

        // Full text must not be returned in search hits
        assert!(hits[0].get("text").is_none());

        // Tag filter requires exact match of all requested tags
        let filtered = store
            .search(&obj(json!({
                "query": "telemetry",
                "tags": ["telemetry", "rust"],
                "limit": 1
            })))
            .unwrap();
        assert_eq!(filtered["count"], 1);
        assert_eq!(filtered["hits"][0]["id"], "doc-2");

        // Stats check
        let stats = store.stats();
        assert_eq!(stats["ok"], true);
        assert_eq!(stats["total"], 3);
        assert_eq!(stats["uniqueSha256"], 3);
    }
}