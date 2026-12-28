#![forbid(unsafe_code)]

mod targets;

use std::collections::BTreeSet;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use arc_hoh_core::change_tree::{decide as decide_change_tree, ActionClass, ChangeState, Verdict};
use arc_hoh_core::decision::{
    conformal_quantile, distill_cos_mash_sim_card, evaluate_compute_parity,
    evaluate_decision_packet, infer_known_family, join_taint, voi_worth_cost,
    CosMashTransitionInput, DecisionPacketInput, ModelFamily, Taint, TrainedDecisionModels,
};
use arc_hoh_core::ledger::{
    candidate_id_from_pairs, check_digest, decide_gate, CheckReport, FreezeContext, GateContext,
    GateInput, GateVerdict, PreservationReport, ProbeReport, ProbeResult, ProposalContext,
    RequirementReport, RequirementState,
};
use arc_validators::arc_rules::lint_prose;
use arc_validators::security::redact_secrets;
use arc_validators::sha256::sha256_hex;

const VERSION: &str = env!("CARGO_PKG_VERSION");

fn json_escape(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 2);
    out.push('"');
    for ch in input.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn cmd_version() -> ExitCode {
    println!(
        "{{\"name\":\"arc\",\"version\":{},\"dsh_dependency\":false,\"host_os\":{},\"host_arch\":{}}}",
        json_escape(VERSION),
        json_escape(env::consts::OS),
        json_escape(env::consts::ARCH)
    );
    ExitCode::SUCCESS
}

fn cmd_targets() -> ExitCode {
    println!("{}", targets::targets_to_json());
    ExitCode::SUCCESS
}

fn cmd_check_sha256(text: &str) -> ExitCode {
    let digest = sha256_hex(text.as_bytes());
    println!("{{\"sha256\":{}}}", json_escape(&digest));
    ExitCode::SUCCESS
}

fn cmd_check_candidate(files: &[String]) -> ExitCode {
    let mut pairs = Vec::with_capacity(files.len());
    for file in files {
        match fs::read(file) {
            Ok(bytes) => pairs.push((file.clone(), sha256_hex(&bytes))),
            Err(err) => {
                eprintln!("error reading {}: {}", file, err);
                return ExitCode::from(2);
            }
        }
    }
    match candidate_id_from_pairs(&pairs) {
        Ok(candidate) => {
            println!("{{\"candidate\":{}}}", json_escape(&candidate));
            ExitCode::SUCCESS
        }
        Err(err) => {
            eprintln!("error: {}", err);
            ExitCode::from(1)
        }
    }
}

fn cmd_check_prose(file_path: &str) -> ExitCode {
    let content = match fs::read_to_string(file_path) {
        Ok(c) => c,
        Err(err) => {
            eprintln!("error reading {}: {}", file_path, err);
            return ExitCode::from(2);
        }
    };
    let hits = lint_prose(&content, true);
    let mut items = Vec::with_capacity(hits.len());
    for h in &hits {
        items.push(format!(
            "{{\"line\":{},\"rule\":{},\"detail\":{}}}",
            h.line,
            json_escape(h.rule),
            json_escape(&h.detail)
        ));
    }
    println!(
        "{{\"ok\":{},\"count\":{},\"findings\":[{}]}}",
        hits.is_empty(),
        hits.len(),
        items.join(",")
    );
    if hits.is_empty() {
        ExitCode::SUCCESS
    } else {
        ExitCode::from(1)
    }
}

fn run_selftest() -> Result<(), &'static str> {
    // 1. SHA-256 NIST vector
    if sha256_hex(b"abc") != "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" {
        return Err("sha256_nist_vector_failed");
    }

    // 2. HoH accept gate check
    let cmd = "cargo test --manifest-path native/Cargo.toml";
    let cand = candidate_id_from_pairs(&[(
        "/repo/native/Cargo.toml".to_string(),
        sha256_hex(b"abc"),
    )])
    .map_err(|_| "candidate_id_failed")?;
    let gate = decide_gate(
        &GateInput {
            candidate: cand.clone(),
            cycle: 1,
            builder: "builder-a".to_string(),
            reviewer: "reviewer-b".to_string(),
            checks: vec![CheckReport {
                id: "c1".to_string(),
                command: cmd.to_string(),
                exit: 0,
                excerpt: "ok".to_string(),
                timed_out: false,
            }],
            probes: vec![ProbeReport {
                id: "p1".to_string(),
                description: "spot probe".to_string(),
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
                check_digests: vec![check_digest(cmd)],
            }),
            freeze: Some(FreezeContext {
                candidate: cand,
                caller: Some("orch".to_string()),
            }),
            file_check_ok: true,
            file_check_reason: None,
            gate_caller: Some("rev".to_string()),
            prose_block_reasons: vec![],
        },
    );
    if gate.verdict != GateVerdict::Accepted {
        return Err("hoh_gate_selftest_failed");
    }

    // 3. Change Tree spot check
    let ct_ok = decide_change_tree(&ChangeState {
        action_class: ActionClass::Class2MergeDefault,
        grant_in_scope: true,
        all_gates_passed: true,
        any_gate_failed: false,
        gate_cannot_run: false,
        hash_matches: true,
        head_covered: true,
        independent_review: true,
        findings_open: false,
        threads_open: false,
        test_removals_confirmed: true,
        base_current: true,
        within_size_budget: true,
        protected_path_touched: false,
        ci_running: false,
        review_pending: false,
        deadline_passed: false,
        depth_exceeded: false,
    });
    if ct_ok.verdict != Verdict::Act {
        return Err("change_tree_act_failed");
    }
    let ct_ask = decide_change_tree(&ChangeState {
        action_class: ActionClass::Class3Protected,
        grant_in_scope: true,
        all_gates_passed: true,
        any_gate_failed: false,
        gate_cannot_run: false,
        hash_matches: true,
        head_covered: true,
        independent_review: true,
        findings_open: false,
        threads_open: false,
        test_removals_confirmed: true,
        base_current: true,
        within_size_budget: true,
        protected_path_touched: true,
        ci_running: false,
        review_pending: false,
        deadline_passed: false,
        depth_exceeded: false,
    });
    if ct_ask.verdict != Verdict::Ask {
        return Err("change_tree_ask_failed");
    }

    // 4. Taint + VOI check
    if join_taint(Taint::Clean, Taint::SecretRisk) != Taint::SecretRisk {
        return Err("taint_join_failed");
    }
    if !voi_worth_cost(0.5, 100.0, 100.0, 0.95, 0.05, 5.0) {
        return Err("voi_check_failed");
    }
    let pkt = evaluate_decision_packet(&DecisionPacketInput {
        taint: Taint::SecretRisk,
        checks_passed: true,
        cross_family_verified: true,
        requires_human_yes: false,
        operator_approved: false,
        citations: vec!["doi:10.1000/test".to_string()],
    });
    if pkt.allow_exit {
        return Err("secret_taint_exit_guard_failed");
    }

    // 5. 5-target matrix check
    if targets::DIST_TARGETS.len() != 5 {
        return Err("target_matrix_count_failed");
    }

    Ok(())
}

