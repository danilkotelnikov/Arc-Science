#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Taint {
    Clean = 0,
    ToolOutput = 1,
    UntrustedSubagent = 2,
    UntrustedWeb = 3,
    SecretRisk = 4,
}

/// Monotone lattice join over `Taint`.
pub fn join_taint(a: Taint, b: Taint) -> Taint {
    if a >= b { a } else { b }
}

/// Bayes Value-of-Information check: returns true iff running a check with
/// sensitivity `s`, false-positive rate `e`, and cost `cost` reduces expected
/// loss strictly more than `cost` (matching `lean/ArcCheckers.lean`).
pub fn voi_worth_cost(p: f64, cfp: f64, cfn: f64, s: f64, e: f64, cost: f64) -> bool {
    let p = p.clamp(0.0, 1.0);
    let s = s.clamp(0.0, 1.0);
    let e = e.clamp(0.0, 1.0);
    let cfp = cfp.max(0.0);
    let cfn = cfn.max(0.0);
    let cost = cost.max(0.0);

    let risk_before = (p * cfn).min((1.0 - p) * cfp);
    let risk_pass = (p * s * cfn).min((1.0 - p) * e * cfp);
    let risk_fail = (p * (1.0 - s) * cfn).min((1.0 - p) * (1.0 - e) * cfp);
    let risk_after = risk_pass + risk_fail;
    risk_after + cost < risk_before
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ModelFamily {
    Google,
    Anthropic,
    OpenAi,
    Meta,
    DeepSeek,
    Zhipu,
    Mistral,
    Qwen,
    Xai,
    Moonshot,
    Other,
}

/// Normalize an attested model or family label into a canonical `ModelFamily`.
/// Ambiguous multi-family labels fail closed to `ModelFamily::Other`.
pub fn infer_known_family(raw: &str) -> ModelFamily {
    let lower = raw.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return ModelFamily::Other;
    }
    let mut found: Option<ModelFamily> = None;
    for tok in lower
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|s| !s.is_empty())
    {
        let matched = match tok {
            "claude" | "fable" | "opus" | "sonnet" | "haiku" | "anthropic" => {
                Some(ModelFamily::Anthropic)
            }
            "deepseek" => Some(ModelFamily::DeepSeek),
            "gemini" | "argon" | "carbon" | "hydrogen" | "neon" | "helium" | "google"
            | "vertex" => Some(ModelFamily::Google),
            "meta" | "muse" | "wonder" | "llama" => Some(ModelFamily::Meta),
            "mistral" | "codestral" | "pixtral" => Some(ModelFamily::Mistral),
            "moonshot" | "kimi" => Some(ModelFamily::Moonshot),
            "gpt" | "openai" | "codex" | "sol" | "astra" | "o1" | "o3" | "o4" => {
                Some(ModelFamily::OpenAi)
            }
            "qwen" | "qwq" => Some(ModelFamily::Qwen),
            "xai" | "grok" => Some(ModelFamily::Xai),
            "glm" | "zhipu" | "zcode" => Some(ModelFamily::Zhipu),
            _ => None,
        };
        if let Some(fam) = matched {
            match found {
                None => found = Some(fam),
                Some(prev) if prev == fam => {}
                Some(_) => return ModelFamily::Other,
            }
        }
    }
    found.unwrap_or(ModelFamily::Other)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelRoute {
    pub id: String,
    pub family: ModelFamily,
    pub tier: u8,
    pub supports_formal: bool,
    pub cost_weight: u32,
}

