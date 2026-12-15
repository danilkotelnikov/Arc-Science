use std::collections::HashMap;

pub const ROLES: [&str; 8] = [
    "lead",
    "framer",
    "scout",
    "builder",
    "lean-prover",
    "checker",
    "red-team",
    "archivist",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LeaseState {
    Pass,
    FailLeaseConflict,
    FailNotHolder,
    FailBadLeaseArgs,
}

impl LeaseState {
    pub fn as_str(&self) -> &'static str {
        match self {
            LeaseState::Pass => "pass",
            LeaseState::FailLeaseConflict => "fail_lease_conflict",
            LeaseState::FailNotHolder => "fail_not_holder",
            LeaseState::FailBadLeaseArgs => "fail_bad_lease_args",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LeaseOutcome {
    pub ok: bool,
    pub state: String,
    pub released: bool,
}

impl LeaseOutcome {
    fn from_state(state: LeaseState, ok: bool, released: bool) -> Self {
        Self {
            ok,
            state: state.as_str().to_string(),
            released,
        }
    }
}

pub fn normalize_lease_path(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }

    let replaced = trimmed.replace('\\', "/");
    if replaced.starts_with('/') {
        return None;
    }

    let bytes = replaced.as_bytes();
    if bytes.len() >= 2 && bytes[1] == b':' && bytes[0].is_ascii_alphabetic() {
        return None;
    }

    let mut stack: Vec<&str> = Vec::new();
    for part in replaced.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                stack.pop()?;
            }
            seg => stack.push(seg),
        }
    }

    if stack.is_empty() {
        return None;
    }

    Some(stack.join("/"))
}

#[derive(Debug, Default, Clone)]
pub struct FileLeaseTable {
    holders: HashMap<String, String>,
}

impl FileLeaseTable {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn acquire(&mut self, path: &str, role: &str, agent: &str) -> LeaseOutcome {
        let role_trim = role.trim();
        let agent_trim = agent.trim();
        if !ROLES.contains(&role_trim) || agent_trim.is_empty() {
            return LeaseOutcome::from_state(LeaseState::FailBadLeaseArgs, false, false);
        }

        let Some(norm_path) = normalize_lease_path(path) else {
            return LeaseOutcome::from_state(LeaseState::FailBadLeaseArgs, false, false);
        };

        if let Some(current_holder) = self.holders.get(&norm_path) {
            if current_holder == agent_trim {
                return LeaseOutcome::from_state(LeaseState::Pass, true, false);
            }
            return LeaseOutcome::from_state(LeaseState::FailLeaseConflict, false, false);
        }

        self.holders.insert(norm_path, agent_trim.to_string());
        LeaseOutcome::from_state(LeaseState::Pass, true, false)
    }

    pub fn release(&mut self, path: &str, agent: &str) -> LeaseOutcome {
        let agent_trim = agent.trim();
        let Some(norm_path) = normalize_lease_path(path) else {
            return LeaseOutcome::from_state(LeaseState::FailBadLeaseArgs, false, false);
        };

        if agent_trim.is_empty() {
            return LeaseOutcome::from_state(LeaseState::FailBadLeaseArgs, false, false);
        }

        match self.holders.get(&norm_path) {
            Some(holder) if holder == agent_trim => {
                self.holders.remove(&norm_path);
                LeaseOutcome::from_state(LeaseState::Pass, true, true)
            }
            _ => LeaseOutcome::from_state(LeaseState::FailNotHolder, false, false),
        }
    }
}

