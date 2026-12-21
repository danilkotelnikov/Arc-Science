use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};

/// All 19 canonical Arc Harness slash commands (`0.8.0`).
pub const ALL_SLASH_COMMANDS: [&str; 19] = [
    "muse",
    "gpt",
    "goal",
    "plan",
    "grill-me",
    "boost",
    "learn",
    "arc",
    "decide",
    "brief",
    "trace",
    "workflow",
    "persistent",
    "swarm",
    "preqa",
    "free",
    "defsec",
    "offsec",
    "science",
];

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct WorkflowFlags {
    pub persistent: bool,
    pub swarm: bool,
    pub preqa: bool,
    pub plan: bool,
    pub free: bool,
    pub defsec: bool,
    pub offsec: bool,
    pub science: bool,
}

impl WorkflowFlags {
    pub fn validate(&mut self) -> Result<(), String> {
        let mut domains = Vec::new();
        if self.defsec {
            domains.push("--defsec");
        }
        if self.offsec {
            domains.push("--offsec");
        }
        if self.science {
            domains.push("--science");
        }
        if domains.len() > 1 {
            return Err(format!(
                "{} contradict each other; choose one domain scope.",
                domains.join(" and ")
            ));
        }
        if self.swarm {
            self.preqa = true;
        }
        Ok(())
    }

    pub fn active_list(&self) -> Vec<&'static str> {
        let mut out = Vec::new();
        if self.persistent {
            out.push("--persistent");
        }
        if self.swarm {
            out.push("--swarm");
        }
        if self.preqa {
            out.push("--preqa");
        }
        if self.plan {
            out.push("--plan");
        }
        if self.free {
            out.push("--free");
        }
        if self.defsec {
            out.push("--defsec");
        }
        if self.offsec {
            out.push("--offsec");
        }
        if self.science {
            out.push("--science");
        }
        out
    }

    pub fn to_json(&self) -> Value {
        json!({
            "persistent": self.persistent,
            "swarm": self.swarm,
            "preqa": self.preqa,
            "plan": self.plan,
            "free": self.free,
            "defsec": self.defsec,
            "offsec": self.offsec,
            "science": self.science,
        })
    }

    pub fn from_json(val: &Value) -> Self {
        let mut f = Self::default();
        if let Some(obj) = val.as_object() {
            f.persistent = obj.get("persistent").and_then(Value::as_bool).unwrap_or(false);
            f.swarm = obj.get("swarm").and_then(Value::as_bool).unwrap_or(false);
            f.preqa = obj.get("preqa").and_then(Value::as_bool).unwrap_or(false);
            f.plan = obj.get("plan").and_then(Value::as_bool).unwrap_or(false);
            f.free = obj.get("free").and_then(Value::as_bool).unwrap_or(false);
            f.defsec = obj.get("defsec").and_then(Value::as_bool).unwrap_or(false);
            f.offsec = obj.get("offsec").and_then(Value::as_bool).unwrap_or(false);
            f.science = obj.get("science").and_then(Value::as_bool).unwrap_or(false);
        }
        if f.swarm {
            f.preqa = true;
        }
        f
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SlashCommandSpec {
    pub name: &'static str,
    pub description: &'static str,
    pub policy: &'static str,
    pub svg_paths: &'static [&'static str],
}