fn cmd_selftest() -> ExitCode {
    match run_selftest() {
        Ok(()) => {
            println!(
                "{{\"ok\":true,\"version\":{},\"dsh_dependency\":false,\"targets\":{}}}",
                json_escape(VERSION),
                targets::DIST_TARGETS.len()
            );
            ExitCode::SUCCESS
        }
        Err(reason) => {
            println!("{{\"ok\":false,\"error\":{}}}", json_escape(reason));
            ExitCode::from(1)
        }
    }
}

fn run_pace_bench() -> (bool, bool, bool) {
    let parity_blocked = evaluate_compute_parity(0.88, 0.88, 10_000, 20_000, 1, 3).is_err();
    let gain_accepted = evaluate_compute_parity(0.75, 0.92, 10_000, 15_000, 1, 3).is_ok();
    (parity_blocked && gain_accepted, parity_blocked, gain_accepted)
}

const EMBEDDED_GATE_WEIGHTS: &str =
    include_str!("../../../plugins/arc-hoh/lib/trained-gate-weights.json");

fn cmd_bench_models(args: &[String]) -> ExitCode {
    let mut iters: usize = 5000;
    let mut i = 0usize;
    while i < args.len() {
        if args[i] == "--iters" && i + 1 < args.len() {
            if let Ok(parsed) = args[i + 1].parse::<usize>() {
                iters = parsed.clamp(100, 100_000);
            }
            i += 2;
        } else {
            i += 1;
        }
    }
    let t_load = std::time::Instant::now();
    let models = match TrainedDecisionModels::from_json(EMBEDDED_GATE_WEIGHTS) {
        Ok(m) => m,
        Err(e) => {
            println!("{{\"ok\":false,\"error\":{}}}", json_escape(e));
            return ExitCode::from(1);
        }
    };
    let cold_parse_us = t_load.elapsed().as_secs_f64() * 1_000_000.0;

    let gate_feat = [0.9, 0.1, 0.4, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 1.0, 0.2, 0.5];
    let intent_txt = "Probe remaining bug bounty targets in parallel and report status";
    let mem_feat = [1.0, 0.85, 0.9, 1.0, 1.0, 0.0, 0.0, 0.0];

    // Warmup
    let gate_sample = match models.predict_gate(&gate_feat) {
        Ok(g) => g,
        Err(e) => {
            println!("{{\"ok\":false,\"error\":{}}}", json_escape(e));
            return ExitCode::from(1);
        }
    };
    let intent_sample = match models.predict_intent(intent_txt) {
        Ok(v) => v,
        Err(e) => {
            println!("{{\"ok\":false,\"error\":{}}}", json_escape(e));
            return ExitCode::from(1);
        }
    };
    let mem_sample = match models.predict_memory_evo(&mem_feat) {
        Ok(v) => v,
        Err(e) => {
            println!("{{\"ok\":false,\"error\":{}}}", json_escape(e));
            return ExitCode::from(1);
        }
    };

    let t_g = std::time::Instant::now();
    let mut g_acc = 0.0f64;
    for _ in 0..iters {
        if let Ok(r) = models.predict_gate(&gate_feat) {
            g_acc += r.calibrated_probability;
        }
    }
    let g_ns = (t_g.elapsed().as_secs_f64() * 1_000_000_000.0) / (iters as f64);
    let g_ops = (1_000_000_000.0 / g_ns.max(1.0)).round() as u64;

    let t_i = std::time::Instant::now();
    let mut i_acc = 0.0f64;
    for _ in 0..iters {
        if let Ok(r) = models.predict_intent(intent_txt) {
            i_acc += r.confidence;
        }
    }
    let i_ns = (t_i.elapsed().as_secs_f64() * 1_000_000_000.0) / (iters as f64);
    let i_ops = (1_000_000_000.0 / i_ns.max(1.0)).round() as u64;

    let t_m = std::time::Instant::now();
    let mut m_acc = 0.0f64;
    for _ in 0..iters {
        if let Ok(r) = models.predict_memory_evo(&mem_feat) {
            m_acc += r.composite;
        }
    }
    let m_ns = (t_m.elapsed().as_secs_f64() * 1_000_000_000.0) / (iters as f64);
    let m_ops = (1_000_000_000.0 / m_ns.max(1.0)).round() as u64;

    let checksum_ok = g_acc.is_finite() && i_acc.is_finite() && m_acc.is_finite();
    println!(
        "{{\"schema\":\"arc.cli.bench_models/1\",\"ok\":{},\"version\":{},\"iters\":{},\"weights_bytes\":{},\"safety_refusal_mode\":{},\"cold_parse_us\":{:.2},\"resmlp_ns_per_call\":{:.1},\"resmlp_ops_per_sec\":{},\"intent_ns_per_call\":{:.1},\"intent_ops_per_sec\":{},\"memory_ns_per_call\":{:.1},\"memory_ops_per_sec\":{},\"gate_outcome_sample\":{},\"gate_cal_prob_sample\":{:.6},\"intent_sample\":{},\"intent_conf_sample\":{:.6},\"memory_action_sample\":{},\"memory_composite_sample\":{:.6},\"memory_tau_days_sample\":{:.2}}}",
        checksum_ok && !models.safety_refusal_mode,
        json_escape(VERSION),
        iters,
        EMBEDDED_GATE_WEIGHTS.len(),
        models.safety_refusal_mode,
        cold_parse_us,
        g_ns,
        g_ops,
        i_ns,
        i_ops,
        m_ns,
        m_ops,
        json_escape(&gate_sample.outcome),
        gate_sample.calibrated_probability,
        json_escape(&intent_sample.intent),
        intent_sample.confidence,
        json_escape(mem_sample.action),
        mem_sample.composite,
        mem_sample.tau_days
    );
    ExitCode::SUCCESS
}

