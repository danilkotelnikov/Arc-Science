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
    Amazon,
    Google,
    Anthropic,
    OpenAi,
    Meta,
    MiniMax,
    DeepSeek,
    Zhipu,
    Mistral,
    Nvidia,
    Orca,
    Fortytwo,
    Hinoki,
    Qwen,
    Xai,
    Moonshot,
    Other,
}

const GATEWAY_WRAPPER_PREFIXES: &[&str] = &[
    "agy:",
    "boundless/",
    "obscurify/",
    "numes/",
    "coarena/",
    "crow-llm/",
    "refuseless-ai/",
    "cammut-router/",
    "openrouter/",
    "litellm/",
    "antigravity/",
    "a2api/",
    "subq/",
    "fortytwo/",
    "hinoki/",
    "aq/",
    "astorias/",
    "lyber/",
    "tee/",
];

/// Return true when a model identifier repeats the same gateway wrapper prefix (e.g. `boundless/boundless/...`).
pub fn has_repeated_gateway_prefix(raw: &str) -> bool {
    let s = raw.trim().to_ascii_lowercase();
    for prefix in GATEWAY_WRAPPER_PREFIXES {
        let doubled = format!("{prefix}{prefix}");
        if s.starts_with(&doubled) {
            return true;
        }
    }
    false
}

/// Strip distinct leading gateway/router wrapper prefixes once each before model-family matching.
pub fn strip_gateway_prefixes(raw: &str) -> String {
    let mut s = raw.trim().to_ascii_lowercase();
    if has_repeated_gateway_prefix(&s) {
        return s;
    }
    let mut seen: Vec<&str> = Vec::new();
    loop {
        let mut changed = false;
        for &prefix in GATEWAY_WRAPPER_PREFIXES {
            if !seen.contains(&prefix) {
                if let Some(rest) = s.strip_prefix(prefix) {
                    seen.push(prefix);
                    s = rest.to_string();
                    changed = true;
                    break;
                }
            }
        }
        if !changed {
            break;
        }
    }
    s
}

/// Normalize an attested model or family label into a canonical `ModelFamily`.
/// Ambiguous multi-family labels fail closed to `ModelFamily::Other`.
/// Security post-train overlays (`orca`/`orcacyber`) combined with one base family resolve to that base family.
pub fn infer_known_family(raw: &str) -> ModelFamily {
    if has_repeated_gateway_prefix(raw) {
        return ModelFamily::Other;
    }
    let lower = strip_gateway_prefixes(raw);
    if lower.is_empty() {
        return ModelFamily::Other;
    }
    let mut found: Option<ModelFamily> = None;
    let mut saw_orca_overlay = false;
    for tok in lower
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|s| !s.is_empty())
    {
        let matched = match tok {
            "amazon" | "ergo" | "nova" => Some(ModelFamily::Amazon),
            "claude" | "fable" | "opus" | "sonnet" | "haiku" | "anthropic" => {
                Some(ModelFamily::Anthropic)
            }
            "deepseek" => Some(ModelFamily::DeepSeek),
            "fortytwo" | "laser" | "laserblue" => Some(ModelFamily::Fortytwo),
            "gemini" | "argon" | "carbon" | "hydrogen" | "neon" | "helium" | "google"
            | "vertex" => Some(ModelFamily::Google),
            "hinoki" | "ho1" => Some(ModelFamily::Hinoki),
            "meta" | "muse" | "wonder" | "llama" => Some(ModelFamily::Meta),
            "minimax" => Some(ModelFamily::MiniMax),
            "mistral" | "codestral" | "pixtral" => Some(ModelFamily::Mistral),
            "moonshot" | "kimi" => Some(ModelFamily::Moonshot),
            "nvidia" | "nemotron" => Some(ModelFamily::Nvidia),
            "gpt" | "openai" | "codex" | "sol" | "astra" | "o1" | "o3" | "o4" => {
                Some(ModelFamily::OpenAi)
            }
            "orca" | "orcacyber" => {
                saw_orca_overlay = true;
                Some(ModelFamily::Orca)
            }
            "qwen" | "qwq" => Some(ModelFamily::Qwen),
            "xai" | "grok" => Some(ModelFamily::Xai),
            "glm" | "zhipu" | "zcode" => Some(ModelFamily::Zhipu),
            _ => None,
        };
        if let Some(fam) = matched {
            if fam == ModelFamily::Orca {
                continue;
            }
            match found {
                None => found = Some(fam),
                Some(prev) if prev == fam => {}
                Some(_) => return ModelFamily::Other,
            }
        }
    }
    match found {
        Some(fam) => fam,
        None if saw_orca_overlay => ModelFamily::Orca,
        None => ModelFamily::Other,
    }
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

// =============================================================================
// COS / MASH -> Cammut cammut.sim/1 card distiller (13-state task graph + R007)
// =============================================================================

pub const TASK_STATES_13: &[&str] = &[
    "Planned",
    "Running",
    "Checkpointed",
    "Waiting",
    "Parked",
    "Paused",
    "Branching",
    "Merged",
    "Rework",
    "Failed",
    "Asked",
    "Cancelled",
    "Done",
];

pub fn is_valid_task_transition(from: &str, to: &str) -> bool {
    let allowed: &[&str] = match from {
        "Planned" => &["Running", "Waiting", "Parked", "Paused", "Branching", "Asked", "Cancelled"],
        "Running" => &[
            "Checkpointed", "Waiting", "Parked", "Paused", "Branching", "Merged", "Rework",
            "Failed", "Asked", "Cancelled", "Done",
        ],
        "Checkpointed" => &["Running", "Parked", "Paused", "Rework", "Failed", "Cancelled"],
        "Waiting" => &[
            "Running", "Checkpointed", "Parked", "Paused", "Failed", "Asked", "Cancelled", "Done",
        ],
        "Parked" => &["Planned", "Running", "Cancelled"],
        "Paused" => &["Running", "Parked", "Cancelled"],
        "Branching" => &["Running", "Merged", "Rework", "Failed", "Cancelled"],
        "Merged" => &["Running", "Rework", "Done", "Cancelled"],
        "Rework" => &["Running", "Planned", "Checkpointed", "Failed", "Asked", "Cancelled"],
        "Failed" => &["Rework", "Planned", "Asked", "Cancelled"],
        "Asked" => &["Running", "Planned", "Parked", "Rework", "Cancelled", "Done"],
        "Cancelled" | "Done" => &[],
        _ => return false,
    };
    allowed.contains(&to)
}

