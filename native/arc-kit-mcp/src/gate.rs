use serde_json::{json, Map, Value};
use std::collections::HashSet;

const MAX_GATE_CHECKS: usize = 512;
const MAX_GATE_TEXTS: usize = 64;
const MAX_GATE_TEXT_BYTES: usize = 1_048_576;

pub fn gate_check(args: &Map<String, Value>) -> Value {
    let mut failed_checks: Vec<String> = Vec::new();

    // 1. candidateHash
    let raw_hash = args
        .get("candidateHash")
        .and_then(Value::as_str)
        .unwrap_or("");
    let trimmed_hash = raw_hash.trim();
    let stripped_hash = if trimmed_hash
        .as_bytes()
        .get(..7)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(b"sha256:"))
    {
        &trimmed_hash[7..]
    } else {
        trimmed_hash
    };
    let candidate_hash = stripped_hash.trim().to_ascii_lowercase();
    if candidate_hash.len() != 64
        || !candidate_hash.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        failed_checks.push("candidateHash".to_string());
    }

    // 2. checks
    match args.get("checks").and_then(Value::as_array) {
        Some(checks) if !checks.is_empty() => {
            if checks.len() > MAX_GATE_CHECKS {
                failed_checks.push("checks".to_string());
            }
            for (idx, entry) in checks.iter().enumerate() {
                let _ = evaluate_check_entry(entry, idx, &mut failed_checks);
            }
        }
        _ => {
            failed_checks.push("checks".to_string());
        }
    }

    // 3. proseErrors: fail closed on malformed values.
    if let Some(prose_errors) = args.get("proseErrors") {
        let has_prose_errors = match prose_errors {
            Value::Null => false,
            Value::Number(number) => number.as_i64() != Some(0),
            Value::Array(items) => !items.is_empty(),
            _ => true,
        };
        if has_prose_errors {
            failed_checks.push("proseErrors".to_string());
        }
    }

    // 4. texts
    let mut findings: Vec<Value> = Vec::new();
    let mut has_non_empty_texts = false;
    if let Some(texts_val) = args.get("texts") {
        if !texts_val.is_null() {
            match texts_val.as_array() {
                None => {
                    failed_checks.push("texts".to_string());
                }
                Some(entries) if !entries.is_empty() => {
                    has_non_empty_texts = true;
                    if entries.len() > MAX_GATE_TEXTS {
                        failed_checks.push("texts".to_string());
                    }
                    let mut total_bytes = 0usize;
                    for (idx, entry) in entries.iter().enumerate() {
                        let fallback_id = format!("text-{}", idx + 1);
                        let id = entry
                            .as_object()
                            .and_then(|o| o.get("id"))
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(ToString::to_string)
                            .unwrap_or(fallback_id);

                        let text_opt = entry
                            .as_object()
                            .and_then(|o| o.get("text"))
                            .and_then(Value::as_str)
                            .filter(|s| !s.trim().is_empty());

                        let Some(text) = text_opt else {
                            failed_checks.push(format!("prose:{id}"));
                            continue;
                        };
                        total_bytes = total_bytes.saturating_add(text.len());
                        if total_bytes > MAX_GATE_TEXT_BYTES {
                            failed_checks.push("texts".to_string());
                            break;
                        }

                        let entry_findings = arc_validators::arc_rules::lint_prose(text, true);
                        if !entry_findings.is_empty() {
                            failed_checks.push(format!("prose:{id}"));
                            for finding in entry_findings {
                                findings.push(json!({
                                    "id": id,
                                    "line": finding.line,
                                    "rule": finding.rule,
                                    "detail": finding.detail,
                                }));
                            }
                        }
                    }
                }
                Some(_) => {}
            }
        }
    }

    let mut seen = HashSet::new();
    failed_checks.retain(|label| seen.insert(label.clone()));

    let ok = failed_checks.is_empty();
    let verdict = if ok { "accepted" } else { "unmet" };

    let mut result = json!({
        "ok": ok,
        "verdict": verdict,
        "candidateHash": candidate_hash,
        "failedChecks": failed_checks,
    });

    if has_non_empty_texts {
        if let Some(obj) = result.as_object_mut() {
            obj.insert(
                "prose".to_string(),
                json!({
                    "points": findings.len(),
                    "findings": findings,
                }),
            );
        }
    }

    result
}

