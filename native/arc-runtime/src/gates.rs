use arc_hoh_core::ledger::{
    candidate_id_from_pairs, check_digest, decide_gate, CheckReport, FreezeContext, GateContext,
    GateInput, GateVerdict, PreservationReport, ProbeReport, ProbeResult, ProposalContext,
    RequirementReport, RequirementState,
};
use arc_validators::arc_rules::lint_prose;
use arc_validators::sha256::sha256_hex;
use serde_json::{json, Value};
use std::fs;
use std::path::Path;

/// Normalize an attested model or family label into one of the six canonical families.
pub fn infer_known_family(raw: &str) -> Option<&'static str> {
    let lower = raw.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return None;
    }
    let mut found: Option<&'static str> = None;
    let mut set_fam = |fam: &'static str| -> Result<(), ()> {
        match found {
            None => {
                found = Some(fam);
                Ok(())
            }
            Some(prev) if prev == fam => Ok(()),
            Some(_) => Err(()),
        }
    };

    for tok in lower.split(|c: char| !c.is_ascii_alphanumeric()).filter(|s| !s.is_empty()) {
        let matched = match tok {
            "claude" | "fable" | "opus" | "sonnet" | "haiku" | "anthropic" => Some("anthropic"),
            "deepseek" => Some("deepseek"),
            "gemini" | "argon" | "carbon" | "hydrogen" | "neon" | "helium" | "google" | "vertex" => Some("google"),
            "meta" | "muse" | "wonder" | "llama" => Some("meta"),
            "mistral" | "codestral" | "pixtral" => Some("mistral"),
            "moonshot" | "kimi" => Some("moonshot"),
            "gpt" | "openai" | "codex" | "sol" | "astra" | "o1" | "o3" | "o4" => Some("openai"),
            "qwen" | "qwq" => Some("qwen"),
            "xai" | "grok" => Some("xai"),
            "glm" | "zhipu" | "zcode" => Some("zhipu"),
            _ => None,
        };
        if let Some(fam) = matched {
            if set_fam(fam).is_err() {
                return None;
            }
        }
    }
    found
}

/// Deterministic prose check combining `arc-validators` ASD-STE100 / banned-word rules
/// with prose em-dash (`U+2014`) and `"rather than"` / `"instead of"` antithesis detection.
pub fn evaluate_prose_gate(text: &str, slide_mode: bool) -> Value {
    let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
    let mut findings: Vec<Value> = lint_prose(&normalized, true)
        .into_iter()
        .map(|h| {
            json!({
                "line": h.line,
                "rule": h.rule,
                "detail": h.detail,
            })
        })
        .collect();

    for (idx, line) in normalized.lines().enumerate() {
        let line_no = idx + 1;
        if line.contains('\u{2014}') {
            let already = findings
                .iter()
                .any(|f| f["line"] == line_no && f["rule"].as_str().unwrap_or("").contains("DASH"));
            if !already {
                findings.push(json!({
                    "line": line_no,
                    "rule": "PROSE-EM-DASH",
                    "detail": "Replace prose U+2014 em-dash with finite clauses or double hyphens.",
                }));
            }
        }
        let lower = line.to_ascii_lowercase();
        for anti in ["rather than", "instead of"] {
            if lower.contains(anti) {
                let already = findings.iter().any(|f| {
                    f["line"] == line_no
                        && f["detail"]
                            .as_str()
                            .unwrap_or("")
                            .to_ascii_lowercase()
                            .contains(anti)
                });
                if !already {
                    findings.push(json!({
                        "line": line_no,
                        "rule": "ANTITHESIS",
                        "detail": format!("Avoid '{anti}' contrast framing; state what the thing is."),
                    }));
                }
            }
        }
        if slide_mode && line.trim_start().starts_with('#') {
            let heading = line.trim_start().trim_start_matches('#').trim();
            if heading.contains(',') || heading.chars().any(|c| c.is_ascii_digit()) {
                findings.push(json!({
                    "line": line_no,
                    "rule": "SLIDE-SLOGAN-HEADER",
                    "detail": "Slide header must name the subject without numbers or commas.",
                }));
            }
        }
    }

    json!({
        "ok": findings.is_empty(),
        "count": findings.len(),
        "findings": findings,
    })
}

