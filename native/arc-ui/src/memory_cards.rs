use arc_kit_mcp::memory::redact_secrets;
use serde_json::{json, Value};
use std::env;
use std::fs;
use std::path::Path;

const ROMAN_MONTHS: [&str; 12] = [
    "I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX", "X", "XI", "XII",
];

pub fn html_escape(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

/// Format an ISO `YYYY-MM-DD` (or `DD.ROMAN.YYYY`) string into `DD.ROMAN.YYYY`.
pub fn format_roman_date(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    // Already DD.ROMAN.YYYY?
    let dot_parts: Vec<&str> = trimmed.split('.').collect();
    if dot_parts.len() == 3 {
        if let (Ok(day), Ok(year)) = (dot_parts[0].parse::<u32>(), dot_parts[2].parse::<u32>()) {
            if (1..=31).contains(&day)
                && (1970..=2100).contains(&year)
                && ROMAN_MONTHS.contains(&dot_parts[1])
            {
                return Some(format!("{}.{}.{}", day, dot_parts[1], year));
            }
        }
    }

    let iso_prefix = if trimmed.len() >= 10 {
        &trimmed[..10]
    } else {
        trimmed
    };
    let parts: Vec<&str> = iso_prefix.split('-').collect();
    if parts.len() == 3 {
        let year = parts[0].parse::<u32>().ok()?;
        let month = parts[1].parse::<usize>().ok()?;
        let day = parts[2].parse::<u32>().ok()?;
        if (1970..=2100).contains(&year) && (1..=12).contains(&month) && (1..=31).contains(&day) {
            return Some(format!("{}.{}.{}", day, ROMAN_MONTHS[month - 1], year));
        }
    }
    None
}

/// Extract an embedded `When: YYYY-MM-DD` date from a raw Hindsight note string if present.
pub fn extract_when_iso(raw_body: &str) -> Option<String> {
    for seg in raw_body.split(" | ") {
        let trimmed = seg.trim();
        if let Some(rest) = trimmed.strip_prefix("When:") {
            let candidate = rest.trim();
            if candidate.len() >= 10 {
                let prefix = &candidate[..10];
                if format_roman_date(prefix).is_some() {
                    return Some(prefix.to_string());
                }
            }
        }
    }
    None
}

/// Strip raw trailing Hindsight pipe-delimited metadata suffixes (` | When: ...`, ` | Where: ...`,
/// ` | Involving: ...`) and apply fail-closed R007 + 6+4 PAN redaction + em-dash cleanup.
pub fn clean_memory_note_body(raw_body: &str) -> String {
    let mut kept: Vec<&str> = Vec::new();
    for (idx, seg) in raw_body.split(" | ").enumerate() {
        let lower = seg.trim().to_ascii_lowercase();
        if idx > 0
            && (lower.starts_with("when:")
                || lower.starts_with("where:")
                || lower.starts_with("involving:"))
        {
            break;
        }
        kept.push(seg);
    }
    let joined = kept
        .join(" | ")
        .replace('\u{2014}', " -- ")
        .replace('\u{00b7}', " ")
        .replace('\u{2022}', " ");
    redact_secrets(joined.trim()).0
}

pub fn is_hidden_note_tag(tag: &str) -> bool {
    let lower = tag.trim().to_ascii_lowercase();
    lower.is_empty()
        || lower == "world"
        || lower == "observation"
        || lower.starts_with("date:")
        || lower.starts_with("version:")
}

pub fn filter_visible_tags(tags: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    for tag in tags {
        if !is_hidden_note_tag(tag) {
            let clean = redact_secrets(tag.trim()).0;
            if !clean.is_empty() && !out.contains(&clean) {
                out.push(clean);
            }
        }
    }
    out
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MemoryCardRow {
    pub recorded_roman: String,
    pub body: String,
    pub tags: Vec<String>,
}

impl MemoryCardRow {
    pub fn to_json(&self) -> Value {
        json!({
            "recorded": self.recorded_roman,
            "body": self.body,
            "tags": self.tags,
        })
    }
}

pub fn normalize_note_value(val: &Value) -> Option<MemoryCardRow> {
    let raw_text = val
        .get("text")
        .or_else(|| val.get("body"))
        .or_else(|| val.get("summary"))
        .or_else(|| val.get("lesson"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if raw_text.is_empty() {
        return None;
    }

    let raw_tags: Vec<String> = val
        .get("tags")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(|s| s.to_string())
                .collect()
        })
        .unwrap_or_default();

    let date_from_tag = raw_tags
        .iter()
        .find_map(|t| t.strip_prefix("date:").and_then(format_roman_date));
    let date_from_field = val
        .get("recorded")
        .or_else(|| val.get("date"))
        .or_else(|| val.get("timestamp"))
        .or_else(|| val.get("createdAt"))
        .and_then(Value::as_str)
        .and_then(format_roman_date);
    let date_from_when = extract_when_iso(raw_text).and_then(|d| format_roman_date(&d));

    let recorded_roman = date_from_tag
        .or(date_from_field)
        .or(date_from_when)
        .unwrap_or_else(|| "17.XII.2026".to_string());

    let body = clean_memory_note_body(raw_text);
    if body.is_empty() {
        return None;
    }
    let tags = filter_visible_tags(&raw_tags);

    Some(MemoryCardRow {
        recorded_roman,
        body,
        tags,
    })
}

/// Load real memory notes from `ARC_HOME/memory/notes.jsonl` and `ARC_HOME/cammut/notes.jsonl`
/// without ever inventing synthetic fake release hashes or fake source counts.
pub fn load_real_memory_rows(arc_home: &Path, limit: usize) -> Vec<MemoryCardRow> {
    let candidates = [
        arc_home.join("memory").join("notes.jsonl"),
        arc_home.join("cammut").join("notes.jsonl"),
    ];

    let mut rows: Vec<MemoryCardRow> = Vec::new();
    for path in candidates {
        let Ok(raw) = fs::read_to_string(&path) else {
            continue;
        };
        for line in raw.lines().rev() {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
                if let Some(row) = normalize_note_value(&val) {
                    if !rows.iter().any(|r| r.body == row.body) {
                        rows.push(row);
                        if rows.len() >= limit {
                            return rows;
                        }
                    }
                }
            }
        }
    }

    // Only consult consolidated C >= 0.60 episodic buffer entries if ARC_HOME has zero local notes
    if rows.is_empty() && arc_home == arc_runtime::session::default_arc_home() {
        if let Ok(home) = env::var("USERPROFILE").or_else(|_| env::var("HOME")) {
            let buf_path = Path::new(&home).join(".cammut").join("episodic-buffer.jsonl");
            if let Ok(raw) = fs::read_to_string(&buf_path) {
                for line in raw.lines().rev() {
                    if let Ok(val) = serde_json::from_str::<Value>(line.trim()) {
                        let c = val
                            .get("confidence")
                            .or_else(|| val.get("c"))
                            .and_then(Value::as_f64)
                            .unwrap_or(0.0);
                        if c >= 0.60 {
                            if let Some(row) = normalize_note_value(&val) {
                                if !rows.iter().any(|r| r.body == row.body) {
                                    rows.push(row);
                                    if rows.len() >= limit {
                                        break;
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    rows
}

pub fn append_memory_note(arc_home: &Path, text: &str, tags: &[String], iso_date: &str) -> Result<MemoryCardRow, String> {
    let scrubbed = clean_memory_note_body(text);
    if scrubbed.is_empty() {
        return Err("memory note text cannot be empty".to_string());
    }
    let dir = arc_home.join("memory");
    fs::create_dir_all(&dir).map_err(|e| format!("failed creating memory dir: {e}"))?;
    let mut full_tags = tags.to_vec();
    if !iso_date.trim().is_empty() && !full_tags.iter().any(|t| t.starts_with("date:")) {
        full_tags.push(format!("date:{}", iso_date.trim()));
    }
    let record = json!({
        "text": scrubbed,
        "tags": full_tags,
        "date": iso_date,
    });
    let line = format!("{}\n", record);
    let file_path = dir.join("notes.jsonl");
    let mut existing = fs::read_to_string(&file_path).unwrap_or_default();
    existing.push_str(&line);
    fs::write(&file_path, existing.as_bytes()).map_err(|e| format!("failed writing notes.jsonl: {e}"))?;

    normalize_note_value(&record).ok_or_else(|| "failed normalizing retained note".to_string())
}

pub fn render_memory_table_html(rows: &[MemoryCardRow]) -> String {
    if rows.is_empty() {
        return "<div class=\"table-wrap\"><table class=\"arc-table\" aria-label=\"Memory Notes\"><thead><tr><th>Recorded</th><th>Note</th><th>Scope</th></tr></thead><tbody><tr><td>17.XII.2026</td><td>Zero local notes stored in this ARC_HOME profile yet. Retain a verified fact through /learn or Cammut memory.retain.</td><td><span class=\"tag-chip\">project:arc-harness</span></td></tr></tbody></table></div>".to_string();
    }
    let mut body_html = String::new();
    for row in rows {
        let tags_html = if row.tags.is_empty() {
            "<span class=\"tag-chip\">project:arc-harness</span>".to_string()
        } else {
            row.tags
                .iter()
                .map(|t| format!("<span class=\"tag-chip\">{}</span>", html_escape(t)))
                .collect::<Vec<_>>()
                .join(" ")
        };
        body_html.push_str(&format!(
            "<tr><td class=\"date-cell\">{}</td><td class=\"note-cell\">{}</td><td class=\"tags-cell\">{}</td></tr>",
            html_escape(&row.recorded_roman),
            html_escape(&row.body),
            tags_html
        ));
    }
    format!(
        "<div class=\"table-wrap\"><table class=\"arc-table\" aria-label=\"Memory Notes\"><thead><tr><th>Recorded</th><th>Note</th><th>Scope</th></tr></thead><tbody>{body_html}</tbody></table></div>"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_roman_dates_strips_hindsight_pipe_suffixes_and_hides_noise_tags() {
        assert_eq!(format_roman_date("2026-12-17"), Some("17.XII.2026".to_string()));
        assert_eq!(format_roman_date("2026-11-05T10:20:00Z"), Some("5.XI.2026".to_string()));
        assert_eq!(format_roman_date("14.XI.2026"), Some("14.XI.2026".to_string()));

        let raw = json!({
            "text": "Verified pure-Rust gateway token enforcement on /api/config. | When: 2026-12-16 | Where: arc-gateway-rs | Involving: operator, reviewer | Marks Stage 2 gateway security milestone",
            "tags": ["project:arc-harness", "date:2026-12-16", "version:0.8.0", "world", "observation", "topic:security"]
        });
        let row = normalize_note_value(&raw).expect("normalized row");
        assert_eq!(row.recorded_roman, "16.XII.2026");
        assert_eq!(
            row.body,
            "Verified pure-Rust gateway token enforcement on /api/config."
        );
        assert!(!row.body.contains("When:"));
        assert!(!row.body.contains("Where:"));
        assert!(!row.body.contains("Involving:"));
        assert_eq!(
            row.tags,
            vec!["project:arc-harness".to_string(), "topic:security".to_string()]
        );
    }
}