pub fn slash_command_specs() -> &'static [SlashCommandSpec; 19] {
    static SPECS: [SlashCommandSpec; 19] = [
        SlashCommandSpec {
            name: "muse",
            description: "Spawn or route work through Muse Wonder Full (Extra/Max) via Cammut or local Muse Code CLI with isolated worktrees.",
            policy: "Model routing (/muse, DP1..DP4): run a Muse Wonder Full (muse-wonder-full-1.0) Extra/Max subagent via Cammut or local Muse Code CLI. State the active provision source, reasoning tier, context window, and Arc Harness workflow policy; isolate writable edits inside a git worktree.",
            svg_paths: &["M2.5 12.5V3.5L8 9l5.5-5.5v9", "M7 12a1 1 0 1 0 2 0 1 1 0 1 0-2 0"],
        },
        SlashCommandSpec {
            name: "gpt",
            description: "Spawn or route work through GPT-6.3 Astra (Extra/Max) via AgentRun, Codex CLI, or Databricks with isolated worktrees.",
            policy: "Model routing (/gpt, DP1..DP4): run a GPT-6.3 Astra (gpt-6.3-astra) Extra/Max subagent via AgentRun, Codex CLI, or Databricks. State the active provision source, reasoning tier, context window, and Arc Harness workflow policy; isolate writable edits inside a git worktree.",
            svg_paths: &["M8 2 13.2 5v6L8 14 2.8 11V5Z", "M6 8a2 2 0 1 0 4 0 2 2 0 1 0-4 0"],
        },
        SlashCommandSpec {
            name: "goal",
            description: "Lock explicit measurable acceptance criteria and HoH goal boundaries before execution.",
            policy: "Goal alignment (/goal): define explicit, measurable acceptance criteria, target files, and non-goals before editing.",
            svg_paths: &[
                "M2 8a6 6 0 1 0 12 0A6 6 0 1 0 2 8",
                "M5.2 8a2.8 2.8 0 1 0 5.6 0 2.8 2.8 0 1 0-5.6 0",
                "M7.2 8a.8 .8 0 1 0 1.6 0 .8 .8 0 1 0-1.6 0",
            ],
        },
        SlashCommandSpec {
            name: "plan",
            description: "Write a short plan before acting, then execute the plan step by step with measured checks.",
            policy: "Planning (/plan): write a short executable plan first, then carry it out step by step with a measurable check on each step.",
            svg_paths: &[
                "M4.5 2.5h7A1.5 1.5 0 0 1 13 4v8a1.5 1.5 0 0 1-1.5 1.5h-7A1.5 1.5 0 0 1 3 12V4a1.5 1.5 0 0 1 1.5-1.5Z",
                "M5.5 6h5",
                "M5.5 8.8h5",
                "M5.5 11.5h3",
            ],
        },
        SlashCommandSpec {
            name: "grill-me",
            description: "Stress-test assumptions with structured design-tree frontier questions and recommended defaults.",
            policy: "Adversarial design review (/grill-me): challenge fragile assumptions and present numbered frontier questions with one recommended answer each before building.",
            svg_paths: &[
                "M8 2.2 13.5 5v3.6c0 2.7-2.2 4.7-5.5 5.6-3.3-.9-5.5-2.9-5.5-5.6V5Z",
                "M8 5.6v3.2",
                "M8 10.8v.3",
            ],
        },
        SlashCommandSpec {
            name: "boost",
            description: "Escalate reasoning depth, parallel verification probes, and cross-family pre-QA checks.",
            policy: "High-effort execution (/boost): use maximum reasoning effort, deterministic verification scripts, and cross-family review before claiming completion.",
            svg_paths: &["M9.2 2 4 9h3.6l-.8 5L12 7H8.4Z"],
        },
        SlashCommandSpec {
            name: "learn",
            description: "Distill verified session findings and root-cause lessons into Cammut shared memory.",
            policy: "Memory distillation (/learn): score candidate episodes by salience I and epistemic validity V, retain verified facts and lessons (C >= 0.60) in Cammut, and read back to confirm persistence.",
            svg_paths: &[
                "M2 5.5 8 2.8l6 2.7L8 8.2Z",
                "M4.2 6.8v3.6c0 1.2 1.7 2.2 3.8 2.2s3.8-1 3.8-2.2V6.8",
            ],
        },
        SlashCommandSpec {
            name: "arc",
            description: "Inspect pure-Rust Arc Harness workspace capabilities, zero-DSH status, and active release gates.",
            policy: "Workspace inspection (/arc): report zero-DSH runtime health, active providers, MCP toolpacks, and latest HoH gate status.",
            svg_paths: &["M8 1.8 13.5 5v6L8 14.2 2.5 11V5Z", "M2.5 5 8 8.2 13.5 5", "M8 8.2v6"],
        },
        SlashCommandSpec {
            name: "decide",
            description: "Compute calibrated VOI/cost routing, cross-family builder-checker pairing, and taint-guarded decision packets.",
            policy: "Decision routing (/decide): pair distinct builder and checker model families and emit a taint-checked cammut.decision/0 packet.",
            svg_paths: &["M8 2.5v11", "M3.5 5.2h9", "M3.5 5.2 1.8 8.8h3.4Z", "M12.5 5.2l-1.7 3.6h3.4Z"],
        },
        SlashCommandSpec {
            name: "brief",
            description: "Summarize the active HoH task specification, verified requirements, and open evidence index.",
            policy: "Specification brief (/brief): emit a concise specification and evidence index across active Harness-of-Harness iterations.",
            svg_paths: &["M4 2.5h5.8l2.7 2.7v8.3H4Z", "M9.8 2.5v2.7h2.7", "M6 7.8h4", "M6 10.4h4"],
        },
        SlashCommandSpec {
            name: "trace",
            description: "Inspect hash-chained HoH ledger transitions, candidate digests, and cross-family verdicts.",
            policy: "Ledger trace (/trace): verify hash-chained ledger integrity and display propose, freeze, review, and gate events.",
            svg_paths: &["M2.5 11.5h2.7l1.8-6 2.2 8 1.8-4h2.5"],
        },
        SlashCommandSpec {
            name: "workflow",
            description: "Set or apply workflow flags (persistent, swarm, preqa, plan, free, defsec, offsec, science).",
            policy: "Workflow controls (/workflow): apply or clear persistent and per-turn engineering workflow flags.",
            svg_paths: &["M2.5 3h4v2.8h-4Z", "M9.5 10.2h4V13h-4Z", "M4.5 5.8v3.8a2 2 0 0 0 2 2h3"],
        },
        SlashCommandSpec {
            name: "persistent",
            description: "Persist these flags into every following message of this Arc profile.",
            policy: "Persistent flags (/persistent): retain validated workflow flags across subsequent turns.",
            svg_paths: &["M9.5 2.2 13.8 6.5l-2 .6-2.2 2.2.3 2.6-1 1-6-6 1-1 2.6.3 2.2-2.2Z", "M5.6 10.4 2.5 13.5"],
        },
        SlashCommandSpec {
            name: "swarm",
            description: "Use a multi-agent workflow with explicit roles and a shared evidence ledger.",
            policy: "Multi-agent workflow (/swarm): assign explicit builder, reviewer, and QA roles with one writer per file and a shared ledger.",
            svg_paths: &[
                "M3.5 8a1.5 1.5 0 1 0 0 .01",
                "M12.5 4a1.5 1.5 0 1 0 0 .01",
                "M12.5 12a1.5 1.5 0 1 0 0 .01",
                "M5 8h2.5l3.6-3.4",
                "M7.5 8l3.6 3.4",
            ],
        },
        SlashCommandSpec {
            name: "preqa",
            description: "Run a pre-QA gate before any delivery: tests, source checks, and a second-family review where available.",
            policy: "Pre-QA gate (/preqa): verify with deterministic checks and a distinct model family before claiming completion.",
            svg_paths: &["M8 1.8 13 3.6v4.1c0 3-2 5.3-5 6.5-3-1.2-5-3.5-5-6.5V3.6Z", "M5.8 8l1.6 1.6 2.9-3.2"],
        },
        SlashCommandSpec {
            name: "free",
            description: "Execute the approved plan without asking for redundant step-by-step confirmation.",
            policy: "Autonomous execution (/free): run reversible approved steps directly and stop only at safety or scope boundaries.",
            svg_paths: &["M5 3.2v9.6l8-4.8Z"],
        },
        SlashCommandSpec {
            name: "defsec",
            description: "Use defensive security scope: hardening, detection, audit, and safe verification.",
            policy: "Domain scope (/defsec): enforce defensive security controls, trust-boundary fields, and read-only inspection.",
            svg_paths: &["M8 1.8 13 3.6v4.1c0 3-2 5.3-5 6.5-3-1.2-5-3.5-5-6.5V3.6Z", "M8 5.2v5.2", "M5.4 7.8h5.2"],
        },
        SlashCommandSpec {
            name: "offsec",
            description: "Use authorized offensive security scope: scoped assessment, exploitation validation, and clear target boundaries.",
            policy: "Domain scope (/offsec): act strictly within authorized lab or target boundaries with verified Section 3 evidence.",
            svg_paths: &["M8 2.2 13.8 8 8 13.8 2.2 8Z", "M8 5.5v3", "M8 10.5v.2"],
        },
        SlashCommandSpec {
            name: "science",
            description: "Use the scientific workflow: hypotheses, controls, sources, uncertainty, reproducible measurements, and honest limits.",
            policy: "Domain scope (/science): state falsifiable hypotheses, controls, real source identifiers, and measured bounds.",
            svg_paths: &[
                "M6.2 2h3.6",
                "M6.8 2v4.2L3.2 12.4A1.2 1.2 0 0 0 4.3 14h7.4a1.2 1.2 0 0 0 1.1-1.6L9.2 6.2V2",
                "M5 10.5h6",
            ],
        },
    ];
    &SPECS
}

