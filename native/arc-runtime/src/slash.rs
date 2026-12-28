use arc_validators::security::redact_secrets;
use arc_validators::sha256::sha256_hex;
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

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

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkflowFlags {
    pub persistent: bool,
    pub swarm: bool,
    pub preqa: bool,
    pub plan: bool,
    pub free: bool,
    pub artex: bool,
    pub defsec: bool,
    pub offsec: bool,
    pub science: bool,
}

impl Default for WorkflowFlags {
    fn default() -> Self {
        Self {
            persistent: false,
            swarm: false,
            preqa: false,
            plan: false,
            free: false,
            artex: true,
            defsec: false,
            offsec: false,
            science: false,
        }
    }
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
        if self.artex {
            out.push("--artex");
        } else {
            out.push("--no-artex");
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
            "artex": self.artex,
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
            f.artex = obj.get("artex").and_then(Value::as_bool).unwrap_or(true);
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
            svg_paths: &["M6.95 9.35C6.15 10.55 5.35 11.55 4.35 11.55 2.85 11.55 1.75 10.2 1.75 8.35 1.75 6.2 3.05 4.45 4.55 4.45 5.8 4.45 6.8 5.95 8 8 9.2 10.05 10.2 11.55 11.45 11.55 13.15 11.55 14.25 10.2 14.25 8.35 14.25 6.2 12.95 4.45 11.45 4.45 10.65 4.45 9.85 5.45 9.05 6.65"],
        },
        SlashCommandSpec {
            name: "gpt",
            description: "Spawn or route work through GPT-6.3 Astra (Extra/Max) via Docker Sandboxes (sbx), Cammut sandboxes/*, AgentRun, Codex CLI, or Databricks with isolated worktrees.",
            policy: "Model routing (/gpt, DP1..DP4): run a GPT-6.3 Astra (gpt-6.3-astra) Extra/Max subagent via Docker Sandboxes (sbx), Cammut sandboxes/*, AgentRun, Codex CLI, or Databricks. State the active provision source, reasoning tier, context window, and Arc Harness workflow policy; isolate writable edits inside a git worktree or sbx microVM.",
            svg_paths: &[
                "M6.79 5.9L11.1 5.9A2.42 2.42 0 0 1 11.1 10.74L8.84 10.74",
                "M9.21 5.9L11.37 9.63A2.42 2.42 0 0 1 7.18 12.05L6.05 10.1",
                "M10.42 8L8.27 11.73A2.42 2.42 0 0 1 4.08 9.31L5.21 7.36",
                "M9.21 10.1L4.9 10.1A2.42 2.42 0 0 1 4.9 5.26L7.16 5.26",
                "M6.79 10.1L4.63 6.37A2.42 2.42 0 0 1 8.82 3.95L9.95 5.9",
                "M5.58 8L7.73 4.27A2.42 2.42 0 0 1 11.92 6.69L10.79 8.64",
            ],
        },
        SlashCommandSpec {
            name: "goal",
            description: "Lock, inspect, or clear a persisted Goal Contract with measurable acceptance criteria, non-goals, and ARTEX campaign boundaries.",
            policy: "Goal alignment (/goal): lock explicit measurable acceptance criteria, target boundaries, and non-goals in workflow/goal.json before editing; honor /goal status and /goal clear.",
            svg_paths: &[
                "M2.5 8a5.5 5.5 0 1 0 11 0 5.5 5.5 0 1 0-11 0",
                "M5.6 8a2.4 2.4 0 1 0 4.8 0 2.4 2.4 0 1 0-4.8 0",
                "M8 1.6v1.8M8 12.6v1.8M1.6 8h1.8M12.6 8h1.8",
            ],
        },
        SlashCommandSpec {
            name: "plan",
            description: "Write a short plan before acting, then execute the plan step by step with measured checks.",
            policy: "Planning (/plan): write a short executable plan first, then carry it out step by step with a measurable check on each step.",
            svg_paths: &[
                "M4.2 2.4h7.6A1.4 1.4 0 0 1 13.2 3.8v8.4a1.4 1.4 0 0 1-1.4 1.4H4.2a1.4 1.4 0 0 1-1.4-1.4V3.8a1.4 1.4 0 0 1 1.4-1.4Z",
                "M5 5.5l.9.9 1.6-1.6M8.8 5.6h2.4",
                "M5 8.5l.9.9 1.6-1.6M8.8 8.6h2.4",
                "M5.2 11.4h6",
            ],
        },
        SlashCommandSpec {
            name: "grill-me",
            description: "Stress-test assumptions with structured design-tree frontier questions and recommended defaults.",
            policy: "Adversarial design review (/grill-me): challenge fragile assumptions and present numbered frontier questions with one recommended answer each before building.",
            svg_paths: &[
                "M3.4 2.6h9.2a1.4 1.4 0 0 1 1.4 1.4v5a1.4 1.4 0 0 1-1.4 1.4H8.2l-3.1 2.4v-2.4H3.4A1.4 1.4 0 0 1 2 9V4a1.4 1.4 0 0 1 1.4-1.4Z",
                "M6.65 5.25a1.45 1.45 0 1 1 2.15 1.28c-.55.3-.8.6-.8 1.15",
                "M8 9.1v.25",
            ],
        },
        SlashCommandSpec {
            name: "boost",
            description: "Escalate to max reasoning effort, cross-family Muse + GPT-6.3 Astra builder-checker pairing, and parallel verification probes.",
            policy: "High-effort execution (/boost): run at max reasoning effort with parallel verification probes and cross-family Muse Wonder Full + GPT-6.3 Astra builder-checker verification before claiming completion.",
            svg_paths: &["M9.2 1.8 3.8 8.8h3.8l-.8 5.4L12.2 7.2H8.4Z"],
        },
        SlashCommandSpec {
            name: "learn",
            description: "Distill verified session findings and root-cause lessons into Cammut shared memory.",
            policy: "Memory distillation (/learn): score candidate episodes by salience I and epistemic validity V, retain verified facts and lessons (C >= 0.60) in Cammut, and read back to confirm persistence.",
            svg_paths: &[
                "M1.8 6.2 8 3.3l6.2 2.9L8 9.1Z",
                "M4.3 7.8v2.9c0 1.2 1.6 2.1 3.7 2.1s3.7-.9 3.7-2.1V7.8",
                "M13.2 6.5v3.6",
            ],
        },
        SlashCommandSpec {
            name: "arc",
            description: "Inspect pure-Rust Arc Harness workspace capabilities, generate 5-layer session policies, and verify active release gates.",
            policy: "Workspace and session policy (/arc): report zero-DSH runtime health, active providers, 7-plane MCP toolpacks, 5-layer arc_session_policy state, and latest HoH gate status.",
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
            svg_paths: &[
                "M2.8 3.8a1.4 1.4 0 1 0 2.8 0 1.4 1.4 0 1 0-2.8 0",
                "M2.8 12.2a1.4 1.4 0 1 0 2.8 0 1.4 1.4 0 1 0-2.8 0",
                "M10.2 8a1.6 1.6 0 1 0 3.2 0 1.6 1.6 0 1 0-3.2 0",
                "M4.2 5.2v5.6M5.6 3.8h3.4a2.8 2.8 0 0 1 2.8 2.6M11.8 9.6a2.8 2.8 0 0 1-2.8 2.6H5.6M7.2 8h2.2",
            ],
        },
        SlashCommandSpec {
            name: "workflow",
            description: "Set or apply workflow flags (persistent, swarm, preqa, plan, free, artex, defsec, offsec, science).",
            policy: "Workflow controls (/workflow): apply or clear persistent and per-turn engineering workflow flags including the default-on ARTEX V0.6.5 OffSec platform coordinator (--artex / --no-artex).",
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
            description: "Use a multi-agent workflow or Docker Sandboxes (https://docs.docker.com/sandboxes/) swarm via Cammut sandboxes_swarm_launch with explicit roles and a shared evidence ledger.",
            policy: "Multi-agent workflow (/swarm): assign explicit builder, reviewer, and QA roles with one writer per file and a shared ledger; when asked to run in sandboxes with agents and tools stack swarms, dispatch immediately via Cammut sandboxes/sandboxes_swarm_launch across multi-quota sbx microVMs.",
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
            policy: "Domain scope (/defsec): enforce read-only defensive controls, redteam_blue_triage (PE/ELF/Mach-O/IPA, TLV CRC-16, non-executing ffuf web_fuzz_config_audit, IOC/R007, manifests, HTTP headers), redteam_ioc_feed (https://darkwebinformer.com/ioc-feed/, DWI RSS/API X-Nonce, CVE.now, CISA KEV), and redteam_trust_boundary_gate (cybersec.report/1).",
            svg_paths: &["M8 1.8 13 3.6v4.1c0 3-2 5.3-5 6.5-3-1.2-5-3.5-5-6.5V3.6Z", "M8 5.2v5.2", "M5.4 7.8h5.2"],
        },
        SlashCommandSpec {
            name: "offsec",
            description: "Use authorized offensive security scope: scoped assessment, exploitation validation, and clear target boundaries.",
            policy: "Domain scope (/offsec): act strictly within authorized arc-mode target boundaries using redteam_catalog (22 canonical https://www.offsitedark.com/tools entries + 13 ArXloit archives), redteam_ioc_feed (https://darkwebinformer.com/ioc-feed/), redroom_classify_shield, and redteam_trust_boundary_gate.",
            svg_paths: &["M8 2.2 13.8 8 8 13.8 2.2 8Z", "M8 5.5v3", "M8 10.5v.2"],
        },
        SlashCommandSpec {
            name: "science",
            description: "Use the scientific workflow: hypotheses, controls, sources, uncertainty, reproducible measurements, and honest limits.",
            policy: "Domain scope (/science): deliver primary records via science_deliver (zero Crossref/OpenAlex verification), appraise via science_appraise_source, and check bounds via science_analyze_gates.",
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
        "offsitedark",
        "darkwebinformer",
        "ioc",
        "cve-",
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

fn slash_cmd_name(tok: &str) -> Option<String> {
    let slash_name = tok.strip_prefix('/')?;
    let clean = slash_name
        .trim_matches(|c: char| c == ',' || c == ';')
        .to_ascii_lowercase();
    if ALL_SLASH_COMMANDS.contains(&clean.as_str()) {
        Some(clean)
    } else {
        None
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

    let tokens: Vec<&str> = trimmed.split_whitespace().collect();
    let mut trailing_slash_start = tokens.len();
    while trailing_slash_start > 0 && slash_cmd_name(tokens[trailing_slash_start - 1]).is_some() {
        trailing_slash_start -= 1;
    }

    for (idx, &tok) in tokens.iter().enumerate() {
        let is_edge_slash = task_tokens.is_empty() || idx >= trailing_slash_start;
        if is_edge_slash {
            if let Some(clean) = slash_cmd_name(tok) {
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

        if tok == "--clear"
            || (commands.iter().any(|c| c == "workflow")
                && tok == "clear"
                && task_tokens.is_empty()
                && idx + 1 == tokens.len())
        {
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
                "artex" => flags.artex = !neg,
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
        "Direct dispatch: execute equipped tools immediately on turn 1 (arc_session_policy for 5-layer session policy generation, web_metasearch for loopback RustXNG http://127.0.0.1:29483, redteam_catalog for https://www.offsitedark.com/tools, redteam_ioc_feed for https://darkwebinformer.com/ioc-feed/, redteam_blue_triage, archer_observe/act, skydive_observe/act, donut_observe/act, web_analyze, research_buried, tor_status, science_deliver); never guess or rebuild connectors from scratch.".to_string(),
    ];
    if flags.artex {
        lines.push("ARTEX V0.6.5 OffSec platform: route autonomous red-team campaigns through arc-offsec (artex_status, artex_inventory, artex_plan, artex_deploy_plan), bind every target to offsec_preflight, keep the runtime loopback-only with its gate on and workers in Docker, and point the OpenAI-compatible LLM profile at the loopback RedRoom door. Inspect bundles in memory and never unpack or execute the Linux binary on Windows.".to_string());
    }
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

pub fn goal_state_path(arc_home: &Path) -> PathBuf {
    arc_home.join("workflow").join("goal.json")
}

pub fn artex_pack_path(arc_home: &Path) -> PathBuf {
    arc_home.join("artex").join("pack.json")
}

pub fn resolve_default_artex(arc_home: Option<&Path>) -> bool {
    if let Ok(raw) = std::env::var("ARC_ARTEX") {
        let lower = raw.trim().to_ascii_lowercase();
        if matches!(lower.as_str(), "0" | "false" | "off" | "no" | "disabled") {
            return false;
        }
        if matches!(lower.as_str(), "1" | "true" | "on" | "yes" | "enabled") {
            return true;
        }
    }
    if let Some(home) = arc_home {
        if let Ok(raw) = fs::read_to_string(artex_pack_path(home)) {
            if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                if let Some(en) = val.get("enabled").and_then(Value::as_bool) {
                    return en;
                }
            }
        }
    }
    true
}

fn utc_ymd_from_epoch(secs: u64) -> String {
    let z = (secs / 86_400) as i64 + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    format!("{year:04}{m:02}{d:02}")
}

pub fn format_goal_contract_block(goal: &Value) -> String {
    if goal.get("active").and_then(Value::as_bool) != Some(true) {
        return String::new();
    }
    let gid = goal.get("goalId").and_then(Value::as_str).unwrap_or("G-active");
    let obj = goal.get("objective").and_then(Value::as_str).unwrap_or("");
    let artex = if goal.get("artexPlatform").and_then(Value::as_bool).unwrap_or(true) {
        "on"
    } else {
        "off"
    };
    let criteria: Vec<String> = goal
        .get("acceptanceCriteria")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .enumerate()
                .filter_map(|(i, v)| v.as_str().map(|s| format!("({}) {s}", i + 1)))
                .collect()
        })
        .unwrap_or_default();
    format!(
        "[Arc Goal Contract | {gid} | artex={artex}]\nObjective: {obj}\nAcceptance criteria: {}",
        criteria.join(" ")
    )
}

pub fn load_persisted_goal(arc_home: &Path) -> Option<Value> {
    let raw = fs::read_to_string(goal_state_path(arc_home)).ok()?;
    let val = serde_json::from_str::<Value>(&raw).ok()?;
    if val.get("active").and_then(Value::as_bool) == Some(true)
        && val.get("goalId").and_then(Value::as_str).is_some()
    {
        Some(val)
    } else {
        None
    }
}

pub fn clear_persisted_goal(arc_home: &Path) {
    let _ = fs::remove_file(goal_state_path(arc_home));
}

pub fn lock_persisted_goal(
    arc_home: &Path,
    session_id: &str,
    raw_objective: &str,
    artex_on: bool,
) -> Result<Value, String> {
    let clean_obj = redact_secrets(raw_objective.trim()).0;
    let digest = sha256_hex(clean_obj.as_bytes());
    let short_hash = &digest[..8];
    let epoch = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let ymd = utc_ymd_from_epoch(epoch);
    let goal_id = format!("G-{ymd}-{short_hash}");

    let clauses: Vec<String> = clean_obj
        .split([';', '\n'])
        .map(|s| s.trim())
        .filter(|s| s.len() >= 4)
        .take(6)
        .map(|s| format!("Verify requirement with deterministic test: {s}"))
        .collect();

    let acceptance = if clauses.len() >= 2 {
        let mut v = clauses;
        v.push("Pass automated test suites and R007 redaction checks with zero regressions.".to_string());
        v
    } else {
        vec![
            format!("Deliver and verify primary objective: {clean_obj}"),
            "Pass automated test suites and R007 redaction checks with zero regressions.".to_string(),
        ]
    };

    let non_goals = vec![
        "Out-of-scope live third-party host probing or unapproved external actions.".to_string(),
        "Unrequested refactors, duplicate sibling files, or weakened existing tests.".to_string(),
        if artex_on {
            "Running ARTEX tasks against targets outside explicit scope or without arc-mode; unpacking or executing the Linux ARTEX binary on Windows; exposing the ARTEX gate or public listener.".to_string()
        } else {
            "Bypassing fail-closed R007 secret and 6+4 PAN redaction.".to_string()
        },
    ];

    let doc = json!({
        "active": true,
        "goalId": goal_id,
        "sessionId": redact_secrets(session_id).0,
        "objective": clean_obj,
        "acceptanceCriteria": acceptance,
        "nonGoals": non_goals,
        "artexPlatform": artex_on,
        "lockedAt": epoch,
    });

    let path = goal_state_path(arc_home);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("failed creating workflow dir for goal: {e}"))?;
    }
    let encoded = serde_json::to_vec_pretty(&doc)
        .map_err(|e| format!("failed encoding goal contract: {e}"))?;
    let tmp = path.with_extension(format!("json.{}.tmp", std::process::id()));
    fs::write(&tmp, encoded).map_err(|e| format!("failed writing temp goal file: {e}"))?;
    if let Err(e) = fs::rename(&tmp, &path) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("failed committing goal file: {e}"));
    }
    Ok(doc)
}