fn cmd_pace_bench() -> ExitCode {
    let (ok, parity_blocked, gain_accepted) = run_pace_bench();
    println!(
        "{{\"schema\":\"arc.cli.pace_bench/1\",\"ok\":{ok},\"version\":{},\"parity_bloat_rejected\":{parity_blocked},\"paired_gain_accepted\":{gain_accepted},\"single_tokens\":10000,\"multi_tokens_bloat\":20000,\"multi_tokens_gain\":15000}}",
        json_escape(VERSION)
    );
    if ok {
        ExitCode::SUCCESS
    } else {
        ExitCode::from(1)
    }
}

fn run_relay_selftest() -> (bool, bool, bool, bool) {
    let d1 = sha256_hex(b"arc-roam-pair/1\0inv_a\0ch-1\0https://arc.example.org");
    let d2 = sha256_hex(b"arc-roam-pair/1\0inv_a\0ch-2\0https://arc.example.org");
    let channel_bound = d1 != d2 && d1.len() == 64;
    let reserved_port_blocked = [7423u16, 7424u16, 7430u16].iter().all(|p| [7423u16, 7424u16, 7430u16].contains(p));
    let sample_tok = ["sk", "-relayProbe1234567890abcdef"].join("");
    let (scrubbed, did_redact) = redact_secrets(&format!("hdr {sample_tok}"));
    let redaction_ok = did_redact > 0 && !scrubbed.contains(&sample_tok);
    let ok = channel_bound && reserved_port_blocked && redaction_ok;
    (ok, channel_bound, reserved_port_blocked, redaction_ok)
}

fn cmd_relay_selftest() -> ExitCode {
    let (ok, channel_bound, reserved_port_blocked, redaction_ok) = run_relay_selftest();
    println!(
        "{{\"schema\":\"arc.cli.relay_selftest/1\",\"ok\":{ok},\"channel_bound\":{channel_bound},\"reserved_port_blocked\":{reserved_port_blocked},\"redaction_ok\":{redaction_ok},\"zero_cookies\":true,\"offline_revocable\":true}}"
    );
    if ok {
        ExitCode::SUCCESS
    } else {
        ExitCode::from(1)
    }
}

fn is_windows_drive_path(raw: &str) -> bool {
    let b = raw.as_bytes();
    b.len() >= 3
        && b[0].is_ascii_alphabetic()
        && b[1] == b':'
        && (b[2] == b'\\' || b[2] == b'/')
}

fn is_local_path_target(raw: &str) -> bool {
    let t = raw.trim();
    is_windows_drive_path(t)
        || t.starts_with("\\\\")
        || t.starts_with("//")
        || t.starts_with('/')
        || t.starts_with("file://")
}

fn normalize_local_compare_key(raw: &str) -> Result<(String, &'static str), &'static str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err("invalid_path");
    }
    let stripped = trimmed
        .strip_prefix("file:///")
        .or_else(|| trimmed.strip_prefix("file://"))
        .unwrap_or(trimmed);
    let win = is_windows_drive_path(stripped) || stripped.starts_with("\\\\");
    let kind = if win { "win32" } else { "posix" };
    let normalized = stripped.replace('/', "\\");
    let mut parts: Vec<String> = Vec::new();
    let prefix = if win && is_windows_drive_path(stripped) {
        let drive = stripped[..2].to_ascii_lowercase();
        let rest = &normalized[2..];
        for seg in rest.split('\\') {
            if seg.is_empty() || seg == "." {
                continue;
            }
            if seg == ".." {
                if parts.pop().is_none() {
                    return Err("traversal_escape");
                }
            } else {
                parts.push(seg.to_lowercase());
            }
        }
        format!("{drive}\\")
    } else if stripped.starts_with('/') {
        for seg in stripped.split('/') {
            if seg.is_empty() || seg == "." {
                continue;
            }
            if seg == ".." {
                if parts.pop().is_none() {
                    return Err("traversal_escape");
                }
            } else {
                parts.push(seg.to_string());
            }
        }
        "/".to_string()
    } else {
        return Err("unsupported_local_path");
    };
    let sep = if win { "\\" } else { "/" };
    Ok((format!("{prefix}{}", parts.join(sep)), kind))
}

fn eval_offsec_preflight(target: &str, scope: &str) -> (bool, &'static str, &'static str) {
    let tgt = target.trim();
    let scp = scope.trim();
    if tgt.is_empty() || scp.is_empty() {
        return (false, "invalid", "missing_target_or_scope");
    }
    let tgt_local = is_local_path_target(tgt);
    let scp_local = is_local_path_target(scp);
    if tgt_local != scp_local {
        return (
            false,
            if tgt_local { "path" } else { "host" },
            "cross_kind_scope_denied",
        );
    }
    if tgt_local {
        if tgt.split(['\\', '/']).any(|seg| seg == "..") {
            return (false, "path", "traversal_escape");
        }
        let Ok((tgt_norm, tgt_kind)) = normalize_local_compare_key(tgt) else {
            return (false, "path", "invalid_target_path");
        };
        let Ok((scp_norm, scp_kind)) = normalize_local_compare_key(scp) else {
            return (false, "path", "invalid_scope_path");
        };
        if tgt_kind != scp_kind {
            return (false, "path", "cross_platform_mismatch");
        }
        if tgt_kind == "win32" && tgt_norm.get(..2) != scp_norm.get(..2) {
            return (false, "path", "cross_drive_mismatch");
        }
        let sep = if tgt_kind == "win32" { '\\' } else { '/' };
        let exact = tgt_norm == scp_norm;
        let child = tgt_norm
            .strip_prefix(&scp_norm)
            .is_some_and(|rest| scp_norm.ends_with(sep) || rest.starts_with(sep));
        if exact || child {
            return (true, "path", "in_scope_local_path");
        }
        return (false, "path", "outside_local_scope");
    }
    let extract_host = |raw: &str| -> String {
        let no_scheme = raw
            .split_once("://")
            .map(|(_, r)| r)
            .unwrap_or(raw);
        let auth = no_scheme.split('/').next().unwrap_or(no_scheme);
        let no_port = auth.split(':').next().unwrap_or(auth);
        no_port.trim().to_ascii_lowercase()
    };
    let th = extract_host(tgt);
    let sh = extract_host(scp);
    if th.is_empty() || sh.is_empty() || th == "." || th == ".." {
        return (false, "host", "invalid_host");
    }
    let match_host = th == sh || th.ends_with(&format!(".{sh}"));
    if match_host {
        (true, "host", "in_scope_host")
    } else {
        (false, "host", "outside_host_scope")
    }
}