pub fn render_slash_icon_svg(name: &str, size: u32) -> Option<String> {
    let key = name.trim().trim_start_matches('/').to_ascii_lowercase();
    let spec = slash_command_specs().iter().find(|s| s.name == key)?;
    let mut paths = String::new();
    for d in spec.svg_paths {
        paths.push_str(&format!("<path d=\"{d}\"/>"));
    }
    Some(format!(
        "<svg width=\"{size}\" height=\"{size}\" viewBox=\"0 0 16 16\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.25\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\" data-arc-slash-icon=\"{key}\">{paths}</svg>"
    ))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedInvocation {
    pub commands: Vec<String>,
    pub flags: WorkflowFlags,
    pub clear: bool,
    pub domain: String,
    pub effort: &'static str,
    pub task: String,
    pub claim_headers: Vec<String>,
    pub policy_prompt: String,
}

pub fn classify_domain(task: &str, flags: &WorkflowFlags) -> &'static str {
    if flags.defsec || flags.offsec {
        return "cybersec_red_blue";
    }
    let lower = task.to_ascii_lowercase();
    if [
        "ssrf",
        "csrf",
        "vulnerability",
        "trust-boundary",
        "trust boundary",
        "exploit",
        "redteam",
        "red-team",
        "blue-team",
        "dfir",
        "scanner",
        "r007",
        "pan ",
        "security",
    ]
    .iter()
    .any(|kw| lower.contains(kw))
    {
        return "cybersec_red_blue";
    }
    if [
        "primer",
        "plasmid",
        "golden gate",
        "gibson",
        "thermocycler",
        "pcr",
        "crispr",
        "wet-lab",
        "wetlab",
    ]
    .iter()
    .any(|kw| lower.contains(kw))
    {
        return "wetlab_protocol";
    }
    if ["proof", "theorem", "lean 4", "lemma", "formal"]
        .iter()
        .any(|kw| lower.contains(kw))
    {
        return "math_formal_proof";
    }
    if ["review", "audit", "diff", "regression"]
        .iter()
        .any(|kw| lower.contains(kw))
    {
        return "code_review";
    }
    if flags.science
        || ["protein", "trajectory", "md ", "docking", "sequence", "genome"]
            .iter()
            .any(|kw| lower.contains(kw))
    {
        return "comp_bio";
    }
    "general_cs_math"
}