pub fn integrator_commit(role: &str) -> LeaseOutcome {
    if role.trim() == "integrator" {
        LeaseOutcome {
            ok: true,
            state: "pass".to_string(),
            released: false,
        }
    } else {
        LeaseOutcome {
            ok: false,
            state: "fail_non_integrator_commit".to_string(),
            released: false,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CrossFamilyVerdict {
    pub builder_family: String,
    pub checker_family: String,
    pub builder_id: String,
    pub checker_id: String,
    pub verdict: String,
}

pub fn check_cross_family_verdict(
    builder_family: &str,
    checker_family: &str,
    builder_id: &str,
    checker_id: &str,
) -> String {
    let bf = builder_family.trim().to_ascii_lowercase();
    let cf = checker_family.trim().to_ascii_lowercase();
    let bi = builder_id.trim();
    let ci = checker_id.trim();

    if bf.is_empty() || cf.is_empty() {
        return "fail_missing_family".to_string();
    }
    if !bi.is_empty() && bi == ci {
        return "fail_self_review".to_string();
    }
    if bf == cf {
        return "fail_same_family_verdict".to_string();
    }
    "pass".to_string()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Usage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cached_tokens: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SubagentCall {
    pub role: String,
    pub route: String,
    pub max_tokens: Option<u64>,
    pub usage: Usage,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TokenRow {
    pub total_tokens: u64,
    pub cached_tokens: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
}

pub fn enforce_subagent_call(call: &SubagentCall) -> (String, Option<TokenRow>) {
    if call.role.trim().is_empty() {
        return ("fail_bad_role".to_string(), None);
    }

    let Some(max) = call.max_tokens else {
        return ("fail_missing_max_tokens".to_string(), None);
    };
    if max == 0 {
        return ("fail_missing_max_tokens".to_string(), None);
    }

    if call.usage.output_tokens > max {
        return ("fail_over_max_tokens".to_string(), None);
    }

    let row = TokenRow {
        total_tokens: call.usage.input_tokens.saturating_add(call.usage.output_tokens),
        cached_tokens: call.usage.cached_tokens,
        input_tokens: call.usage.input_tokens,
        output_tokens: call.usage.output_tokens,
    };

    ("pass".to_string(), Some(row))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_roles_list() {
        assert_eq!(ROLES.len(), 8);
        assert_eq!(
            ROLES,
            [
                "lead",
                "framer",
                "scout",
                "builder",
                "lean-prover",
                "checker",
                "red-team",
                "archivist"
            ]
        );
    }

    #[test]
    fn test_lease_lifecycle_and_normalization() {
        let mut table = FileLeaseTable::new();

        let bad = table.acquire("src/main.rs", "unknown-role", "agent-1");
        assert!(!bad.ok);
        assert_eq!(bad.state, "fail_bad_lease_args");

        let esc = table.acquire("../escape.rs", "builder", "agent-1");
        assert!(!esc.ok);
        assert_eq!(esc.state, "fail_bad_lease_args");

        let acq = table.acquire("src/./sub/../lib.rs", "builder", "agent-1");
        assert!(acq.ok);
        assert_eq!(acq.state, "pass");

        let conflict = table.acquire("src/lib.rs", "builder", "agent-2");
        assert!(!conflict.ok);
        assert_eq!(conflict.state, "fail_lease_conflict");

        let wrong_rel = table.release("src/lib.rs", "agent-2");
        assert!(!wrong_rel.ok);
        assert!(!wrong_rel.released);
        assert_eq!(wrong_rel.state, "fail_not_holder");

        let ok_rel = table.release("src/lib.rs", "agent-1");
        assert!(ok_rel.ok);
        assert!(ok_rel.released);
        assert_eq!(ok_rel.state, "pass");

        assert!(integrator_commit("integrator").ok);
        assert!(!integrator_commit("builder").ok);
    }

    #[test]
    fn test_cross_family_verdicts() {
        assert_eq!(
            check_cross_family_verdict("openai", "anthropic", "b1", "c1"),
            "pass"
        );
        assert_eq!(
            check_cross_family_verdict("OpenAI", "openai", "b1", "c1"),
            "fail_same_family_verdict"
        );
        assert_eq!(
            check_cross_family_verdict("openai", "anthropic", "same-id", "same-id"),
            "fail_self_review"
        );
        assert_eq!(
            check_cross_family_verdict("", "anthropic", "b1", "c1"),
            "fail_missing_family"
        );
    }

    #[test]
    fn test_subagent_budget_enforcement() {
        let missing_max = SubagentCall {
            role: "builder".to_string(),
            route: "openai/gpt-5".to_string(),
            max_tokens: None,
            usage: Usage {
                input_tokens: 100,
                output_tokens: 50,
                cached_tokens: 10,
            },
        };
        let (status, row) = enforce_subagent_call(&missing_max);
        assert_eq!(status, "fail_missing_max_tokens");
        assert!(row.is_none());

        let over_out = SubagentCall {
            role: "builder".to_string(),
            route: "openai/gpt-5".to_string(),
            max_tokens: Some(100),
            usage: Usage {
                input_tokens: 200,
                output_tokens: 150,
                cached_tokens: 20,
            },
        };
        let (status, row) = enforce_subagent_call(&over_out);
        assert_eq!(status, "fail_over_max_tokens");
        assert!(row.is_none());

        let valid = SubagentCall {
            role: "checker".to_string(),
            route: "anthropic/claude".to_string(),
            max_tokens: Some(500),
            usage: Usage {
                input_tokens: 1200,
                output_tokens: 300,
                cached_tokens: 400,
            },
        };
        let (status, row) = enforce_subagent_call(&valid);
        assert_eq!(status, "pass");
        let r = row.expect("expected token row");
        assert_eq!(r.total_tokens, 1500);
        assert_eq!(r.cached_tokens, 400);
    }
}