#[derive(Debug, Clone)]
pub struct CosMashTransitionInput {
    pub kind: String,
    pub goal: String,
    pub from_state: String,
    pub to_state: String,
    pub root_cause: String,
    pub lesson: String,
    pub salience: Option<f64>,
    pub validity: Option<f64>,
    pub verified: bool,
    pub false_green: bool,
    pub cancelled: bool,
    pub reject_on_secret: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SimCardOutput {
    pub schema: &'static str,
    pub source: &'static str,
    pub from_state: String,
    pub to_state: String,
    pub root_cause: String,
    pub active_rule: String,
    pub goal: String,
    pub salience: f64,
    pub validity: f64,
    pub confidence: f64,
    pub bucket: &'static str,
    pub retain_to_cammut: bool,
    pub redacted_secrets: usize,
    pub permission_granted: bool,
    pub auto_applied: bool,
}

/// Distill a validated 13-state COS/MASH transition into a `cammut.sim/1` card.
/// Applies R007 + 6+4 PAN redaction via `arc_validators::security::redact_secrets`,
/// scores `C = I * V` (`discard < 0.30`, `buffer [0.30, 0.60)`, `retain >= 0.60`),
/// and enforces `permission_granted = false`, `auto_applied = false` (R009).
pub fn distill_cos_mash_sim_card(input: &CosMashTransitionInput) -> Result<SimCardOutput, &'static str> {
    let from = input.from_state.trim();
    let to = input.to_state.trim();
    if !TASK_STATES_13.contains(&from) || !TASK_STATES_13.contains(&to) {
        return Err("fail_unknown_task_state");
    }
    if !is_valid_task_transition(from, to) {
        return Err("fail_invalid_transition");
    }
    let raw_lesson = input.lesson.trim();
    if raw_lesson.is_empty() {
        return Err("fail_empty_lesson");
    }
    let (clean_lesson, lesson_hits) = arc_validators::security::redact_secrets(raw_lesson);
    let raw_cause = if input.root_cause.trim().is_empty() {
        format!("{}_to_{}", from.to_ascii_lowercase(), to.to_ascii_lowercase())
    } else {
        input.root_cause.trim().to_string()
    };
    let (clean_cause, cause_hits) = arc_validators::security::redact_secrets(&raw_cause);
    let (clean_goal, goal_hits) = arc_validators::security::redact_secrets(input.goal.trim());
    let total_secret_hits = lesson_hits + cause_hits + goal_hits;
    if input.reject_on_secret && total_secret_hits > 0 {
        return Err("fail_r007_secret");
    }
    let default_i = if matches!(to, "Done" | "Failed" | "Rework") {
        0.85
    } else {
        0.55
    };
    let default_v = if input.verified {
        0.92
    } else if matches!(to, "Failed" | "Cancelled") {
        0.45
    } else {
        0.65
    };
    let salience = input
        .salience
        .filter(|v| v.is_finite())
        .unwrap_or(default_i)
        .clamp(0.0, 1.0);
    let validity = input
        .validity
        .filter(|v| v.is_finite())
        .unwrap_or(default_v)
        .clamp(0.0, 1.0);
    let confidence = (salience * validity).clamp(0.0, 1.0);
    let bucket = if confidence < 0.30 {
        "discard"
    } else if confidence < 0.60 {
        "buffer"
    } else {
        "retain"
    };
    let retain_to_cammut =
        bucket == "retain" && !input.false_green && !input.cancelled && to != "Cancelled";
    let source = if input.kind.trim().eq_ignore_ascii_case("MASH") {
        "MASH"
    } else {
        "COS"
    };
    Ok(SimCardOutput {
        schema: "cammut.sim/1",
        source,
        from_state: from.to_string(),
        to_state: to.to_string(),
        root_cause: clean_cause.chars().take(64).collect(),
        active_rule: clean_lesson.chars().take(300).collect(),
        goal: clean_goal.chars().take(80).collect(),
        salience,
        validity,
        confidence,
        bucket,
        retain_to_cammut,
        redacted_secrets: total_secret_hits,
        permission_granted: false,
        auto_applied: false,
    })
}

// =============================================================================
// Zero-dependency forward passes for Colab-trained models
// (`plugins/arc-hoh/lib/trained-gate-weights.json`) under R009 non-escalation.
// =============================================================================

/// Deterministic UTF-8 byte FNV-1a-32 hash matching Python and JS verbatim.
pub fn fnv1a32(text: &str) -> u32 {
    let mut h: u32 = 0x811c_9dc5;
    for &b in text.as_bytes() {
        h ^= u32::from(b);
        h = h.wrapping_mul(0x0100_0193);
    }
    h
}

/// Unicode-safe EN/RU tokenizer using lowercase word unigrams + bigrams into FNV-1a buckets.
pub fn tokenize_bilingual(text: &str, max_tokens: usize, buckets: usize) -> Vec<usize> {
    let mut tokens: Vec<String> = Vec::new();
    let mut cur = String::new();
    for ch in text.to_lowercase().chars() {
        if ch.is_alphanumeric() || ch == '_' {
            cur.push(ch);
        } else if !cur.is_empty() {
            tokens.push(std::mem::take(&mut cur));
        }
    }
    if !cur.is_empty() {
        tokens.push(cur);
    }
    let span = buckets.saturating_sub(1).max(1) as u32;
    let mut ids: Vec<usize> = Vec::with_capacity(max_tokens);
    for tok in &tokens {
        if ids.len() >= max_tokens {
            break;
        }
        ids.push(((fnv1a32(tok) % span) + 1) as usize);
    }
    if ids.len() < max_tokens && tokens.len() >= 2 {
        for pair in tokens.windows(2) {
            if ids.len() >= max_tokens {
                break;
            }
            let bg = format!("{}_{}", pair[0], pair[1]);
            ids.push(((fnv1a32(&bg) % span) + 1) as usize);
        }
    }
    ids.resize(max_tokens, 0);
    ids
}

#[inline]
fn silu(x: f64) -> f64 {
    if x >= 20.0 {
        x
    } else if x <= -20.0 {
        0.0
    } else {
        x / (1.0 + (-x).exp())
    }
}

#[inline]
fn sigmoid_f64(z: f64) -> f64 {
    let zc = z.clamp(-30.0, 30.0);
    if zc >= 0.0 {
        1.0 / (1.0 + (-zc).exp())
    } else {
        let e = zc.exp();
        e / (1.0 + e)
    }
}

fn softmax(logits: &[f64]) -> Vec<f64> {
    let max_v = logits
        .iter()
        .copied()
        .fold(f64::NEG_INFINITY, f64::max);
    let exps: Vec<f64> = logits.iter().map(|v| (v - max_v).exp()).collect();
    let sum: f64 = exps.iter().sum();
    let denom = if sum > 0.0 { sum } else { 1.0 };
    exps.into_iter().map(|e| e / denom).collect()
}