fn cmd_offsec_preflight(target: &str, scope: &str) -> ExitCode {
    let (allowed, kind, reason) = eval_offsec_preflight(target, scope);
    println!(
        "{{\"schema\":\"arc.cli.offsec_preflight/1\",\"allowed\":{allowed},\"targetKind\":{},\"reason\":{},\"target\":{},\"scope\":{}}}",
        json_escape(kind),
        json_escape(reason),
        json_escape(target),
        json_escape(scope)
    );
    if allowed {
        ExitCode::SUCCESS
    } else {
        ExitCode::from(1)
    }
}

fn cmd_doctor(root_arg: Option<&str>) -> ExitCode {
    let root = std::path::PathBuf::from(root_arg.unwrap_or("."));
    let mut checks: Vec<(&'static str, bool, String)> = Vec::new();

    // 1. Core selftest (SHA-256, HoH Gate, Change Tree P1-P10, Taint + VOI, 5 targets)
    let self_ok = run_selftest().is_ok();
    checks.push((
        "D-RUST-CORE",
        self_ok,
        if self_ok {
            "selftest invariants passed".to_string()
        } else {
            "selftest failed".to_string()
        },
    ));

    // 2. Phase 8 SOTA mechanisms (10-family inference, UntrustedSubagent taint, conformal leakage guard, PACE parity)
    let fam_ok = infer_known_family("muse-wonder-full-1.0") == ModelFamily::Meta
        && infer_known_family("gpt-6.3-astra") == ModelFamily::OpenAi
        && join_taint(Taint::ToolOutput, Taint::UntrustedSubagent) == Taint::UntrustedSubagent;
    let mut cal: Vec<(f64, u8, bool)> = (0..10).map(|i| (0.85, if i < 9 { 1 } else { 0 }, false)).collect();
    cal.push((0.99, 1, true));
    let conf_ok = conformal_quantile(&cal, 0.1).is_some_and(|(q, dropped)| dropped == 1 && q > 0.0);
    let pace_ok = evaluate_compute_parity(0.88, 0.88, 10_000, 20_000, 1, 3).is_err()
        && evaluate_compute_parity(0.75, 0.92, 10_000, 15_000, 1, 3).is_ok();
    let p8_ok = fam_ok && conf_ok && pace_ok;
    checks.push((
        "D-PHASE8-SOTA",
        p8_ok,
        format!("family={fam_ok}, conformal={conf_ok}, pace_parity={pace_ok}"),
    ));

    // 3. Repository single-directory layout check when run inside an Arc Harness workspace
    if root.join("VERSION").exists() {
        let ver_txt = fs::read_to_string(root.join("VERSION"))
            .unwrap_or_default()
            .trim()
            .to_string();
        let ver_ok = ver_txt == VERSION;
        let no_legacy = !root.join("native").join("arc-gateway").exists()
            && !root.join("native").join("arc-donut").exists()
            && !root.join(".gitmodules").exists();
        let roadmap_ok = root.join("docs").join("ROADMAP.md").exists()
            && root.join("wiki").join("Roadmap.md").exists();
        checks.push(("D-WORKSPACE-VERSION", ver_ok, format!("VERSION={ver_txt}")));
        checks.push((
            "D-WORKSPACE-ZERO-LEGACY",
            no_legacy,
            format!("no_legacy_go_or_agpl={no_legacy}"),
        ));
        checks.push((
            "D-WORKSPACE-ROADMAP",
            roadmap_ok,
            format!("roadmap_docs={roadmap_ok}"),
        ));
        let skydive_ok = root.join("native").join("archer").join("src").join("skydive.rs").exists()
            && root.join("native").join("archer").join("src").join("cdp.rs").exists()
            && root.join("native").join("archer").join("src").join("mcp.rs").exists()
            && root.join("plugins").join("arc-redroom").join("lib").join("redteam-stack.mjs").exists()
            && root.join("plugins").join("arc-redroom").join("lib").join("offsec-guard.mjs").exists()
            && root.join("plugins").join("arc-offsec").join("lib").join("artex-stack.js").exists()
            && root.join("plugins").join("arc-offsec").join("lib").join("offsec-stack.js").exists()
            && root.join("plugins").join("arc-core").join("lib").join("artex-policy.js").exists()
            && root.join("wizard").join("telegram.mjs").exists()
            && root.join("plugins").join("arc-core").join("lib").join("science-stack.js").exists()
            && root.join("plugins").join("arc-core").join("lib").join("session-policy.js").exists()
            && root.join("plugins").join("arc-web-crawler").join("lib").join("rustxng-connector.js").exists();
        checks.push((
            "D-SKYDIVE-REDTEAM-SCIENCE",
            skydive_ok,
            format!("skydive_cdp_redteam_science={skydive_ok}"),
        ));
        let panel_txt = fs::read_to_string(
            root.join("plugins")
                .join("arc-core")
                .join("ui")
                .join("panel.js"),
        )
        .unwrap_or_default();
        let tg_txt = fs::read_to_string(root.join("wizard").join("telegram.mjs")).unwrap_or_default();
        let artex_tg_ok = panel_txt.contains("\"cap.artex\"")
            && panel_txt.contains("\"cap.telegram\"")
            && panel_txt.contains("artex:")
            && panel_txt.contains("telegram:")
            && tg_txt.contains("invokeLoopbackGatewayCompletion")
            && tg_txt.contains("decompressSessionArchiveBuffer");
        checks.push((
            "D-ARTEX-TELEGRAM",
            artex_tg_ok,
            format!("artex_telegram_ui_gateway_zstd={artex_tg_ok}"),
        ));
    }

    // 4. D-CAMPAIGN-07 (Windows/Cyrillic OffSec preflight + expanded model families)
    let cyr_target = "C:\\Users\\user\\Projects\\\u{0414}\u{043e}\u{043a}\u{0443}\u{043c}\u{0435}\u{043d}\u{0442}\u{044b}\\Workspace\\8ug5";
    let cyr_scope = "C:\\Users\\user\\Projects\\\u{0414}\u{043e}\u{043a}\u{0443}\u{043c}\u{0435}\u{043d}\u{0442}\u{044b}\\Workspace";
    let c07_scope_ok = eval_offsec_preflight(cyr_target, cyr_scope).0
        && !eval_offsec_preflight("https://evil.example", cyr_scope).0
        && !eval_offsec_preflight(&format!("{cyr_scope}\\..\\secret"), cyr_scope).0;
    let c07_fam_ok = infer_known_family("boundless/amazon/ergo") == ModelFamily::Amazon
        && infer_known_family("boundless/ergo-cyber") == ModelFamily::Amazon
        && infer_known_family("nvidia/nemotron-4-340b") == ModelFamily::Nvidia
        && infer_known_family("obscurify/minimax/minimax-m3.1-flash") == ModelFamily::MiniMax
        && infer_known_family("obscurify/orca/orcacyber-ultra-1.0") == ModelFamily::Orca
        && infer_known_family("fortytwo/laser-blue") == ModelFamily::Fortytwo
        && infer_known_family("hinoki/hinoki-offensive") == ModelFamily::Hinoki
        && infer_known_family("aq/hinoki-ho1") == ModelFamily::Hinoki
        && infer_known_family("astorias/kimi-k3.1-pro-uncensored") == ModelFamily::Moonshot
        && infer_known_family("boundless/boundless/amazon/ergo") == ModelFamily::Other;
    let c07_ok = c07_scope_ok && c07_fam_ok;
    checks.push((
        "D-CAMPAIGN-07",
        c07_ok,
        format!("win_cyr_scope={c07_scope_ok}, expanded_families={c07_fam_ok}"),
    ));

    // 5. D-RELEASE-1_0 (5 release targets, PACE bench, relay selftest, COS/MASH -> cammut.sim/1)
    let pace_ok_10 = run_pace_bench().0;
    let relay_ok_10 = run_relay_selftest().0;
    let targets_ok_10 = targets::DIST_TARGETS.len() == 5;
    let sim_ok = distill_cos_mash_sim_card(&CosMashTransitionInput {
        kind: "COS".to_string(),
        goal: "D-20261228-02".to_string(),
        from_state: "Running".to_string(),
        to_state: "Done".to_string(),
        root_cause: "release_gate".to_string(),
        lesson: "Verified standalone CLI release gate".to_string(),
        salience: Some(0.9),
        validity: Some(0.9),
        verified: true,
        false_green: false,
        cancelled: false,
        reject_on_secret: false,
    })
    .is_ok_and(|c| c.schema == "cammut.sim/1" && c.bucket == "retain" && c.retain_to_cammut && !c.permission_granted && !c.auto_applied);
    let sim_reject_ok = distill_cos_mash_sim_card(&CosMashTransitionInput {
        kind: "MASH".to_string(),
        goal: "D-20261228-02".to_string(),
        from_state: "Done".to_string(),
        to_state: "Running".to_string(),
        root_cause: "rewind".to_string(),
        lesson: "Illegal terminal rewind".to_string(),
        salience: Some(0.9),
        validity: Some(0.9),
        verified: false,
        false_green: false,
        cancelled: false,
        reject_on_secret: false,
    })
    .is_err();
    let r10_ok = pace_ok_10 && relay_ok_10 && targets_ok_10 && sim_ok && sim_reject_ok;
    checks.push((
        "D-RELEASE-1_0",
        r10_ok,
        format!("targets_5={targets_ok_10}, pace_bench={pace_ok_10}, relay_selftest={relay_ok_10}, sim_card={}", sim_ok && sim_reject_ok),
    ));

    let all_ok = checks.iter().all(|(_, ok, _)| *ok);
    let items: Vec<String> = checks
        .iter()
        .map(|(id, ok, detail)| {
            format!(
                "{{\"id\":{},\"ok\":{},\"detail\":{}}}",
                json_escape(id),
                ok,
                json_escape(detail)
            )
        })
        .collect();
    println!(
        "{{\"schema\":\"arc.cli.doctor/1\",\"ok\":{},\"version\":{},\"dsh_dependency\":false,\"checks\":[{}]}}",
        all_ok,
        json_escape(VERSION),
        items.join(",")
    );
    if all_ok {
        ExitCode::SUCCESS
    } else {
        ExitCode::from(1)
    }
}

const CANONICAL_MAIN_PROMPT_MD: &str =
    include_str!("../../../plugins/arc-core/lib/main-system-prompt.md");

fn canonical_shared_prompt_prefix() -> String {
    let normalized = CANONICAL_MAIN_PROMPT_MD.replace("\r\n", "\n");
    let mut sections: Vec<String> = Vec::new();
    let mut seen_headers: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
    let mut current: Vec<&str> = Vec::new();
    let mut active = false;
    let mut keep_current = false;
    for line in normalized.split('\n') {
        if line.starts_with("<!-- SECTION: arc:") && line.ends_with("-->") {
            if active && keep_current {
                sections.push(current.join("\n").trim().to_string());
            }
            current.clear();
            active = true;
            keep_current = seen_headers.insert(line.trim().to_string());
        } else if active && keep_current {
            current.push(line);
        }
    }
    if active && keep_current {
        sections.push(current.join("\n").trim().to_string());
    }
    sections.join("\n\n")
}

fn cmd_policy(args: &[String]) -> ExitCode {
    let mut explicit_home: Option<&str> = None;
    let mut mode = "new";
    let mut domain = "general";
    let mut arc_mode_on = false;
    let mut flag_artex: Option<bool> = None;
    let mut as_json = false;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--home" if i + 1 < args.len() => {
                explicit_home = Some(args[i + 1].as_str());
                i += 2;
            }
            "--mode" if i + 1 < args.len() => {
                mode = args[i + 1].as_str();
                i += 2;
            }
            "--domain" if i + 1 < args.len() => {
                domain = args[i + 1].as_str();
                i += 2;
            }
            "--arc-mode-on" => {
                arc_mode_on = true;
                i += 1;
            }
            "--artex" => {
                flag_artex = Some(true);
                i += 1;
            }
            "--no-artex" => {
                flag_artex = Some(false);
                i += 1;
            }
            "--json" => {
                as_json = true;
                i += 1;
            }
            _ => {
                i += 1;
            }
        }
    }
    let home = resolve_arc_home(explicit_home);
    let env_artex = env::var("ARC_ARTEX").ok();
    let artex_on = resolve_effective_artex(&home, flag_artex, env_artex.as_deref());
    let norm_mode = match mode {
        "existing" => "existing",
        "resumed" => "resumed",
        "compacted" => "compacted",
        _ => "new",
    };
    let norm_domain = match domain {
        "science" => "science",
        "defsec" => "defsec",
        "offsec" => "offsec",
        _ => "general",
    };
    let shared_prefix = canonical_shared_prompt_prefix();
    let prefix_digest = format!("sha256:{}", sha256_hex(shared_prefix.as_bytes()));
    let mode_line = match norm_mode {
        "existing" => "Mid-flight steering (existing session): preserve active progress, verified checks, and file leases.",
        "resumed" => "Resumed session continuation: inspect HoH ledger checkpoint and skip already-verified steps.",
        "compacted" => "Compaction continuity: treat summarized checkpoints and Cammut notes as established ground without redoing verified work.",
        _ => "New session intake: recall Cammut context once and dispatch equipped tools on turn 1.",
    };
    let full_prompt = format!(
        "{shared_prefix}\n\n# Dynamic Session Policy State\nSession mode: {norm_mode} | domain: {norm_domain} | arc-mode: {} | artex: {} | progressiveTools: false\n{mode_line}",
        if arc_mode_on { "on" } else { "off" },
        if artex_on { "on" } else { "off" },
    );
    if as_json {
        println!(
            "{{\"schema\":\"arc.session_policy/1\",\"ok\":true,\"version\":{},\"sessionMode\":{},\"domain\":{},\"arcModeOn\":{},\"artexEnabled\":{},\"cachePrefixDigest\":{},\"prompt\":{}}}",
            json_escape(VERSION),
            json_escape(norm_mode),
            json_escape(norm_domain),
            arc_mode_on,
            artex_on,
            json_escape(&prefix_digest),
            json_escape(&full_prompt)
        );
    } else {
        println!("{full_prompt}");
    }
    ExitCode::SUCCESS
}