/// Choose the lowest-cost cross-family `(builder, checker)` pair meeting tier and formal bounds.
pub fn pair_builder_and_checker(
    routes: &[ModelRoute],
    min_builder_tier: u8,
    min_checker_tier: u8,
    needs_formal: bool,
) -> Option<(ModelRoute, ModelRoute)> {
    let mut best: Option<(u32, &ModelRoute, &ModelRoute)> = None;
    for b in routes {
        if b.family == ModelFamily::Other
            || b.tier < min_builder_tier
            || (needs_formal && !b.supports_formal)
        {
            continue;
        }
        for c in routes {
            if c.family == ModelFamily::Other || c.family == b.family {
                continue;
            }
            if c.tier < min_checker_tier || (needs_formal && !c.supports_formal) {
                continue;
            }
            let total = b.cost_weight.saturating_add(c.cost_weight);
            match best {
                None => best = Some((total, b, c)),
                Some((best_cost, _, _)) if total < best_cost => best = Some((total, b, c)),
                _ => {}
            }
        }
    }
    best.map(|(_, b, c)| (b.clone(), c.clone()))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecisionPacketInput {
    pub taint: Taint,
    pub checks_passed: bool,
    pub cross_family_verified: bool,
    pub requires_human_yes: bool,
    pub operator_approved: bool,
    pub citations: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecisionPacketResult {
    pub allow_exit: bool,
    pub reasons: Vec<&'static str>,
}

/// Evaluate taint-guarded exit policy for a decision packet.
pub fn evaluate_decision_packet(input: &DecisionPacketInput) -> DecisionPacketResult {
    let mut reasons = Vec::new();
    if input.taint == Taint::SecretRisk {
        reasons.push("secret_risk_taint_blocks_exit");
    }
    if !input.checks_passed {
        reasons.push("checks_not_passed");
    }
    if !input.cross_family_verified {
        reasons.push("cross_family_verification_required");
    }
    if input.requires_human_yes && !input.operator_approved {
        reasons.push("operator_approval_required");
    }
    if input.citations.is_empty() {
        reasons.push("citations_required");
    }
    DecisionPacketResult {
        allow_exit: reasons.is_empty(),
        reasons,
    }
}

/// Leakage-aware finite-sample conformal quantile (arXiv:2612.27189).
/// `records` contains `(probability, actual_0_or_1, is_leaked)`.
/// Returns `Some((q_hat, dropped_leaked_count))` when at least 4 clean held-out records exist.
pub fn conformal_quantile(records: &[(f64, u8, bool)], alpha: f64) -> Option<(f64, usize)> {
    let alpha = if alpha > 0.0 && alpha < 1.0 { alpha } else { 0.1 };
    let mut dropped = 0usize;
    let mut scores: Vec<f64> = Vec::new();
    for &(prob, actual, leaked) in records {
        if !prob.is_finite() || actual > 1 {
            continue;
        }
        if leaked {
            dropped += 1;
            continue;
        }
        let p = prob.clamp(0.0, 1.0);
        scores.push((f64::from(actual) - p).abs());
    }
    if scores.len() < 4 {
        return None;
    }
    scores.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let n = scores.len();
    let rank = (((n + 1) as f64) * (1.0 - alpha)).ceil() as usize;
    let idx = rank.clamp(1, n) - 1;
    Some((scores[idx], dropped))
}

/// PACE directional compute-parity and attention-tax gate (arXiv:2611.17610, arXiv:2612.13801).
pub fn evaluate_compute_parity(
    single_score: f64,
    multi_score: f64,
    single_tokens: u64,
    multi_tokens: u64,
    attention_turns: u32,
    max_attention_turns: u32,
) -> Result<(), &'static str> {
    if !single_score.is_finite() || !multi_score.is_finite() || single_score < 0.0 || multi_score < 0.0 {
        return Err("fail_invalid_parity_inputs");
    }
    if attention_turns > max_attention_turns {
        return Err("fail_attention_tax");
    }
    let delta = multi_score - single_score;
    if multi_tokens > single_tokens && delta <= 1e-6 {
        return Err("fail_compute_parity");
    }
    if delta < -1e-6 {
        return Err("fail_compute_parity");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn taint_lattice_is_monotone_and_associative() {
        assert_eq!(join_taint(Taint::Clean, Taint::ToolOutput), Taint::ToolOutput);
        assert_eq!(join_taint(Taint::UntrustedWeb, Taint::ToolOutput), Taint::UntrustedWeb);
        assert_eq!(join_taint(Taint::Clean, Taint::SecretRisk), Taint::SecretRisk);
    }

    #[test]
    fn voi_worth_cost_accepts_informative_cheap_check_and_rejects_uninformative() {
        assert!(voi_worth_cost(0.5, 100.0, 100.0, 0.95, 0.05, 5.0));
        assert!(!voi_worth_cost(0.5, 100.0, 100.0, 0.5, 0.5, 0.1));
        assert!(!voi_worth_cost(0.5, 100.0, 100.0, 0.95, 0.05, 60.0));
    }

    #[test]
    fn cross_family_pairing_enforces_distinct_families_and_formal() {
        let routes = vec![
            ModelRoute {
                id: "google/gemini-4-neon".to_string(),
                family: ModelFamily::Google,
                tier: 3,
                supports_formal: true,
                cost_weight: 2,
            },
            ModelRoute {
                id: "anthropic/hydrogen".to_string(),
                family: ModelFamily::Anthropic,
                tier: 3,
                supports_formal: true,
                cost_weight: 3,
            },
            ModelRoute {
                id: "google/gemini-fast".to_string(),
                family: ModelFamily::Google,
                tier: 2,
                supports_formal: false,
                cost_weight: 1,
            },
        ];
        let pair = pair_builder_and_checker(&routes, 2, 2, true).expect("pair must exist");
        assert_ne!(pair.0.family, pair.1.family);
        assert!(pair.0.supports_formal && pair.1.supports_formal);
    }

    #[test]
    fn decision_packet_blocks_secret_taint_and_missing_citations() {
        let ok = evaluate_decision_packet(&DecisionPacketInput {
            taint: Taint::ToolOutput,
            checks_passed: true,
            cross_family_verified: true,
            requires_human_yes: false,
            operator_approved: false,
            citations: vec!["doi:10.1000/test".to_string()],
        });
        assert!(ok.allow_exit);

        let blocked = evaluate_decision_packet(&DecisionPacketInput {
            taint: Taint::SecretRisk,
            checks_passed: true,
            cross_family_verified: true,
            requires_human_yes: false,
            operator_approved: false,
            citations: vec!["doi:10.1000/test".to_string()],
        });
        assert!(!blocked.allow_exit);
    }

    #[test]
    fn family_inference_conformal_leakage_and_compute_parity_hold() {
        assert_eq!(infer_known_family("muse-wonder-full-1.0"), ModelFamily::Meta);
        assert_eq!(infer_known_family("gpt-6.3-astra"), ModelFamily::OpenAi);
        assert_eq!(infer_known_family("deepseek-r2"), ModelFamily::DeepSeek);
        assert_eq!(infer_known_family("claude-vs-gemini"), ModelFamily::Other);
        assert_eq!(join_taint(Taint::ToolOutput, Taint::UntrustedSubagent), Taint::UntrustedSubagent);
        assert_eq!(join_taint(Taint::UntrustedSubagent, Taint::UntrustedWeb), Taint::UntrustedWeb);

        let mut cal: Vec<(f64, u8, bool)> = (0..19)
            .map(|i| (0.85, if i < 17 { 1 } else { 0 }, false))
            .collect();
        cal.push((0.99, 1, true));
        let (q_hat, dropped) = conformal_quantile(&cal, 0.1).expect("conformal band");
        assert_eq!(dropped, 1);
        assert!(q_hat > 0.0 && q_hat <= 1.0);

        assert_eq!(
            evaluate_compute_parity(0.88, 0.88, 12_000, 25_000, 1, 3),
            Err("fail_compute_parity")
        );
        assert_eq!(
            evaluate_compute_parity(0.75, 0.92, 12_000, 18_000, 5, 3),
            Err("fail_attention_tax")
        );
        assert_eq!(
            evaluate_compute_parity(0.75, 0.92, 12_000, 18_000, 1, 3),
            Ok(())
        );
    }
}