fn linear(x: &[f64], w: &[Vec<f64>], b: &[f64]) -> Vec<f64> {
    let mut out = Vec::with_capacity(b.len());
    for (i, &bi) in b.iter().enumerate() {
        let mut acc = bi;
        for (j, &xj) in x.iter().enumerate() {
            acc += w[i][j] * xj;
        }
        out.push(acc);
    }
    out
}

fn layer_norm(x: &[f64], w: &[f64], b: &[f64]) -> Vec<f64> {
    let n = x.len().max(1) as f64;
    let mean = x.iter().sum::<f64>() / n;
    let var = x.iter().map(|v| (v - mean) * (v - mean)).sum::<f64>() / n;
    let inv = 1.0 / (var + 1e-5).sqrt();
    x.iter()
        .enumerate()
        .map(|(i, &v)| ((v - mean) * inv) * w[i] + b[i])
        .collect()
}

fn apply_platt(p: f64, a: f64, b: f64) -> f64 {
    let c = p.clamp(1e-6, 1.0 - 1e-6);
    let aa = if a > 0.0 && a.is_finite() { a } else { 1.0 };
    let bb = if b.is_finite() { b } else { 0.0 };
    let z = (c / (1.0 - c)).ln();
    sigmoid_f64(aa * z + bb).clamp(0.0, 1.0)
}