pub fn load_persisted_flags(arc_home: &Path) -> (bool, WorkflowFlags) {
    let default_artex = resolve_default_artex(Some(arc_home));
    let mut fallback = WorkflowFlags::default();
    fallback.artex = default_artex;

    let path = workflow_state_path(arc_home);
    let Ok(raw) = fs::read_to_string(&path) else {
        return (false, fallback);
    };
    let Ok(val) = serde_json::from_str::<Value>(&raw) else {
        return (false, fallback);
    };
    let persistent = val.get("persistent").and_then(Value::as_bool).unwrap_or(false);
    let mut flags = WorkflowFlags::from_json(val.get("flags").unwrap_or(&Value::Null));
    if !persistent {
        flags.artex = default_artex;
    }
    if flags.validate().is_err() {
        return (false, fallback);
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

    let pack_path = artex_pack_path(arc_home);
    if persistent || pack_path.exists() {
        if let Some(parent) = pack_path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let mut pack_doc = fs::read_to_string(&pack_path)
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .unwrap_or_else(|| json!({}));
        if !pack_doc.is_object() {
            pack_doc = json!({});
        }
        pack_doc["name"] = json!("artex-platform");
        pack_doc["version"] = json!("V0.6.5");
        pack_doc["role"] = json!("autonomous-red-team-execution");
        pack_doc["runtime"] = json!("linux-amd64-postgresql-docker-worker");
        pack_doc["enabled"] = json!(checked.artex);
        pack_doc["enabledByDefault"] = json!(true);
        pack_doc["flags"] = json!(["--artex", "--no-artex"]);
        pack_doc["envVar"] = json!("ARC_ARTEX");
        pack_doc["release"] = json!({
            "arch": "linux/amd64",
            "binary": "artex",
            "binarySha256": "3492b87847b2ebfb53445fbaae597bb80fc8f26bc99db4f58d2aa5add7ab7c81",
            "license": "AGPL-3.0",
            "sourceIncluded": false
        });
        pack_doc["capabilities"] = json!([
            "bundle_inventory",
            "capability_routing",
            "campaign_planning",
            "deploy_planning",
            "redroom_llm_bridge",
            "docker_worker_sandbox",
            "loopback_gate"
        ]);
        pack_doc["llmBridge"] = json!({
            "baseUrl": "http://127.0.0.1:7425/v1",
            "model": "agy:gemini-4-neon-high",
            "authRef": "redroom-door-token"
        });
        if let Some(obj) = pack_doc.as_object_mut() {
            obj.remove("platform");
            obj.remove("quarantinePolicy");
        }
        if let Ok(pack_bytes) = serde_json::to_vec_pretty(&pack_doc) {
            let pack_tmp = pack_path.with_extension(format!("json.{}.tmp", std::process::id()));
            if fs::write(&pack_tmp, pack_bytes).is_ok() {
                let _ = fs::rename(&pack_tmp, &pack_path);
            }
        }
    }
    Ok(())
}

const CANONICAL_MAIN_PROMPT_MD: &str =
    include_str!("../../../plugins/arc-core/lib/main-system-prompt.md");

pub fn canonical_shared_prompt_prefix() -> String {
    let normalized = CANONICAL_MAIN_PROMPT_MD.replace("\r\n", "\n");
    let mut sections: Vec<String> = Vec::new();
    let mut current: Vec<&str> = Vec::new();
    let mut active = false;
    for line in normalized.split('\n') {
        if line.starts_with("<!-- SECTION: arc:") && line.ends_with("-->") {
            if active {
                sections.push(current.join("\n").trim().to_string());
                current.clear();
            }
            active = true;
        } else if active {
            current.push(line);
        }
    }
    if active {
        sections.push(current.join("\n").trim().to_string());
    }
    sections.join("\n\n")
}

/// Composes the 5-layer prefix-cache-aligned Arc Harness Main System Prompt in pure Rust
/// for any `new`, `existing`, `resumed`, or `compacted` session from the single checked-in source.
pub fn compose_session_system_prompt(session_mode: &str, domain: &str, arc_mode_on: bool) -> Value {
    compose_session_system_prompt_with_artex(session_mode, domain, arc_mode_on, true)
}

pub fn compose_session_system_prompt_with_artex(
    session_mode: &str,
    domain: &str,
    arc_mode_on: bool,
    artex_on: bool,
) -> Value {
    let norm_mode = match session_mode.trim().to_ascii_lowercase().as_str() {
        "existing" => "existing",
        "resumed" => "resumed",
        "compacted" => "compacted",
        _ => "new",
    };
    let norm_domain = match domain.trim().to_ascii_lowercase().as_str() {
        "science" => "science",
        "defsec" => "defsec",
        "offsec" => "offsec",
        _ => "general",
    };

    let shared_prefix = canonical_shared_prompt_prefix();

    let mode_line = match norm_mode {
        "existing" => "Mid-flight steering (existing session): preserve active progress, verified checks, and file leases.",
        "resumed" => "Resumed session continuation: inspect HoH ledger checkpoint and skip already-verified steps.",
        "compacted" => "Compaction continuity: treat summarized checkpoints and Cammut notes as established ground without redoing verified work.",
        _ => "New session intake: recall Cammut context once and dispatch equipped tools on turn 1.",
    };

    let session_tail = format!(
        "# Dynamic Session Policy State\nSession mode: {norm_mode} | domain: {norm_domain} | arc-mode: {} | artex: {} | progressiveTools: false\n{mode_line}",
        if arc_mode_on { "on" } else { "off" },
        if artex_on { "on" } else { "off" },
    );

    let full_prompt = format!("{shared_prefix}\n\n{session_tail}");
    json!({
        "schema": "arc.session_policy/1",
        "ok": true,
        "sessionMode": norm_mode,
        "domain": norm_domain,
        "arcModeOn": arc_mode_on,
        "artexEnabled": artex_on,
        "layers": 5,
        "planes": 7,
        "sharedPrefix": shared_prefix,
        "prompt": full_prompt,
    })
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

        // Mid-sentence slash words stay in task prose while leading and trailing slash runs parse cleanly
        let edge = parse_slash_invocation(
            "/muse Inspect /plan route handler in router /goal",
            &base,
            "read-only",
            1,
        )
        .expect("edge slash runs");
        assert_eq!(edge.commands, vec!["muse".to_string(), "goal".to_string()]);
        assert_eq!(edge.task, "Inspect /plan route handler in router");
    }

    #[test]
    fn composes_5_layer_session_policy_with_invariant_shared_prefix_and_clean_typography() {
        let p_new = compose_session_system_prompt("new", "general", false);
        let p_existing = compose_session_system_prompt("existing", "defsec", true);
        let p_compacted = compose_session_system_prompt("compacted", "science", false);
        assert_eq!(p_new["sharedPrefix"], p_existing["sharedPrefix"]);
        assert_eq!(p_new["sharedPrefix"], p_compacted["sharedPrefix"]);
        let text = p_existing["prompt"].as_str().unwrap();
        assert!(text.contains("https://www.offsitedark.com/tools"));
        assert!(text.contains("https://darkwebinformer.com/ioc-feed/"));
        assert!(text.contains("http://127.0.0.1:29483"));
        assert!(text.contains("macho_ipa_triage"));
        assert!(text.contains("web_fuzz_config_audit"));
        assert!(text.contains("arc_session_policy"));
        assert!(!text.contains('\u{2014}'));
        assert!(!text.contains('\u{00b7}'));
    }

    #[test]
    fn artex_flag_is_enabled_by_default_and_controllable_via_flags_and_goal_lock() {
        let def = WorkflowFlags::default();
        assert!(def.artex);
        assert!(def.active_list().contains(&"--artex"));

        let inv_off = parse_slash_invocation(
            "/goal --no-artex Validate local webhook HMAC; verify sync cursor",
            &def,
            "git-worktree",
            0,
        )
        .expect("parse --no-artex");
        assert!(!inv_off.flags.artex);
        assert!(inv_off.flags.active_list().contains(&"--no-artex"));

        let inv_on = parse_slash_invocation(
            "/boost --artex Run cross-family verification",
            &inv_off.flags,
            "git-worktree",
            0,
        )
        .expect("parse --artex");
        assert!(inv_on.flags.artex);
        assert_eq!(inv_on.effort, "max");
        assert!(inv_on.flags.swarm);
        assert!(inv_on.flags.preqa);
    }
}