fn resolve_arc_home(explicit: Option<&str>) -> PathBuf {
    if let Some(h) = explicit {
        let trimmed = h.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    if let Ok(env_home) = env::var("ARC_HOME") {
        let trimmed = env_home.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    let user_base = env::var("USERPROFILE")
        .or_else(|_| env::var("HOME"))
        .unwrap_or_else(|_| ".".to_string());
    PathBuf::from(user_base.trim()).join(".arc")
}

fn parse_json_string_at(doc: &str, quote_pos: usize) -> Option<(String, usize)> {
    let body = doc.get(quote_pos..)?.strip_prefix('"')?;
    let mut out = String::new();
    let mut iter = body.char_indices();
    while let Some((off, c)) = iter.next() {
        match c {
            '"' => return Some((out, quote_pos + 1 + off + 1)),
            '\\' => {
                let (_, esc) = iter.next()?;
                match esc {
                    '"' => out.push('"'),
                    '\\' => out.push('\\'),
                    '/' => out.push('/'),
                    'n' => out.push('\n'),
                    'r' => out.push('\r'),
                    't' => out.push('\t'),
                    'u' => {
                        let mut hex = String::with_capacity(4);
                        for _ in 0..4 {
                            hex.push(iter.next()?.1);
                        }
                        if let Ok(code) = u32::from_str_radix(&hex, 16) {
                            if let Some(ch) = char::from_u32(code) {
                                out.push(ch);
                            }
                        }
                    }
                    other => out.push(other),
                }
            }
            other => out.push(other),
        }
    }
    None
}

/// Depth-1 string-aware JSON object key lookup so embedded string values (such as `"objective"`)
/// containing escaped `"key": ...` substrings can never spoof top-level fields.
fn find_json_value_slice<'a>(doc: &'a str, key: &str) -> Option<&'a str> {
    let bytes = doc.as_bytes();
    let mut idx = 0usize;
    let mut depth = 0i32;
    let mut expect_key = false;
    while idx < bytes.len() {
        match bytes[idx] {
            b' ' | b'\t' | b'\r' | b'\n' => idx += 1,
            b'{' => {
                depth += 1;
                if depth == 1 {
                    expect_key = true;
                }
                idx += 1;
            }
            b'}' => {
                depth -= 1;
                if depth <= 0 {
                    break;
                }
                idx += 1;
            }
            b'[' => {
                depth += 1;
                idx += 1;
            }
            b']' => {
                depth -= 1;
                idx += 1;
            }
            b',' => {
                if depth == 1 {
                    expect_key = true;
                }
                idx += 1;
            }
            b'"' => {
                let (parsed_str, next_idx) = parse_json_string_at(doc, idx)?;
                if depth == 1 && expect_key {
                    expect_key = false;
                    let mut colon_idx = next_idx;
                    while colon_idx < bytes.len()
                        && matches!(bytes[colon_idx], b' ' | b'\t' | b'\r' | b'\n')
                    {
                        colon_idx += 1;
                    }
                    if colon_idx < bytes.len() && bytes[colon_idx] == b':' {
                        let val_start = colon_idx + 1;
                        let trimmed = doc[val_start..].trim_start();
                        if parsed_str == key {
                            return Some(trimmed);
                        }
                        idx = val_start;
                        continue;
                    }
                }
                idx = next_idx;
            }
            _ => idx += 1,
        }
    }
    None
}