pub fn dp1_claim_header(
    cmd: &str,
    provision_source: &str,
    effort: &str,
    sandbox_mode: &str,
    cammut_notes: usize,
) -> String {
    match cmd {
        "muse" => format!(
            "[DP1 /muse]\n\
             Source: {provision_source} (failover M1 Local muse.cmd -> M2 Cammut muse/* -> M3 Meta /v1/responses x-api-version: 1.0.0 -> M4 Docker sbx)\n\
             Settings: model=muse-wonder-full-1.0, reasoning_effort={effort}, context_window=1048576, max_output=131072, mode={sandbox_mode}\n\
             Ruling: Arc Science policy + operator voice (ASD-STE100, zero U+2014, fail-closed R007 + 6+4 PAN redaction, literal 5-category availability; Cammut notes hydrated: {cammut_notes})"
        ),
        "gpt" => format!(
            "[DP1 /gpt]\n\
             Source: {provision_source} (failover G1 AgentRun acct1 $22 partner allowance -> G2 Cammut agentrun/* -> G3 Local Codex CLI -> G4 Databricks system.ai.gpt-6-3-astra -> G5 Docker sbx)\n\
             Settings: model=gpt-6.3-astra, reasoning_effort={effort}, context_window=1000000, mode={sandbox_mode}\n\
             Ruling: Arc Science policy + operator voice (ASD-STE100, zero U+2014, Section 3 trust-boundary fields, fail-closed R007 + 6+4 PAN redaction; Cammut notes hydrated: {cammut_notes})"
        ),
        _ => String::new(),
    }
}