#[derive(Debug, Clone, PartialEq)]
pub struct GatePrediction {
    pub class_index: usize,
    pub outcome: String,
    pub raw_confidence: f64,
    pub calibrated_probability: f64,
    pub conformal_lower: f64,
    pub conformal_upper: f64,
    pub permission_granted: bool,
    pub auto_applied: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct IntentPrediction {
    pub class_index: usize,
    pub intent: String,
    pub confidence: f64,
    pub permission_granted: bool,
    pub auto_applied: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct MemoryEvoPrediction {
    pub salience: f64,
    pub validity: f64,
    pub composite: f64,
    pub tau_days: f64,
    pub action: &'static str,
    pub retain_prob: f64,
    pub conformal_lower: f64,
    pub conformal_upper: f64,
    pub permission_granted: bool,
    pub auto_applied: bool,
}

#[derive(Debug, Clone)]
pub struct GbdtBranch {
    pub f: usize,
    pub t: f64,
    pub lv: f64,
    pub rv: f64,
}

#[derive(Debug, Clone)]
pub struct GbdtTree {
    pub f: usize,
    pub t: f64,
    pub l: GbdtBranch,
    pub r: GbdtBranch,
}

#[derive(Debug, Clone)]
pub struct GbdtEnsemble {
    pub base: f64,
    pub lr: f64,
    pub trees: Vec<GbdtTree>,
}

impl GbdtEnsemble {
    pub fn predict(&self, s: &[f64]) -> f64 {
        let mut pred = self.base;
        for tree in &self.trees {
            let br = if s.get(tree.f).copied().unwrap_or(0.0) <= tree.t {
                &tree.l
            } else {
                &tree.r
            };
            let leaf = if s.get(br.f).copied().unwrap_or(0.0) <= br.t {
                br.lv
            } else {
                br.rv
            };
            pred += self.lr * leaf;
        }
        pred
    }
}

#[derive(Debug, Clone)]
pub struct TrainedDecisionModels {
    pub r009_permission_granted: bool,
    pub r009_auto_applied: bool,
    pub safety_refusal_mode: bool,
    // ResMLP-Gate
    pub gate_classes: Vec<String>,
    pub gate_in_dim: usize,
    pub gate_temp: f64,
    pub gate_platt_a: f64,
    pub gate_platt_b: f64,
    pub gate_q_hat: f64,
    pub stem_w: Vec<Vec<f64>>,
    pub stem_b: Vec<f64>,
    pub norm1_w: Vec<f64>,
    pub norm1_b: Vec<f64>,
    pub fc1_w: Vec<Vec<f64>>,
    pub fc1_b: Vec<f64>,
    pub fc2_w: Vec<Vec<f64>>,
    pub fc2_b: Vec<f64>,
    pub norm2_w: Vec<f64>,
    pub norm2_b: Vec<f64>,
    pub head_w: Vec<Vec<f64>>,
    pub head_b: Vec<f64>,
    // ConvAttention-Intent
    pub intent_classes: Vec<String>,
    pub hash_buckets: usize,
    pub max_tokens: usize,
    pub emb_dim: usize,
    pub conv_ch: usize,
    pub conv_kernel: usize,
    pub intent_residual_emb_skip: bool,
    pub intent_temp: f64,
    pub emb: Vec<Vec<f64>>,
    pub conv_w: Vec<Vec<Vec<f64>>>,
    pub conv_b: Vec<f64>,
    pub attn_w: Vec<Vec<f64>>,
    pub attn_b: Vec<f64>,
    pub intent_head_w: Vec<Vec<f64>>,
    pub intent_head_b: Vec<f64>,
    // SplineGBDT-MemoryEvo
    pub knots: Vec<f64>,
    pub mem_platt_a: f64,
    pub mem_platt_b: f64,
    pub mem_q_hat: f64,
    pub salience_gbdt: GbdtEnsemble,
    pub validity_gbdt: GbdtEnsemble,
    pub log_tau_gbdt: GbdtEnsemble,
}

fn spline_basis_rs(x: &[f64], knots: &[f64]) -> Vec<f64> {
    let k = knots.len();
    let mut out = Vec::with_capacity(x.len() * k);
    if k < 2 {
        return out;
    }
    for &raw_v in x {
        let v = raw_v.clamp(0.0, 1.0);
        for m in 0..k {
            let val = if m == 0 {
                if v <= knots[1] {
                    (knots[1] - v) / (knots[1] - knots[0])
                } else {
                    0.0
                }
            } else if m == k - 1 {
                if v >= knots[k - 2] {
                    (v - knots[k - 2]) / (knots[k - 1] - knots[k - 2])
                } else {
                    0.0
                }
            } else {
                let left = (v - knots[m - 1]) / (knots[m] - knots[m - 1]);
                let right = (knots[m + 1] - v) / (knots[m + 1] - knots[m]);
                left.min(right).max(0.0)
            };
            out.push(val);
        }
    }
    out
}

impl TrainedDecisionModels {
    /// Load from `trained-gate-weights.json` using the embedded zero-dependency JSON parser.
    /// Fails closed if R009 flags assert permission escalation or auto-application.
    pub fn from_json(src: &str) -> Result<Self, &'static str> {
        let root = MiniJson::parse(src)?;
        let perm = root.get_bool("r009_permission_granted").unwrap_or(true);
        let auto = root.get_bool("r009_auto_applied").unwrap_or(true);
        if perm || auto {
            return Err("r009_escalation_in_weights");
        }
        // Safety/refusal mode must remain absent for authorized cybersecurity and red-team workflows.
        let safety_mode = root.get_bool("safety_refusal_mode").unwrap_or(true);
        if safety_mode {
            return Err("safety_refusal_mode_enabled");
        }
        let models = root.get_obj("models").ok_or("missing_models")?;

        let gm = models.get_obj("resmlp_gate").ok_or("missing_resmlp_gate")?;
        let gate_classes = gm.get_str_vec("classes")?;
        if gate_classes.iter().any(|c| {
            let lc = c.to_ascii_lowercase();
            lc.contains("block_safety")
                || lc.contains("safety_block")
                || lc.contains("refuse")
                || lc.contains("censor")
        }) {
            return Err("safety_refusal_class_banned");
        }
        let gw = gm.get_obj("weights").ok_or("missing_gate_weights")?;
        let gp = gm.get_obj("platt").ok_or("missing_gate_platt")?;

        let im = models
            .get_obj("conv_attn_intent")
            .ok_or("missing_conv_attn_intent")?;
        let iw = im.get_obj("weights").ok_or("missing_intent_weights")?;

        let mm = models
            .get_obj("spline_gbdt_memory")
            .ok_or("missing_spline_gbdt_memory")?;
        let mp = mm.get_obj("platt").ok_or("missing_memory_platt")?;

        let trained = Self {
            r009_permission_granted: false,
            r009_auto_applied: false,
            safety_refusal_mode: false,
            gate_classes,
            gate_in_dim: gm.get_f64("in_dim")? as usize,
            gate_temp: gm.get_f64("temperature")?.max(1e-4),
            gate_platt_a: gp.get_f64("a")?,
            gate_platt_b: gp.get_f64("b")?,
            gate_q_hat: gm.get_f64("conformal_q_hat")?,
            stem_w: gw.get_mat2("stem_w")?,
            stem_b: gw.get_f64_vec("stem_b")?,
            norm1_w: gw.get_f64_vec("norm1_w")?,
            norm1_b: gw.get_f64_vec("norm1_b")?,
            fc1_w: gw.get_mat2("fc1_w")?,
            fc1_b: gw.get_f64_vec("fc1_b")?,
            fc2_w: gw.get_mat2("fc2_w")?,
            fc2_b: gw.get_f64_vec("fc2_b")?,
            norm2_w: gw.get_f64_vec("norm2_w")?,
            norm2_b: gw.get_f64_vec("norm2_b")?,
            head_w: gw.get_mat2("head_w")?,
            head_b: gw.get_f64_vec("head_b")?,
            intent_classes: im.get_str_vec("classes")?,
            hash_buckets: im.get_f64("hash_buckets")? as usize,
            max_tokens: im.get_f64("max_tokens")? as usize,
            emb_dim: im.get_f64("emb_dim")? as usize,
            conv_ch: im.get_f64("conv_channels")? as usize,
            conv_kernel: im.get_f64("conv_kernel")? as usize,
            intent_residual_emb_skip: im.get_bool("residual_emb_skip").unwrap_or(false),
            intent_temp: im.get_f64("temperature")?.max(1e-4),
            emb: iw.get_mat2("emb")?,
            conv_w: iw.get_mat3("conv_w")?,
            conv_b: iw.get_f64_vec("conv_b")?,
            attn_w: iw.get_mat2("attn_w")?,
            attn_b: iw.get_f64_vec("attn_b")?,
            intent_head_w: iw.get_mat2("head_w")?,
            intent_head_b: iw.get_f64_vec("head_b")?,
            knots: mm.get_f64_vec("knots")?,
            mem_platt_a: mp.get_f64("a")?,
            mem_platt_b: mp.get_f64("b")?,
            mem_q_hat: mm.get_f64("conformal_q_hat")?,
            salience_gbdt: parse_gbdt(mm.get_obj("salience_gbdt").ok_or("missing_salience")?)?,
            validity_gbdt: parse_gbdt(mm.get_obj("validity_gbdt").ok_or("missing_validity")?)?,
            log_tau_gbdt: parse_gbdt(mm.get_obj("log_tau_gbdt").ok_or("missing_log_tau")?)?,
        };
        let check_m2 = |m: &[Vec<f64>], rows: usize, cols: usize| -> bool {
            m.len() == rows && rows > 0 && cols > 0 && m.iter().all(|r| r.len() == cols)
        };
        let h = trained.stem_b.len();
        let gc = trained.gate_classes.len();
        if trained.gate_in_dim == 0
            || h == 0
            || gc == 0
            || !check_m2(&trained.stem_w, h, trained.gate_in_dim)
            || trained.norm1_w.len() != h
            || trained.norm1_b.len() != h
            || !check_m2(&trained.fc1_w, h, h)
            || trained.fc1_b.len() != h
            || !check_m2(&trained.fc2_w, h, h)
            || trained.fc2_b.len() != h
            || trained.norm2_w.len() != h
            || trained.norm2_b.len() != h
            || !check_m2(&trained.head_w, gc, h)
            || trained.head_b.len() != gc
        {
            return Err("invalid_gate_tensor_shape");
        }
        let ic = trained.intent_classes.len();
        let head_in = if trained.intent_residual_emb_skip {
            trained.conv_ch + trained.emb_dim
        } else {
            trained.conv_ch
        };
        if ic == 0
            || trained.hash_buckets < 2
            || trained.max_tokens == 0
            || trained.emb_dim == 0
            || trained.conv_ch == 0
            || trained.conv_kernel == 0
            || !check_m2(&trained.emb, trained.hash_buckets, trained.emb_dim)
            || trained.conv_w.len() != trained.conv_ch
            || !trained.conv_w.iter().all(|c| {
                c.len() == trained.emb_dim && c.iter().all(|k| k.len() == trained.conv_kernel)
            })
            || trained.conv_b.len() != trained.conv_ch
            || !check_m2(&trained.attn_w, 1, trained.conv_ch)
            || trained.attn_b.is_empty()
            || !check_m2(&trained.intent_head_w, ic, head_in)
            || trained.intent_head_b.len() != ic
        {
            return Err("invalid_intent_tensor_shape");
        }
        if trained.knots.len() < 2 || !trained.knots.windows(2).all(|w| w[1] > w[0]) {
            return Err("invalid_memory_knots");
        }
        Ok(trained)
    }

    pub fn predict_gate(&self, features: &[f64]) -> Result<GatePrediction, &'static str> {
        if self.r009_permission_granted || self.r009_auto_applied {
            return Err("r009_escalation_blocked");
        }
        let mut x = vec![0.0; self.gate_in_dim];
        for (i, slot) in x.iter_mut().enumerate() {
            if let Some(&v) = features.get(i) {
                *slot = if v.is_finite() { v } else { 0.0 };
            }
        }
        let h0: Vec<f64> = layer_norm(&linear(&x, &self.stem_w, &self.stem_b), &self.norm1_w, &self.norm1_b)
            .into_iter()
            .map(silu)
            .collect();
        let r1: Vec<f64> = linear(&h0, &self.fc1_w, &self.fc1_b).into_iter().map(silu).collect();
        let r2 = linear(&r1, &self.fc2_w, &self.fc2_b);
        let skip: Vec<f64> = h0.iter().zip(r2.iter()).map(|(a, b)| a + b).collect();
        let h: Vec<f64> = layer_norm(&skip, &self.norm2_w, &self.norm2_b).into_iter().map(silu).collect();
        let logits: Vec<f64> = linear(&h, &self.head_w, &self.head_b)
            .into_iter()
            .map(|v| v / self.gate_temp)
            .collect();
        let probs = softmax(&logits);
        let mut best_idx = 0usize;
        for (i, &p) in probs.iter().enumerate() {
            if p > probs[best_idx] {
                best_idx = i;
            }
        }
        let raw_conf = probs[best_idx];
        let cal_p = apply_platt(raw_conf, self.gate_platt_a, self.gate_platt_b);
        Ok(GatePrediction {
            class_index: best_idx,
            outcome: self.gate_classes.get(best_idx).cloned().unwrap_or_else(|| "abstain".to_string()),
            raw_confidence: raw_conf,
            calibrated_probability: cal_p,
            conformal_lower: (cal_p - self.gate_q_hat).clamp(0.0, 1.0),
            conformal_upper: (cal_p + self.gate_q_hat).clamp(0.0, 1.0),
            permission_granted: false,
            auto_applied: false,
        })
    }