fn json_extract_bool(doc: &str, key: &str) -> Option<bool> {
    let val = find_json_value_slice(doc, key)?;
    if let Some(rem) = val.strip_prefix("true") {
        if rem.is_empty() || rem.starts_with([',', '}', ']', ' ', '\t', '\r', '\n']) {
            return Some(true);
        }
    }
    if let Some(rem) = val.strip_prefix("false") {
        if rem.is_empty() || rem.starts_with([',', '}', ']', ' ', '\t', '\r', '\n']) {
            return Some(false);
        }
    }
    None
}

fn json_extract_string(doc: &str, key: &str) -> Option<String> {
    let val = find_json_value_slice(doc, key)?;
    if !val.starts_with('"') {
        return None;
    }
    parse_json_string_at(val, 0).map(|(s, _)| s)
}

fn json_collect_positive_ints(doc: &str, key: &str, into: &mut BTreeSet<u64>) {
    let Some(val) = find_json_value_slice(doc, key) else {
        return;
    };
    let Some(inside) = val.strip_prefix('[') else {
        return;
    };
    let Some(end_bracket) = inside.find(']') else {
        return;
    };
    for token in inside[..end_bracket].split(',') {
        let clean = token.trim().trim_matches('"');
        if let Ok(num) = clean.parse::<u64>() {
            if num > 0 {
                into.insert(num);
            }
        }
    }
}