pub fn parse_slash_invocation(
    raw_input: &str,
    base_flags: &WorkflowFlags,
    sandbox_mode: &str,
    cammut_notes: usize,
) -> Result<ParsedInvocation, String> {
    let trimmed = raw_input.trim();
    let mut commands: Vec<String> = Vec::new();
    let mut flags = base_flags.clone();
    let mut neg_preqa = false;
    let mut clear = false;
    let mut task_tokens: Vec<&str> = Vec::new();
    let mut explicit_max = false;

    for tok in trimmed.split_whitespace() {
        if let Some(slash_name) = tok.strip_prefix('/') {
            let clean = slash_name.trim_matches(|c: char| c == ',' || c == ';').to_ascii_lowercase();
            if ALL_SLASH_COMMANDS.contains(&clean.as_str()) {
                if !commands.contains(&clean) {
                    commands.push(clean.clone());
                }
                match clean.as_str() {
                    "muse" | "gpt" | "preqa" => flags.preqa = true,
                    "goal" | "plan" | "grill-me" => flags.plan = true,
                    "boost" => {
                        flags.swarm = true;
                        flags.preqa = true;
                        explicit_max = true;
                    }
                    "persistent" => flags.persistent = true,
                    "swarm" => {
                        flags.swarm = true;
                        flags.preqa = true;
                    }
                    "free" => flags.free = true,
                    "defsec" => flags.defsec = true,
                    "offsec" => flags.offsec = true,
                    "science" => flags.science = true,
                    _ => {}
                }
                continue;
            }
        }

        if tok == "--clear" || (commands.iter().any(|c| c == "workflow") && tok == "clear" && task_tokens.is_empty()) {
            clear = true;
            flags = WorkflowFlags::default();
            continue;
        }

        if task_tokens.is_empty() && tok.starts_with("--") && tok != "--" {
            let name = &tok[2..];
            let (neg, key) = if let Some(rest) = name.strip_prefix("no-") {
                (true, rest)
            } else {
                (false, name)
            };
            match key {
                "persistent" | "persist" => flags.persistent = !neg,
                "swarm" => flags.swarm = !neg,
                "preqa" => {
                    flags.preqa = !neg;
                    if neg {
                        neg_preqa = true;
                    }
                }
                "plan" => flags.plan = !neg,
                "free" => flags.free = !neg,
                "defsec" => flags.defsec = !neg,
                "offsec" => flags.offsec = !neg,
                "science" => flags.science = !neg,
                "max" => explicit_max = !neg,
                other => return Err(format!("Unknown workflow flag: --{other}")),
            }
            continue;
        }

        task_tokens.push(tok);
    }

    if flags.swarm && neg_preqa {
        return Err("--no-preqa contradicts --swarm; swarm requires the pre-QA gate.".to_string());
    }
    flags.validate()?;

    let task = task_tokens.join(" ");
    let domain = classify_domain(&task, &flags).to_string();
    let effort = if explicit_max
        || matches!(
            domain.as_str(),
            "cybersec_red_blue" | "math_formal_proof" | "code_review"
        )
        || task.to_ascii_lowercase().contains("max effort")
    {
        "max"
    } else {
        "xhigh"
    };

    let mut claim_headers = Vec::new();
    for cmd in &commands {
        if cmd == "muse" {
            claim_headers.push(dp1_claim_header(
                "muse",
                "M1 Local Muse Code CLI / M3 Meta Responses API",
                effort,
                sandbox_mode,
                cammut_notes,
            ));
        } else if cmd == "gpt" {
            claim_headers.push(dp1_claim_header(
                "gpt",
                "G1 AgentRun acct1 / G3 Local Codex CLI / G4 Databricks",
                effort,
                sandbox_mode,
                cammut_notes,
            ));
        }
    }

    let active_flags = flags.active_list();
    let mut lines = vec![
        format!("[Arc Harness workflow policy | {}]", crate::VERSION),
        format!(
            "Active flags: {}",
            if active_flags.is_empty() {
                "(none)".to_string()
            } else {
                active_flags.join(" ")
            }
        ),
    ];
    for cmd in &commands {
        if let Some(spec) = slash_command_specs().iter().find(|s| s.name == cmd) {
            lines.push(spec.policy.to_string());
        }
    }
    for hdr in &claim_headers {
        lines.push(hdr.clone());
    }
    if !task.is_empty() {
        lines.push(format!("Task:\n{task}"));
    }

    Ok(ParsedInvocation {
        commands,
        flags,
        clear,
        domain,
        effort,
        task,
        claim_headers,
        policy_prompt: lines.join("\n"),
    })
}