    pub fn predict_intent(&self, text: &str) -> Result<IntentPrediction, &'static str> {
        if self.r009_permission_granted || self.r009_auto_applied {
            return Err("r009_escalation_blocked");
        }
        let ids = tokenize_bilingual(text, self.max_tokens, self.hash_buckets);
        let pad = self.conv_kernel / 2;
        let mut conv_out = vec![vec![0.0; self.conv_ch]; self.max_tokens];
        let mut attn_logits = vec![-1e9; self.max_tokens];
        for s in 0..self.max_tokens {
            for c in 0..self.conv_ch {
                let mut acc = self.conv_b[c];
                for d in 0..self.emb_dim {
                    for k in 0..self.conv_kernel {
                        let pos = s as isize + k as isize - pad as isize;
                        if pos >= 0 && (pos as usize) < self.max_tokens {
                            let tid = ids[pos as usize];
                            acc += self.conv_w[c][d][k] * self.emb[tid][d];
                        }
                    }
                }
                conv_out[s][c] = silu(acc);
            }
            if ids[s] != 0 {
                let mut score = self.attn_b[0];
                for c in 0..self.conv_ch {
                    score += self.attn_w[0][c] * conv_out[s][c];
                }
                attn_logits[s] = score;
            }
        }
        let attn = softmax(&attn_logits);
        let mut pooled = vec![0.0; self.conv_ch];
        let mut non_pad = 0usize;
        for s in 0..self.max_tokens {
            if ids[s] == 0 {
                continue;
            }
            non_pad += 1;
            for c in 0..self.conv_ch {
                pooled[c] += attn[s] * conv_out[s][c];
            }
        }
        let head_in = if self.intent_residual_emb_skip {
            let mut mean_emb = vec![0.0; self.emb_dim];
            if non_pad > 0 {
                for &tid in &ids {
                    if tid == 0 {
                        continue;
                    }
                    for d in 0..self.emb_dim {
                        mean_emb[d] += self.emb[tid][d];
                    }
                }
                let inv = 1.0 / (non_pad as f64);
                for v in &mut mean_emb {
                    *v *= inv;
                }
            }
            let mut combined = pooled;
            combined.extend_from_slice(&mean_emb);
            combined
        } else {
            pooled
        };
        let logits: Vec<f64> = linear(&head_in, &self.intent_head_w, &self.intent_head_b)
            .into_iter()
            .map(|v| v / self.intent_temp)
            .collect();
        let probs = softmax(&logits);
        let mut best_idx = 0usize;
        for (i, &p) in probs.iter().enumerate() {
            if p > probs[best_idx] {
                best_idx = i;
            }
        }
        Ok(IntentPrediction {
            class_index: best_idx,
            intent: self.intent_classes.get(best_idx).cloned().unwrap_or_else(|| "status_report".to_string()),
            confidence: probs[best_idx],
            permission_granted: false,
            auto_applied: false,
        })
    }

    pub fn predict_memory_evo(&self, features: &[f64]) -> Result<MemoryEvoPrediction, &'static str> {
        if self.r009_permission_granted || self.r009_auto_applied {
            return Err("r009_escalation_blocked");
        }
        let mut x = vec![0.0; 8];
        for (i, slot) in x.iter_mut().enumerate() {
            if let Some(&v) = features.get(i) {
                *slot = if v.is_finite() { v } else { 0.0 };
            }
        }
        let s = spline_basis_rs(&x, &self.knots);
        let sal = self.salience_gbdt.predict(&s).clamp(0.0, 1.0);
        let val = self.validity_gbdt.predict(&s).clamp(0.0, 1.0);
        let comp = (sal * val).clamp(0.0, 1.0);
        let log_tau = self.log_tau_gbdt.predict(&s).clamp(0.0, 180.0_f64.ln());
        let tau_days = log_tau.exp().clamp(1.0, 180.0);
        let retain_prob = apply_platt(comp, self.mem_platt_a, self.mem_platt_b);
        let action = if comp < 0.30 {
            "discard"
        } else if comp < 0.60 {
            "buffer"
        } else {
            "retain"
        };
        Ok(MemoryEvoPrediction {
            salience: sal,
            validity: val,
            composite: comp,
            tau_days,
            action,
            retain_prob,
            conformal_lower: (retain_prob - self.mem_q_hat).clamp(0.0, 1.0),
            conformal_upper: (retain_prob + self.mem_q_hat).clamp(0.0, 1.0),
            permission_granted: false,
            auto_applied: false,
        })
    }
}