fn evaluate_check_entry(entry: &Value, idx: usize, failed_checks: &mut Vec<String>) -> bool {
    let default_label = format!("check-{}", idx + 1);
    match entry {
        Value::Bool(passed) => {
            if !*passed {
                failed_checks.push(default_label);
                return false;
            }
            true
        }
        Value::Object(obj) => {
            let label = obj
                .get("id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .or_else(|| {
                    obj.get("name")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                })
                .map(ToString::to_string)
                .unwrap_or(default_label);

            let mut passed = false;
            let mut explicit_fail = false;

            if let Some(value) = obj.get("ok").filter(|v| !v.is_null()) {
                if value.as_bool() == Some(true) {
                    passed = true;
                } else {
                    explicit_fail = true;
                }
            }
            if let Some(value) = obj.get("passed").filter(|v| !v.is_null()) {
                if value.as_bool() == Some(true) {
                    passed = true;
                } else {
                    explicit_fail = true;
                }
            }
            if let Some(value) = obj.get("exit").filter(|v| !v.is_null()) {
                if value.as_i64() == Some(0) {
                    passed = true;
                } else {
                    explicit_fail = true;
                }
            }
            if let Some(value) = obj.get("exitCode").filter(|v| !v.is_null()) {
                if value.as_i64() == Some(0) {
                    passed = true;
                } else {
                    explicit_fail = true;
                }
            }
            if let Some(value) = obj.get("status").filter(|v| !v.is_null()) {
                let ok_status = value
                    .as_str()
                    .is_some_and(|status| status.trim().eq_ignore_ascii_case("pass"));
                if ok_status {
                    passed = true;
                } else {
                    explicit_fail = true;
                }
            }
            if let Some(value) = obj.get("timed_out").filter(|v| !v.is_null()) {
                if value.as_bool() == Some(true) {
                    explicit_fail = true;
                }
            }

            if !passed || explicit_fail {
                failed_checks.push(label);
                return false;
            }
            true
        }
        _ => {
            failed_checks.push(default_label);
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn obj(val: Value) -> Map<String, Value> {
        val.as_object().cloned().unwrap()
    }

    #[test]
    fn clean_candidate_passes_and_strips_sha256_prefix() {
        let hex64 = "abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890";
        let res = gate_check(&obj(json!({
            "candidateHash": format!("  SHA256: {hex64}  "),
            "checks": [
                true,
                { "id": "unit-tests", "exit": 0 },
                { "name": "clippy", "status": "pass" }
            ],
            "texts": [
                { "id": "summary", "text": "The compiler validates memory safety at build time." }
            ]
        })));

        assert_eq!(res["ok"], json!(true));
        assert_eq!(res["verdict"], json!("accepted"));
        assert_eq!(res["candidateHash"], json!(hex64));
        assert_eq!(res["failedChecks"], json!([]));
        assert_eq!(res["prose"]["points"], json!(0));
        assert_eq!(res["prose"]["findings"], json!([]));
    }

    #[test]
    fn failed_check_and_prose_errors_mark_unmet() {
        let hex64 = "d".repeat(64);
        let res = gate_check(&obj(json!({
            "candidateHash": hex64,
            "checks": [
                { "id": "build", "ok": true },
                { "name": "lint", "ok": true, "exit": 1 },
                false
            ],
            "proseErrors": 2
        })));

        assert_eq!(res["ok"], json!(false));
        assert_eq!(res["verdict"], json!("unmet"));
        assert_eq!(
            res["failedChecks"],
            json!(["lint", "check-3", "proseErrors"])
        );
        assert!(res.get("prose").is_none());
    }

    #[test]
    fn dirty_text_records_prose_findings() {
        let res = gate_check(&obj(json!({
            "candidateHash": "e".repeat(64),
            "checks": [true],
            "texts": [
                { "id": "readme", "text": "We leverage this system." }
            ]
        })));

        assert_eq!(res["ok"], json!(false));
        assert_eq!(res["verdict"], json!("unmet"));
        assert_eq!(res["failedChecks"], json!(["prose:readme"]));
        assert!(res["prose"]["points"].as_u64().unwrap_or(0) >= 1);
        assert!(!res["prose"]["findings"].as_array().unwrap().is_empty());
    }

    #[test]
    fn malformed_prose_errors_and_conflicting_check_fields_fail_closed() {
        let res = gate_check(&obj(json!({
            "candidateHash": "f".repeat(64),
            "checks": [
                { "id": "status-error", "ok": true, "status": "error" },
                { "id": "string-exit", "ok": true, "exit": "1" },
                { "id": "exit-code", "ok": true, "exitCode": 1 }
            ],
            "proseErrors": { "ok": false, "count": 3 }
        })));

        assert_eq!(res["ok"], json!(false));
        assert_eq!(res["verdict"], json!("unmet"));
        assert_eq!(
            res["failedChecks"],
            json!(["status-error", "string-exit", "exit-code", "proseErrors"])
        );
    }

    #[test]
    fn missing_candidate_hash_and_checks() {
        let res = gate_check(&obj(json!({
            "candidateHash": "  sha256:   ",
            "checks": []
        })));

        assert_eq!(res["ok"], json!(false));
        assert_eq!(res["verdict"], json!("unmet"));
        assert_eq!(res["candidateHash"], json!(""));
        assert_eq!(res["failedChecks"], json!(["candidateHash", "checks"]));
    }
}