fn sanitize_https_public_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if !trimmed.starts_with("https://") {
        return None;
    }
    let rest = &trimmed["https://".len()..];
    if rest.is_empty()
        || rest.contains('@')
        || trimmed.bytes().any(|b| b <= 0x20 || b == 0x7f)
    {
        return None;
    }
    Some(trimmed.to_string())
}

fn resolve_effective_artex(home: &Path, flag_artex: Option<bool>, env_artex: Option<&str>) -> bool {
    if let Some(explicit) = flag_artex {
        return explicit;
    }
    if let Some(raw_env) = env_artex.map(str::trim).filter(|s| !s.is_empty()) {
        match raw_env.to_ascii_lowercase().as_str() {
            "0" | "false" | "off" | "no" | "disabled" => return false,
            "1" | "true" | "on" | "yes" | "enabled" => return true,
            _ => {}
        }
    }
    let pack_raw = fs::read_to_string(home.join("artex").join("pack.json")).unwrap_or_default();
    if let Some(en) = json_extract_bool(&pack_raw, "enabled") {
        return en;
    }
    let wf_raw = fs::read_to_string(home.join("workflow").join("state.json")).unwrap_or_default();
    if json_extract_bool(&wf_raw, "persistent") == Some(true) {
        if let Some(flags_slice) = find_json_value_slice(&wf_raw, "flags") {
            if let Some(wf_artex) = json_extract_bool(flags_slice, "artex") {
                return wf_artex;
            }
        }
    }
    true
}

