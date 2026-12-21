use crate::gates::infer_known_family;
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

pub const WRITABLE_ROLES: [&str; 4] = ["lead", "builder", "lean-prover", "integrator"];
pub const READONLY_ROLES: [&str; 5] = ["framer", "scout", "checker", "red-team", "archivist"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LeaseState {
    Pass,
    FailLeaseConflict,
    FailNotHolder,
    FailReadonlyRole,
    FailBadLeaseArgs,
}

impl LeaseState {
    pub fn as_str(&self) -> &'static str {
        match self {
            LeaseState::Pass => "pass",
            LeaseState::FailLeaseConflict => "fail_lease_conflict",
            LeaseState::FailNotHolder => "fail_not_holder",
            LeaseState::FailReadonlyRole => "fail_readonly_role_lease",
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

    Some(stack.join("/").to_ascii_lowercase())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LeaseEntry {
    pub holder: String,
    pub role: String,
    pub expires_at_ms: Option<u64>,
}

#[derive(Debug, Default, Clone)]
pub struct FileLeaseTable {
    holders: HashMap<String, LeaseEntry>,
}

impl FileLeaseTable {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn sweep_expired(&mut self, now_ms: u64) -> usize {
        let before = self.holders.len();
        self.holders
            .retain(|_, entry| entry.expires_at_ms.is_none_or(|exp| now_ms <= exp));
        before.saturating_sub(self.holders.len())
    }

    pub fn acquire(&mut self, path: &str, role: &str, agent: &str) -> LeaseOutcome {
        self.acquire_with_ttl(path, role, agent, 0, None)
    }

    pub fn acquire_with_ttl(
        &mut self,
        path: &str,
        role: &str,
        agent: &str,
        now_ms: u64,
        ttl_ms: Option<u64>,
    ) -> LeaseOutcome {
        let role_trim = role.trim().to_ascii_lowercase();
        let agent_trim = agent.trim();
        if agent_trim.is_empty() || role_trim.is_empty() {
            return LeaseOutcome::from_state(LeaseState::FailBadLeaseArgs, false, false);
        }
        if READONLY_ROLES.contains(&role_trim.as_str()) {
            return LeaseOutcome::from_state(LeaseState::FailReadonlyRole, false, false);
        }
        if !WRITABLE_ROLES.contains(&role_trim.as_str()) {
            return LeaseOutcome::from_state(LeaseState::FailBadLeaseArgs, false, false);
        }

        let Some(norm_path) = normalize_lease_path(path) else {
            return LeaseOutcome::from_state(LeaseState::FailBadLeaseArgs, false, false);
        };

        self.sweep_expired(now_ms);

        if let Some(current) = self.holders.get(&norm_path) {
            if current.holder != agent_trim {
                return LeaseOutcome::from_state(LeaseState::FailLeaseConflict, false, false);
            }
        }

        let expires_at_ms = ttl_ms.filter(|&t| t > 0).map(|t| now_ms.saturating_add(t));
        self.holders.insert(
            norm_path,
            LeaseEntry {
                holder: agent_trim.to_string(),
                role: role_trim,
                expires_at_ms,
            },
        );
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
            Some(entry) if entry.holder == agent_trim => {
                self.holders.remove(&norm_path);
                LeaseOutcome::from_state(LeaseState::Pass, true, true)
            }
            _ => LeaseOutcome::from_state(LeaseState::FailNotHolder, false, false),
        }
    }

    pub fn release_all_for_agent(&mut self, agent: &str) -> usize {
        let agent_trim = agent.trim();
        if agent_trim.is_empty() {
            return 0;
        }
        let before = self.holders.len();
        self.holders.retain(|_, entry| entry.holder != agent_trim);
        before.saturating_sub(self.holders.len())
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
    let raw_bf = builder_family.trim().to_ascii_lowercase();
    let raw_cf = checker_family.trim().to_ascii_lowercase();
    let bi = builder_id.trim();
    let ci = checker_id.trim();

    if raw_bf.is_empty() || raw_cf.is_empty() {
        return "fail_missing_family".to_string();
    }
    if !bi.is_empty() && bi == ci {
        return "fail_self_review".to_string();
    }
    let bf = infer_known_family(&raw_bf).unwrap_or(raw_bf.as_str());
    let cf = infer_known_family(&raw_cf).unwrap_or(raw_cf.as_str());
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
    let role_trim = call.role.trim();
    if role_trim.is_empty() || (!ROLES.contains(&role_trim) && role_trim != "integrator") {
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

        // Read-only roles cannot acquire exclusive write leases
        let ro = table.acquire("src/lib.rs", "scout", "agent-scout");
        assert!(!ro.ok);
        assert_eq!(ro.state, "fail_readonly_role_lease");

        // Case-insensitive conflict + TTL expiry + orphan agent cleanup
        assert!(table
            .acquire_with_ttl("src/Engine.rs", "builder", "agent-ttl-1", 1_000, Some(5_000))
            .ok);
        assert_eq!(
            table
                .acquire_with_ttl("src/engine.rs", "builder", "agent-ttl-2", 4_000, Some(5_000))
                .state,
            "fail_lease_conflict"
        );
        assert!(table
            .acquire_with_ttl("src/engine.rs", "builder", "agent-ttl-2", 6_001, Some(5_000))
            .ok);
        assert_eq!(table.release_all_for_agent("agent-ttl-2"), 1);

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
            check_cross_family_verdict("anthropic", "claude-sonnet-5-5", "b1", "c1"),
            "fail_same_family_verdict"
        );
        assert_eq!(
            check_cross_family_verdict("meta-muse", "muse-wonder-full-1.0", "b1", "c1"),
            "fail_same_family_verdict"
        );
        assert_eq!(
            check_cross_family_verdict("muse-wonder-full-1.0", "gpt-6.3-astra", "b1", "c1"),
            "pass"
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