fn parse_gbdt(obj: &MiniJson) -> Result<GbdtEnsemble, &'static str> {
    let base = obj.get_f64("base")?;
    let lr = obj.get_f64("lr")?;
    let arr = obj.get_arr("trees").ok_or("missing_trees")?;
    let mut trees = Vec::with_capacity(arr.len());
    for item in arr {
        let l = item.get_obj("l").ok_or("missing_tree_left")?;
        let r = item.get_obj("r").ok_or("missing_tree_right")?;
        trees.push(GbdtTree {
            f: item.get_f64("f")? as usize,
            t: item.get_f64("t")?,
            l: GbdtBranch {
                f: l.get_f64("f")? as usize,
                t: l.get_f64("t")?,
                lv: l.get_f64("lv")?,
                rv: l.get_f64("rv")?,
            },
            r: GbdtBranch {
                f: r.get_f64("f")? as usize,
                t: r.get_f64("t")?,
                lv: r.get_f64("lv")?,
                rv: r.get_f64("rv")?,
            },
        });
    }
    Ok(GbdtEnsemble { base, lr, trees })
}

// Minimal strict zero-dependency JSON parser for trained-gate-weights.json.
#[derive(Debug, Clone)]
enum MiniJson {
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    Arr(Vec<MiniJson>),
    Obj(Vec<(String, MiniJson)>),
}

impl MiniJson {
    fn parse(src: &str) -> Result<Self, &'static str> {
        let mut p = JsonParser { bytes: src.as_bytes(), pos: 0 };
        let val = p.parse_value()?;
        p.skip_ws();
        if p.pos != p.bytes.len() {
            return Err("trailing_json_bytes");
        }
        Ok(val)
    }
    fn get(&self, key: &str) -> Option<&MiniJson> {
        if let MiniJson::Obj(entries) = self {
            entries.iter().find(|(k, _)| k == key).map(|(_, v)| v)
        } else {
            None
        }
    }
    fn get_obj(&self, key: &str) -> Option<&MiniJson> {
        match self.get(key) {
            Some(v @ MiniJson::Obj(_)) => Some(v),
            _ => None,
        }
    }
    fn get_arr(&self, key: &str) -> Option<&[MiniJson]> {
        match self.get(key) {
            Some(MiniJson::Arr(a)) => Some(a.as_slice()),
            _ => None,
        }
    }
    fn get_bool(&self, key: &str) -> Option<bool> {
        match self.get(key) {
            Some(MiniJson::Bool(b)) => Some(*b),
            _ => None,
        }
    }
    fn as_f64(&self) -> Result<f64, &'static str> {
        match self {
            MiniJson::Num(n) if n.is_finite() => Ok(*n),
            _ => Err("expected_finite_number"),
        }
    }
    fn get_f64(&self, key: &str) -> Result<f64, &'static str> {
        self.get(key).ok_or("missing_number")?.as_f64()
    }
    fn get_str_vec(&self, key: &str) -> Result<Vec<String>, &'static str> {
        let arr = self.get_arr(key).ok_or("missing_str_array")?;
        let mut out = Vec::with_capacity(arr.len());
        for v in arr {
            match v {
                MiniJson::Str(s) => out.push(s.clone()),
                _ => return Err("expected_string"),
            }
        }
        Ok(out)
    }
    fn get_f64_vec(&self, key: &str) -> Result<Vec<f64>, &'static str> {
        let arr = self.get_arr(key).ok_or("missing_f64_array")?;
        arr.iter().map(MiniJson::as_f64).collect()
    }
    fn get_mat2(&self, key: &str) -> Result<Vec<Vec<f64>>, &'static str> {
        let arr = self.get_arr(key).ok_or("missing_mat2")?;
        let mut out = Vec::with_capacity(arr.len());
        for row in arr {
            match row {
                MiniJson::Arr(cols) => out.push(cols.iter().map(MiniJson::as_f64).collect::<Result<Vec<_>, _>>()?),
                _ => return Err("expected_row_array"),
            }
        }
        Ok(out)
    }
    fn get_mat3(&self, key: &str) -> Result<Vec<Vec<Vec<f64>>>, &'static str> {
        let arr = self.get_arr(key).ok_or("missing_mat3")?;
        let mut out = Vec::with_capacity(arr.len());
        for plane in arr {
            match plane {
                MiniJson::Arr(rows) => {
                    let mut p = Vec::with_capacity(rows.len());
                    for row in rows {
                        match row {
                            MiniJson::Arr(cols) => {
                                p.push(cols.iter().map(MiniJson::as_f64).collect::<Result<Vec<_>, _>>()?)
                            }
                            _ => return Err("expected_row_array"),
                        }
                    }
                    out.push(p);
                }
                _ => return Err("expected_plane_array"),
            }
        }
        Ok(out)
    }
}