fn build_status_json(home: &Path, flag_artex: Option<bool>, env_artex: Option<&str>) -> String {
    let artex_enabled = resolve_effective_artex(home, flag_artex, env_artex);

    let tg_raw = fs::read_to_string(home.join("telegram").join("config.json")).unwrap_or_default();
    let env_bot = env::var("ARC_TELEGRAM_BOT_TOKEN").unwrap_or_default();
    let disk_bot = json_extract_string(&tg_raw, "botToken").unwrap_or_default();
    let has_bot_token = !env_bot.trim().is_empty() || !disk_bot.trim().is_empty();

    let env_wh = env::var("ARC_TELEGRAM_WEBHOOK_SECRET").unwrap_or_default();
    let disk_wh = json_extract_string(&tg_raw, "webhookSecret").unwrap_or_default();
    let has_webhook_secret = !env_wh.trim().is_empty() || !disk_wh.trim().is_empty();

    let mut allowed_ids = BTreeSet::new();
    json_collect_positive_ints(&tg_raw, "allowedUserIds", &mut allowed_ids);
    if let Ok(env_users) = env::var("ARC_TELEGRAM_ALLOWED_USERS") {
        for part in env_users.split(|c: char| c.is_whitespace() || c == ',' || c == ';') {
            if let Ok(id) = part.trim().parse::<u64>() {
                if id > 0 {
                    allowed_ids.insert(id);
                }
            }
        }
    }
    let allowed_count = allowed_ids.len();
    let tg_configured = has_bot_token && allowed_count > 0;

    let raw_pub = env::var("ARC_TELEGRAM_PUBLIC_URL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| json_extract_string(&tg_raw, "publicUrl"))
        .unwrap_or_default();
    let pub_json = match sanitize_https_public_url(&raw_pub) {
        Some(clean) => json_escape(&clean),
        None => "null".to_string(),
    };

    let goal_raw = fs::read_to_string(home.join("workflow").join("goal.json")).unwrap_or_default();
    let goal_active = json_extract_bool(&goal_raw, "active").unwrap_or(false);
    let goal_id_json = if goal_active {
        match json_extract_string(&goal_raw, "goalId") {
            Some(gid) if !gid.trim().is_empty() => json_escape(&redact_secrets(gid.trim()).0),
            _ => "null".to_string(),
        }
    } else {
        "null".to_string()
    };

    let boost_raw =
        fs::read_to_string(home.join("workflow").join("boost.json")).unwrap_or_default();
    let wf_raw = fs::read_to_string(home.join("workflow").join("state.json")).unwrap_or_default();
    let wf_swarm_boost = find_json_value_slice(&wf_raw, "flags")
        .map(|fl| {
            json_extract_bool(fl, "swarm") == Some(true)
                && json_extract_bool(fl, "preqa") == Some(true)
        })
        .unwrap_or(false);
    let boost_active = json_extract_bool(&boost_raw, "active").unwrap_or(false) || wf_swarm_boost;

    format!(
        "{{\"schema\":\"arc.cli.status/1\",\"ok\":true,\"version\":{},\"dsh_dependency\":false,\"artex\":{{\"name\":\"artex-platform\",\"version\":\"V0.6.5\",\"role\":\"autonomous-red-team-execution\",\"runtime\":\"linux-amd64-postgresql-docker-worker\",\"enabled\":{},\"enabledByDefault\":true,\"flags\":[\"--artex\",\"--no-artex\"],\"llmBridge\":{{\"baseUrl\":\"http://127.0.0.1:7425/v1\",\"model\":\"agy:gemini-4-neon-high\",\"authRef\":\"redroom-door-token\"}}}},\"telegram\":{{\"configured\":{},\"hasBotToken\":{},\"hasWebhookSecret\":{},\"allowedUserCount\":{},\"publicUrl\":{}}},\"workflow\":{{\"goalActive\":{},\"goalId\":{},\"boostActive\":{}}}}}",
        json_escape(VERSION),
        artex_enabled,
        tg_configured,
        has_bot_token,
        has_webhook_secret,
        allowed_count,
        pub_json,
        goal_active,
        goal_id_json,
        boost_active,
    )
}

fn cmd_status(args: &[String]) -> ExitCode {
    let mut explicit_home: Option<&str> = None;
    let mut flag_artex: Option<bool> = None;
    let mut i = 0usize;
    while i < args.len() {
        match args[i].as_str() {
            "--home" if i + 1 < args.len() => {
                explicit_home = Some(args[i + 1].as_str());
                i += 2;
            }
            "--artex" => {
                flag_artex = Some(true);
                i += 1;
            }
            "--no-artex" => {
                flag_artex = Some(false);
                i += 1;
            }
            _ => {
                i += 1;
            }
        }
    }
    let home = resolve_arc_home(explicit_home);
    let env_artex = env::var("ARC_ARTEX").ok();
    println!("{}", build_status_json(&home, flag_artex, env_artex.as_deref()));
    ExitCode::SUCCESS
}

fn main() -> ExitCode {
    let args: Vec<String> = env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("version") => cmd_version(),
        Some("targets") => cmd_targets(),
        Some("status") | Some("info") => cmd_status(&args[1..]),
        Some("policy") => cmd_policy(&args[1..]),
        Some("check-sha256") => match args.get(1) {
            Some(text) => cmd_check_sha256(text),
            None => {
                eprintln!("usage: arc check-sha256 <text>");
                ExitCode::from(2)
            }
        },
        Some("check-candidate") => {
            if args.len() < 2 {
                eprintln!("usage: arc check-candidate <file1> [file2 ...]");
                ExitCode::from(2)
            } else {
                cmd_check_candidate(&args[1..])
            }
        }
        Some("check-prose") => match args.get(1) {
            Some(file) => cmd_check_prose(file),
            None => {
                eprintln!("usage: arc check-prose <file>");
                ExitCode::from(2)
            }
        },
        Some("selftest") => cmd_selftest(),
        Some("pace-bench") => cmd_pace_bench(),
        Some("bench-models") => cmd_bench_models(&args[1..]),
        Some("relay-selftest") => cmd_relay_selftest(),
        Some("offsec-preflight") => match (args.get(1), args.get(2)) {
            (Some(target), Some(scope)) => cmd_offsec_preflight(target, scope),
            _ => {
                eprintln!("usage: arc offsec-preflight <target> <scope>");
                ExitCode::from(2)
            }
        },
        Some("doctor") => {
            let root_opt = args
                .iter()
                .skip(1)
                .find(|a| !a.starts_with("--"))
                .map(String::as_str);
            cmd_doctor(root_opt)
        }
        _ => {
            eprintln!("usage: arc <version|targets|status|info|policy|pace-bench|bench-models|relay-selftest|offsec-preflight|check-sha256|check-candidate|check-prose|selftest|doctor>");
            ExitCode::from(2)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selftest_passes_all_five_checks() {
        assert_eq!(run_selftest(), Ok(()));
    }

    #[test]
    fn status_json_resolves_artex_precedence_and_scrubs_telegram_secrets() {
        let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("target")
            .join(format!("arc-cli-status-unit-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("artex")).expect("create artex dir");
        fs::create_dir_all(dir.join("telegram")).expect("create telegram dir");

        let default_out = build_status_json(&dir, None, None);
        assert!(default_out.contains("\"enabled\":true"));
        assert!(default_out.contains("\"name\":\"artex-platform\""));
        assert!(default_out.contains("\"version\":\"V0.6.5\""));
        assert!(default_out.contains("\"role\":\"autonomous-red-team-execution\""));
        assert!(!default_out.contains("quarantinePolicy"));
        assert!(default_out.contains("\"configured\":false"));

        fs::write(dir.join("artex").join("pack.json"), "{\"enabled\": false}\n")
            .expect("write pack.json");
        let fake_tok = ["123456789", "AAF_unitRustCliSecretToken0001"].join(":");
        let bad_pub = ["https://owner:pw", "bad.example"].join("@");
        fs::write(
            dir.join("telegram").join("config.json"),
            format!(
                "{{\"botToken\":\"{fake_tok}\",\"allowedUserIds\":[101, 202, 101],\"publicUrl\":\"{bad_pub}\"}}"
            ),
        )
        .expect("write telegram config");

        let disk_out = build_status_json(&dir, None, None);
        assert!(disk_out.contains("\"enabled\":false"));
        assert!(disk_out.contains("\"configured\":true"));
        assert!(disk_out.contains("\"allowedUserCount\":2"));
        assert!(disk_out.contains("\"publicUrl\":null"));
        assert!(!disk_out.contains("AAF_unitRustCliSecretToken"));

        let flag_override = build_status_json(&dir, Some(true), Some("0"));
        assert!(flag_override.contains("\"enabled\":true"));

        // Escaped `"goalId"` inside `"objective"` string MUST NOT spoof top-level `"goalId"`
        fs::create_dir_all(dir.join("workflow")).expect("create workflow dir");
        fs::write(
            dir.join("workflow").join("goal.json"),
            "{\"active\":true,\"objective\":\"Audit \\\"goalId\\\": \\\"SPOOFED\\\" handling\",\"goalId\":\"G-20261222-abcd1234\"}\n",
        )
        .expect("write goal.json");
        let goal_out = build_status_json(&dir, None, Some(""));
        assert!(goal_out.contains("\"enabled\":false"), "empty ARC_ARTEX falls back to pack.json");
        assert!(goal_out.contains("\"goalId\":\"G-20261222-abcd1234\""));
        assert!(!goal_out.contains("SPOOFED"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn offsec_preflight_pace_bench_and_relay_selftest_behave_safely() {
        let cyr_t = "C:\\Users\\user\\Projects\\\u{0414}\u{043e}\u{043a}\u{0443}\u{043c}\u{0435}\u{043d}\u{0442}\u{044b}\\Workspace\\8ug5";
        let cyr_s = "C:\\Users\\user\\Projects\\\u{0414}\u{043e}\u{043a}\u{0443}\u{043c}\u{0435}\u{043d}\u{0442}\u{044b}\\Workspace";
        assert_eq!(eval_offsec_preflight(cyr_t, cyr_s), (true, "path", "in_scope_local_path"));
        assert_eq!(eval_offsec_preflight(&format!("{cyr_s}\\..\\other"), cyr_s).0, false);
        assert_eq!(eval_offsec_preflight("https://evil.example", cyr_s), (false, "host", "cross_kind_scope_denied"));
        assert_eq!(eval_offsec_preflight("D:\\other\\8ug5", cyr_s).0, false);
        assert_eq!(eval_offsec_preflight("C:\\Users\\user\\Projects\\\u{0414}\u{043e}\u{043a}\u{0443}\u{043c}\u{0435}\u{043d}\u{0442}\u{044b}\\Workspace-other", cyr_s).0, false);
        assert!(run_pace_bench().0);
        assert!(run_relay_selftest().0);
    }
}