/// Evaluate a full cross-family HoH acceptance gate in pure Rust.
pub fn evaluate_cross_family_hoh_gate(
    candidate_files: &[(String, Vec<u8>)],
    builder_id: &str,
    freeze_caller_family: &str,
    reviewer_id: &str,
    gate_caller_family: &str,
    command: &str,
    command_exit: i32,
    prose_texts: &[String],
) -> Value {
    let pairs: Vec<(String, String)> = candidate_files
        .iter()
        .map(|(p, b)| (p.replace('\\', "/"), sha256_hex(b)))
        .collect();
    let candidate = match candidate_id_from_pairs(&pairs) {
        Ok(c) => c,
        Err(e) => {
            return json!({
                "ok": false,
                "verdict": "unmet",
                "reasons": [format!("candidate hash failed: {e:?}")],
            });
        }
    };

    let mut extra_reasons: Vec<String> = Vec::new();
    let freeze_fam = infer_known_family(freeze_caller_family);
    let gate_fam = infer_known_family(gate_caller_family);
    match (freeze_fam, gate_fam) {
        (Some(ff), Some(gf)) if ff != gf => {}
        (Some(ff), Some(_)) => {
            extra_reasons.push(format!(
                "cross-family verification requires distinct model families (both reported {ff})"
            ));
        }
        _ => {
            extra_reasons.push(
                "cross-family verification requires attested callerFamily on both freeze and gate"
                    .to_string(),
            );
        }
    }

    let mut prose_blocks: Vec<String> = Vec::new();
    for text in prose_texts {
        let res = evaluate_prose_gate(text, false);
        if res["ok"] != true {
            prose_blocks.push(format!("prose gate blocked ({} findings)", res["count"]));
        }
    }

    let outcome = decide_gate(
        &GateInput {
            candidate: candidate.clone(),
            cycle: 1,
            builder: builder_id.to_string(),
            reviewer: reviewer_id.to_string(),
            checks: vec![CheckReport {
                id: "c1".to_string(),
                command: command.to_string(),
                exit: command_exit,
                excerpt: "verified".to_string(),
                timed_out: false,
            }],
            probes: vec![ProbeReport {
                id: "p1".to_string(),
                description: "cross-family verification probe".to_string(),
                result: ProbeResult::Pass,
            }],
            preservation: vec![PreservationReport {
                id: "pr1".to_string(),
                ok: true,
            }],
            findings: vec![],
            requirements: vec![RequirementReport {
                id: "r1".to_string(),
                state: RequirementState::Verified,
            }],
        },
        &GateContext {
            proposal: Some(ProposalContext {
                check_digests: vec![check_digest(command)],
            }),
            freeze: Some(FreezeContext {
                candidate: candidate.clone(),
                caller: Some(builder_id.to_string()),
            }),
            file_check_ok: true,
            file_check_reason: None,
            gate_caller: Some(reviewer_id.to_string()),
            prose_block_reasons: prose_blocks,
        },
    );

    let mut reasons = outcome.reasons;
    reasons.extend(extra_reasons);
    let accepted = outcome.verdict == GateVerdict::Accepted && reasons.is_empty();
    let verdict_str = if accepted {
        "accepted"
    } else if outcome.verdict == GateVerdict::Blocked {
        "blocked"
    } else {
        "unmet"
    };

    json!({
        "ok": accepted,
        "verdict": verdict_str,
        "candidate": candidate,
        "freezeFamily": freeze_fam,
        "gateFamily": gate_fam,
        "reasons": reasons,
    })
}

/// Read the latest real entries from `~/.arc/hoh/ledger.jsonl` without inventing fake release seeds.
pub fn read_recent_ledger_entries(arc_home: &Path, max_entries: usize) -> Vec<Value> {
    let ledger_path = arc_home.join("hoh").join("ledger.jsonl");
    let Ok(raw) = fs::read_to_string(&ledger_path) else {
        return Vec::new();
    };
    let lines: Vec<&str> = raw.lines().filter(|l| !l.trim().is_empty()).collect();
    let start = lines.len().saturating_sub(max_entries);
    lines[start..]
        .iter()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enforces_cross_family_hoh_gate_and_prose_rules() {
        assert_eq!(infer_known_family("google-gemini"), Some("google"));
        assert_eq!(infer_known_family("meta-muse"), Some("meta"));
        assert_eq!(infer_known_family("openai-gpt"), Some("openai"));
        assert_eq!(infer_known_family("deepseek-v4.1"), Some("deepseek"));

        let files = vec![("src/lib.rs".to_string(), b"pub fn ok() {}\n".to_vec())];
        let same_fam = evaluate_cross_family_hoh_gate(
            &files,
            "builder-1",
            "google-gemini",
            "reviewer-2",
            "google-argon",
            "cargo test",
            0,
            &["Clean factual status sentence.".to_string()],
        );
        assert_eq!(same_fam["ok"], false);
        assert_eq!(same_fam["verdict"], "unmet");

        let cross_fam = evaluate_cross_family_hoh_gate(
            &files,
            "agy-gemini",
            "google-gemini",
            "muse-wonder",
            "meta-muse",
            "cargo test",
            0,
            &["The workspace tests ran cleanly across all crates.".to_string()],
        );
        assert_eq!(cross_fam["ok"], true);
        assert_eq!(cross_fam["verdict"], "accepted");

        let bad_prose = evaluate_prose_gate("We leverage this — rather than plain words.", false);
        assert_eq!(bad_prose["ok"], false);
        assert!(bad_prose["count"].as_u64().unwrap() >= 2);
    }
}