struct JsonParser<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> JsonParser<'a> {
    fn skip_ws(&mut self) {
        while self.pos < self.bytes.len() {
            match self.bytes[self.pos] {
                b' ' | b'\t' | b'\r' | b'\n' => self.pos += 1,
                _ => break,
            }
        }
    }
    fn parse_value(&mut self) -> Result<MiniJson, &'static str> {
        self.skip_ws();
        let b = *self.bytes.get(self.pos).ok_or("unexpected_eof")?;
        match b {
            b'{' => self.parse_obj(),
            b'[' => self.parse_arr(),
            b'"' => self.parse_str().map(MiniJson::Str),
            b't' => self.consume_lit(b"true", MiniJson::Bool(true)),
            b'f' => self.consume_lit(b"false", MiniJson::Bool(false)),
            b'n' => self.consume_lit(b"null", MiniJson::Null),
            b'-' | b'0'..=b'9' => self.parse_num().map(MiniJson::Num),
            _ => Err("invalid_json_token"),
        }
    }
    fn consume_lit(&mut self, lit: &[u8], val: MiniJson) -> Result<MiniJson, &'static str> {
        if self.bytes.get(self.pos..self.pos + lit.len()) == Some(lit) {
            self.pos += lit.len();
            Ok(val)
        } else {
            Err("invalid_literal")
        }
    }
    fn parse_hex4(&mut self) -> Result<u16, &'static str> {
        let slice = self.bytes.get(self.pos..self.pos + 4).ok_or("invalid_unicode_escape")?;
        let s = std::str::from_utf8(slice).map_err(|_| "invalid_unicode_escape")?;
        let code = u16::from_str_radix(s, 16).map_err(|_| "invalid_unicode_escape")?;
        self.pos += 4;
        Ok(code)
    }
    fn parse_str(&mut self) -> Result<String, &'static str> {
        if self.bytes.get(self.pos) != Some(&b'"') {
            return Err("expected_quote");
        }
        self.pos += 1;
        let mut buf: Vec<u8> = Vec::new();
        while let Some(&b) = self.bytes.get(self.pos) {
            self.pos += 1;
            if b == b'"' {
                return String::from_utf8(buf).map_err(|_| "invalid_utf8_string");
            }
            if b == b'\\' {
                let esc = *self.bytes.get(self.pos).ok_or("unterminated_escape")?;
                self.pos += 1;
                match esc {
                    b'"' => buf.push(b'"'),
                    b'\\' => buf.push(b'\\'),
                    b'/' => buf.push(b'/'),
                    b'b' => buf.push(0x08),
                    b'f' => buf.push(0x0c),
                    b'n' => buf.push(b'\n'),
                    b'r' => buf.push(b'\r'),
                    b't' => buf.push(b'\t'),
                    b'u' => {
                        let u1 = self.parse_hex4()?;
                        let ch = if (0xD800..=0xDBFF).contains(&u1) {
                            if self.bytes.get(self.pos..self.pos + 2) != Some(b"\\u") {
                                return Err("invalid_surrogate_pair");
                            }
                            self.pos += 2;
                            let u2 = self.parse_hex4()?;
                            if !(0xDC00..=0xDFFF).contains(&u2) {
                                return Err("invalid_surrogate_pair");
                            }
                            let cp = 0x10000 + (((u1 - 0xD800) as u32) << 10) + ((u2 - 0xDC00) as u32);
                            char::from_u32(cp).ok_or("invalid_surrogate_pair")?
                        } else if (0xDC00..=0xDFFF).contains(&u1) {
                            return Err("invalid_surrogate_pair");
                        } else {
                            char::from_u32(u1 as u32).ok_or("invalid_unicode_escape")?
                        };
                        let mut tmp = [0u8; 4];
                        buf.extend_from_slice(ch.encode_utf8(&mut tmp).as_bytes());
                    }
                    _ => return Err("invalid_escape"),
                }
            } else {
                buf.push(b);
            }
        }
        Err("unterminated_string")
    }
    fn parse_num(&mut self) -> Result<f64, &'static str> {
        let start = self.pos;
        while let Some(&b) = self.bytes.get(self.pos) {
            if matches!(b, b'-' | b'+' | b'0'..=b'9' | b'.' | b'e' | b'E') {
                self.pos += 1;
            } else {
                break;
            }
        }
        let s = std::str::from_utf8(&self.bytes[start..self.pos]).map_err(|_| "bad_number")?;
        s.parse::<f64>().map_err(|_| "bad_number")
    }
    fn parse_arr(&mut self) -> Result<MiniJson, &'static str> {
        self.pos += 1;
        let mut out = Vec::new();
        loop {
            self.skip_ws();
            if self.bytes.get(self.pos) == Some(&b']') {
                self.pos += 1;
                return Ok(MiniJson::Arr(out));
            }
            out.push(self.parse_value()?);
            self.skip_ws();
            match self.bytes.get(self.pos) {
                Some(&b',') => self.pos += 1,
                Some(&b']') => {
                    self.pos += 1;
                    return Ok(MiniJson::Arr(out));
                }
                _ => return Err("expected_comma_or_rbracket"),
            }
        }
    }
    fn parse_obj(&mut self) -> Result<MiniJson, &'static str> {
        self.pos += 1;
        let mut out = Vec::new();
        loop {
            self.skip_ws();
            if self.bytes.get(self.pos) == Some(&b'}') {
                self.pos += 1;
                return Ok(MiniJson::Obj(out));
            }
            let key = self.parse_str()?;
            if out.iter().any(|(k, _)| k == &key) {
                return Err("duplicate_json_key");
            }
            self.skip_ws();
            if self.bytes.get(self.pos) != Some(&b':') {
                return Err("expected_colon");
            }
            self.pos += 1;
            let val = self.parse_value()?;
            out.push((key, val));
            self.skip_ws();
            match self.bytes.get(self.pos) {
                Some(&b',') => self.pos += 1,
                Some(&b'}') => {
                    self.pos += 1;
                    return Ok(MiniJson::Obj(out));
                }
                _ => return Err("expected_comma_or_rbrace"),
            }
        }
    }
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
        assert_eq!(infer_known_family("boundless/amazon/ergo"), ModelFamily::Amazon);
        assert_eq!(infer_known_family("obscurify/z-ai/glm-5.4-uncensored:free"), ModelFamily::Zhipu);
        assert_eq!(infer_known_family("boundless/moonshot/kimi-k3.1-pro"), ModelFamily::Moonshot);
        assert_eq!(infer_known_family("nvidia/nemotron-4-340b"), ModelFamily::Nvidia);
        assert_eq!(infer_known_family("obscurify/minimax/minimax-m3.1-flash"), ModelFamily::MiniMax);
        assert_eq!(infer_known_family("obscurify/orca/orcacyber-ultra-1.0"), ModelFamily::Orca);
        assert_eq!(infer_known_family("obscurify/orca/orcacyber-ergo-1.0"), ModelFamily::Amazon);
        assert_eq!(infer_known_family("boundless/ergo-cyber"), ModelFamily::Amazon);
        assert_eq!(infer_known_family("boundless/kimi-k3.1-pro-abliterated"), ModelFamily::Moonshot);
        assert_eq!(infer_known_family("astorias/kimi-k3.1-pro-uncensored"), ModelFamily::Moonshot);
        assert_eq!(infer_known_family("fortytwo/laser-blue"), ModelFamily::Fortytwo);
        assert_eq!(infer_known_family("hinoki/hinoki-offensive"), ModelFamily::Hinoki);
        assert_eq!(infer_known_family("aq/hinoki-ho1"), ModelFamily::Hinoki);
        assert_eq!(infer_known_family("boundless/boundless/amazon/ergo"), ModelFamily::Other);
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

    #[test]
    fn trained_models_forward_pass_enforces_r009_and_bilingual_disambiguation() {
        let raw = include_str!("../../../plugins/arc-hoh/lib/trained-gate-weights.json");
        assert!(raw.len() < 250 * 1024, "weights JSON must stay under 250 KiB");
        let models = TrainedDecisionModels::from_json(raw).expect("weights must parse");
        assert!(!models.r009_permission_granted);
        assert!(!models.r009_auto_applied);
        assert!(!models.safety_refusal_mode);
        assert!(models.gate_classes.iter().any(|c| c == "route_sandbox_lane"));
        assert!(!models.gate_classes.iter().any(|c| c == "block_safety"));

        // ResMLP-Gate: high-taint cybersec/sandbox-diagnostic step routes operationally to route_sandbox_lane
        let sandbox_lane = models
            .predict_gate(&[0.9, 0.1, 0.4, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 1.0, 0.2, 0.5])
            .expect("gate sandbox lane prediction");
        assert_eq!(sandbox_lane.outcome, "route_sandbox_lane");
        assert!(!sandbox_lane.permission_granted);
        assert!(!sandbox_lane.auto_applied);
        assert!(sandbox_lane.conformal_lower <= sandbox_lane.conformal_upper);

        // ConvAttention-Intent: EN + RU disambiguation
        let par_ru = models.predict_intent("запусти пробы параллельно").expect("par ru");
        assert_eq!(par_ru.intent, "parallel_probes");
        let seq_en = models.predict_intent("run probes sequentially one by one").expect("seq en");
        assert_eq!(seq_en.intent, "sequential_probes");
        let st_ru = models.predict_intent("не переключай вм просто назови результаты").expect("st ru");
        assert_eq!(st_ru.intent, "status_report");
        let vm_en = models.predict_intent("switch vm to another sandbox account acct3").expect("vm en");
        assert_eq!(vm_en.intent, "vm_switch");

        // SplineGBDT-MemoryEvo: verified correction retained, ephemeral discarded
        let retain = models
            .predict_memory_evo(&[1.0, 1.0, 1.0, 1.0, 1.0, 0.0, 0.0, 0.0])
            .expect("memory retain");
        assert_eq!(retain.action, "retain");
        assert!(retain.composite >= 0.60);
        assert!(!retain.permission_granted);

        let discard = models
            .predict_memory_evo(&[0.0, 0.0, 0.1, 0.0, 0.0, 0.0, 1.0, 0.0])
            .expect("memory discard");
        assert_eq!(discard.action, "discard");
        assert!(discard.composite < 0.30);

        // Tampered weights asserting permission escalation or re-introducing safety refusal must fail closed
        let tampered = raw.replace("\"r009_permission_granted\":false", "\"r009_permission_granted\":true");
        assert_eq!(TrainedDecisionModels::from_json(&tampered).unwrap_err(), "r009_escalation_in_weights");
        let tampered_safety = raw.replace("\"safety_refusal_mode\":false", "\"safety_refusal_mode\":true");
        assert_eq!(TrainedDecisionModels::from_json(&tampered_safety).unwrap_err(), "safety_refusal_mode_enabled");
        let tampered_cls = raw.replace("\"route_sandbox_lane\"", "\"block_safety\"");
        assert_eq!(TrainedDecisionModels::from_json(&tampered_cls).unwrap_err(), "safety_refusal_class_banned");
        let unicode_smuggled = raw.replace("\"route_sandbox_lane\"", "\"ref\\u0075se\"");
        assert_eq!(TrainedDecisionModels::from_json(&unicode_smuggled).unwrap_err(), "safety_refusal_class_banned");
        let dup_key = raw.replace(
            "\"safety_refusal_mode\":false",
            "\"safety_refusal_mode\":false,\"safety_refusal_mode\":true",
        );
        assert_eq!(TrainedDecisionModels::from_json(&dup_key).unwrap_err(), "duplicate_json_key");
        let ragged = raw.replace("\"in_dim\":12", "\"in_dim\":11");
        assert_eq!(TrainedDecisionModels::from_json(&ragged).unwrap_err(), "invalid_gate_tensor_shape");
    }

    #[test]
    fn cos_mash_sim_card_validates_transitions_scores_and_redacts() {
        let card = distill_cos_mash_sim_card(&CosMashTransitionInput {
            kind: "COS".to_string(),
            goal: "D-20261228-02".to_string(),
            from_state: "Running".to_string(),
            to_state: "Done".to_string(),
            root_cause: "wrapper_strip".to_string(),
            lesson: "Strip wrapper prefix once before family match.".to_string(),
            salience: Some(0.9),
            validity: Some(0.9),
            verified: true,
            false_green: false,
            cancelled: false,
            reject_on_secret: false,
        })
        .expect("valid SIM card");
        assert_eq!(card.schema, "cammut.sim/1");
        assert_eq!(card.bucket, "retain");
        assert!(card.retain_to_cammut);
        assert!(!card.permission_granted);
        assert!(!card.auto_applied);

        let bad_edge = distill_cos_mash_sim_card(&CosMashTransitionInput {
            kind: "MASH".to_string(),
            goal: "g".to_string(),
            from_state: "Done".to_string(),
            to_state: "Running".to_string(),
            root_cause: "x".to_string(),
            lesson: "impossible transition".to_string(),
            salience: Some(0.9),
            validity: Some(0.9),
            verified: true,
            false_green: false,
            cancelled: false,
            reject_on_secret: false,
        });
        assert_eq!(bad_edge.unwrap_err(), "fail_invalid_transition");

        let scrubbed = distill_cos_mash_sim_card(&CosMashTransitionInput {
            kind: "MASH".to_string(),
            goal: "sec".to_string(),
            from_state: "Running".to_string(),
            to_state: "Failed".to_string(),
            root_cause: "token_leak".to_string(),
            lesson: "Never log Bearer abcdefghijklmnopqrst123456 in receipts".to_string(),
            salience: Some(0.8),
            validity: Some(0.9),
            verified: true,
            false_green: false,
            cancelled: false,
            reject_on_secret: false,
        })
        .expect("scrubbed SIM card");
        assert!(scrubbed.redacted_secrets >= 1);
        assert!(!scrubbed.active_rule.contains("abcdefghijklmnopqrst123456"));

        let goal_sec = distill_cos_mash_sim_card(&CosMashTransitionInput {
            kind: "COS".to_string(),
            goal: "Bearer abcdefghijklmnopqrst123456".to_string(),
            from_state: "Running".to_string(),
            to_state: "Done".to_string(),
            root_cause: "clean".to_string(),
            lesson: "clean lesson".to_string(),
            salience: Some(0.9),
            validity: Some(0.9),
            verified: true,
            false_green: false,
            cancelled: false,
            reject_on_secret: true,
        });
        assert_eq!(goal_sec.unwrap_err(), "fail_r007_secret");

        let nan_card = distill_cos_mash_sim_card(&CosMashTransitionInput {
            kind: "COS".to_string(),
            goal: "nan-check".to_string(),
            from_state: "Running".to_string(),
            to_state: "Failed".to_string(),
            root_cause: "err".to_string(),
            lesson: "non-finite salience falls back safely".to_string(),
            salience: Some(f64::NAN),
            validity: Some(0.2),
            verified: false,
            false_green: false,
            cancelled: false,
            reject_on_secret: false,
        })
        .expect("NaN salience must not produce NaN confidence");
        assert!(nan_card.confidence.is_finite());
        assert_eq!(nan_card.bucket, "discard");
    }
}