pub fn workflow_state_path(arc_home: &Path) -> PathBuf {
    arc_home.join("workflow").join("state.json")
}

pub fn load_persisted_flags(arc_home: &Path) -> (bool, WorkflowFlags) {
    let path = workflow_state_path(arc_home);
    let Ok(raw) = fs::read_to_string(&path) else {
        return (false, WorkflowFlags::default());
    };
    let Ok(val) = serde_json::from_str::<Value>(&raw) else {
        return (false, WorkflowFlags::default());
    };
    let persistent = val.get("persistent").and_then(Value::as_bool).unwrap_or(false);
    let mut flags = WorkflowFlags::from_json(val.get("flags").unwrap_or(&Value::Null));
    if flags.validate().is_err() {
        return (false, WorkflowFlags::default());
    }
    (persistent, flags)
}

pub fn save_persisted_flags(
    arc_home: &Path,
    persistent: bool,
    flags: &WorkflowFlags,
) -> Result<(), String> {
    let mut checked = flags.clone();
    checked.validate()?;
    let path = workflow_state_path(arc_home);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("failed creating workflow dir: {e}"))?;
    }
    let doc = json!({
        "persistent": persistent,
        "flags": checked.to_json(),
    });
    let encoded = serde_json::to_vec_pretty(&doc)
        .map_err(|e| format!("failed encoding workflow state: {e}"))?;
    let tmp = path.with_extension(format!("json.{}.tmp", std::process::id()));
    fs::write(&tmp, encoded).map_err(|e| format!("failed writing workflow temp file: {e}"))?;
    if let Err(e) = fs::rename(&tmp, &path) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("failed saving workflow state: {e}"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registers_all_19_slash_commands_with_inline_svg_icons_and_zero_acct2() {
        assert_eq!(ALL_SLASH_COMMANDS.len(), 19);
        assert_eq!(slash_command_specs().len(), 19);
        for name in ALL_SLASH_COMMANDS {
            let svg = render_slash_icon_svg(name, 16).expect("svg icon for command");
            assert!(svg.contains("viewBox=\"0 0 16 16\""));
            assert!(svg.contains(&format!("data-arc-slash-icon=\"{name}\"")));
        }
        let gpt_spec = slash_command_specs().iter().find(|s| s.name == "gpt").unwrap();
        assert!(gpt_spec.description.contains("AgentRun, Codex CLI, or Databricks"));
        assert!(!gpt_spec.description.contains("acct2"));
        assert!(!gpt_spec.policy.contains("acct2"));
    }

    #[test]
    fn parses_same_line_gpt_and_muse_with_dp1_claims_auto_max_and_flag_validation() {
        let base = WorkflowFlags::default();
        let inv = parse_slash_invocation(
            "/gpt /muse Audit SSRF DNS-rebinding trust boundary and verify wet-lab bounds",
            &base,
            "git-worktree",
            4,
        )
        .expect("valid dual-family invocation");
        assert_eq!(inv.commands, vec!["gpt".to_string(), "muse".to_string()]);
        assert_eq!(inv.domain, "cybersec_red_blue");
        assert_eq!(inv.effort, "max");
        assert!(inv.flags.preqa);
        assert_eq!(inv.claim_headers.len(), 2);
        assert!(inv.claim_headers[0].contains("[DP1 /gpt]"));
        assert!(inv.claim_headers[1].contains("[DP1 /muse]"));
        assert!(inv.claim_headers[1].contains("x-api-version: 1.0.0"));

        // Contradictory domain flags fail closed
        assert!(parse_slash_invocation("/defsec /offsec scan host", &base, "read-only", 0).is_err());
        assert!(parse_slash_invocation("/swarm --no-preqa build", &base, "read-only", 0).is_err());
    }
}
