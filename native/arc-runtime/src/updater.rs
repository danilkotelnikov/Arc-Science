#![forbid(unsafe_code)]

use serde_json::{json, Value};
use std::cmp::Ordering;
use std::fs;
use std::path::{Path, PathBuf};

/// Official built-in Cordis plugins shipped with Arc Harness (parity with tools/doctor.mjs and updater.js).
pub const BUILTIN_PLUGINS: [&str; 11] = [
    "arc-a2api",
    "arc-arxloit",
    "arc-core",
    "arc-hoh",
    "arc-mermaid",
    "arc-mode",
    "arc-molecullage",
    "arc-offsec",
    "arc-redroom",
    "arc-theme",
    "arc-web-crawler",
];

/// Staged updater binary stems (9 workspace binaries plus arc-gateway keeper alias).
pub const UPDATER_BINARIES: [&str; 10] = [
    "arc",
    "arc-validators",
    "arc-runtime",
    "arc-ui",
    "arc-gateway-rs",
    "arc-gateway",
    "arc-kit-mcp",
    "archer",
    "donut-browser-daemon",
    "donutbrowser",
];

fn parse_semver(raw: &str) -> ([u64; 3], u8, u64) {
    let trimmed = raw.trim().strip_prefix('v').unwrap_or(raw.trim());
    let (core, pre_str) = match trimmed.split_once('-') {
        Some((c, p)) => (c, Some(p)),
        None => (trimmed, None),
    };
    let mut nums = [0u64; 3];
    for (idx, seg) in core.split('.').take(3).enumerate() {
        nums[idx] = seg.parse::<u64>().unwrap_or(0);
    }
    let (stage, pre_num) = match pre_str {
        None => (2u8, 0u64),
        Some(p) => {
            if let Some(n) = p.strip_prefix("beta.") {
                (1u8, n.parse::<u64>().unwrap_or(0))
            } else if let Some(n) = p.strip_prefix("alpha.") {
                (0u8, n.parse::<u64>().unwrap_or(0))
            } else {
                (0u8, 0u64)
            }
        }
    };
    (nums, stage, pre_num)
}

/// Compare two Arc Harness versions (`0.8.0-alpha.1 < 0.8.0-beta.1 < 0.8.0`), matching `updater.js`.
pub fn compare_versions(a: &str, b: &str) -> Ordering {
    let (an, asg, ap) = parse_semver(a);
    let (bn, bsg, bp) = parse_semver(b);
    an.cmp(&bn).then_with(|| asg.cmp(&bsg)).then_with(|| ap.cmp(&bp))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UpdateState {
    pub active: String,
    pub previous: Option<String>,
    pub pending: Option<String>,
    pub generation: u64,
}

impl UpdateState {
    fn to_json(&self) -> Value {
        json!({
            "active": self.active,
            "previous": self.previous,
            "pending": self.pending,
            "generation": self.generation,
        })
    }

    fn from_json(value: &Value) -> Result<Self, String> {
        let active = value
            .get("active")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| "update journal has no active version".to_string())?
            .to_string();
        let previous = value
            .get("previous")
            .and_then(Value::as_str)
            .map(str::to_string);
        let pending = value
            .get("pending")
            .and_then(Value::as_str)
            .map(str::to_string);
        let generation = value
            .get("generation")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        Ok(Self {
            active,
            previous,
            pending,
            generation,
        })
    }
}

pub struct UpdateJournal {
    path: PathBuf,
    state: UpdateState,
}

impl UpdateJournal {
    pub fn open(path: &Path, initial_version: &str) -> Result<Self, String> {
        if initial_version.trim().is_empty() {
            return Err("initial version must not be empty".to_string());
        }
        if path.exists() {
            let raw = fs::read_to_string(path)
                .map_err(|e| format!("failed to read update journal: {e}"))?;
            let value: Value = serde_json::from_str(&raw)
                .map_err(|e| format!("invalid update journal: {e}"))?;
            let state = UpdateState::from_json(&value)?;
            return Ok(Self {
                path: path.to_path_buf(),
                state,
            });
        }
        let journal = Self {
            path: path.to_path_buf(),
            state: UpdateState {
                active: initial_version.to_string(),
                previous: None,
                pending: None,
                generation: 0,
            },
        };
        journal.persist()?;
        Ok(journal)
    }

    pub fn state(&self) -> &UpdateState {
        &self.state
    }

    fn persist(&self) -> Result<(), String> {
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("failed to create journal directory: {e}"))?;
        }
        let temp = self.path.with_extension("json.tmp");
        let body = serde_json::to_string_pretty(&self.state.to_json())
            .map_err(|e| format!("failed to encode update journal: {e}"))?;
        fs::write(&temp, body).map_err(|e| format!("failed to write journal: {e}"))?;
        fs::rename(&temp, &self.path)
            .map_err(|e| format!("failed to replace journal: {e}"))
    }

    pub fn begin_update(&mut self, target_version: &str) -> Result<(), String> {
        self.begin_update_inner(target_version, false)
    }

    pub fn begin_update_force(&mut self, target_version: &str) -> Result<(), String> {
        self.begin_update_inner(target_version, true)
    }

    fn begin_update_inner(&mut self, target_version: &str, allow_downgrade: bool) -> Result<(), String> {
        if target_version.trim().is_empty() {
            return Err("target version must not be empty".to_string());
        }
        if self.state.pending.is_some() {
            return Err("another update is already pending".to_string());
        }
        if !allow_downgrade && compare_versions(target_version, &self.state.active) != Ordering::Greater {
            return Err(format!(
                "refusing downgrade or same-version update from {} to {}",
                self.state.active, target_version
            ));
        }
        let old = self.state.clone();
        self.state.pending = Some(target_version.to_string());
        if let Err(err) = self.persist() {
            self.state = old;
            return Err(err);
        }
        Ok(())
    }

    pub fn commit_update(&mut self) -> Result<(), String> {
        let Some(pending) = self.state.pending.clone() else {
            return Err("no update is pending".to_string());
        };
        let old = self.state.clone();
        self.state.previous = Some(self.state.active.clone());
        self.state.active = pending;
        self.state.pending = None;
        self.state.generation += 1;
        if let Err(err) = self.persist() {
            self.state = old;
            return Err(err);
        }
        Ok(())
    }

    pub fn rollback(&mut self) -> Result<(), String> {
        let Some(previous) = self.state.previous.clone() else {
            return Err("no previous generation to roll back to".to_string());
        };
        let old = self.state.clone();
        self.state.active = previous;
        self.state.previous = None;
        self.state.pending = None;
        if let Err(err) = self.persist() {
            self.state = old;
            return Err(err);
        }
        Ok(())
    }

    pub fn recover(&mut self) -> Result<bool, String> {
        if self.state.pending.is_none() {
            return Ok(false);
        }
        let old = self.state.clone();
        self.state.pending = None;
        if let Err(err) = self.persist() {
            self.state = old;
            return Err(err);
        }
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_journal(name: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        { let p = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../build/test-tmp"); let _ = std::fs::create_dir_all(&p); p }.join(format!(
            "arc_updater_{}_{}_{}.json",
            name,
            std::process::id(),
            nanos
        ))
    }

    #[test]
    fn commit_sets_previous_generation_and_reloads() {
        let path = temp_journal("commit");
        let mut journal = UpdateJournal::open(&path, "0.7.0").unwrap();
        journal.begin_update("0.8.0").unwrap();
        assert_eq!(journal.state().pending.as_deref(), Some("0.8.0"));
        journal.commit_update().unwrap();
        assert_eq!(journal.state().active, "0.8.0");
        assert_eq!(journal.state().previous.as_deref(), Some("0.7.0"));
        assert_eq!(journal.state().generation, 1);

        let reloaded = UpdateJournal::open(&path, "ignored").unwrap();
        assert_eq!(reloaded.state(), journal.state());
        let _ = fs::remove_file(&path);
    }

    #[test]
    fn recover_clears_interrupted_pending_update() {
        let path = temp_journal("recover");
        {
            let mut journal = UpdateJournal::open(&path, "0.7.0").unwrap();
            journal.begin_update("0.8.0").unwrap();
        }
        let mut journal = UpdateJournal::open(&path, "0.7.0").unwrap();
        assert_eq!(journal.state().pending.as_deref(), Some("0.8.0"));
        assert!(journal.recover().unwrap());
        assert_eq!(journal.state().pending, None);
        assert_eq!(journal.state().active, "0.7.0");
        assert!(!journal.recover().unwrap());
        let _ = fs::remove_file(&path);
    }

    #[test]
    fn rollback_restores_previous_generation_and_errors_without_one() {
        let path = temp_journal("rollback");
        let mut journal = UpdateJournal::open(&path, "0.7.0").unwrap();
        assert!(journal.rollback().is_err());
        journal.begin_update("0.8.0").unwrap();
        journal.commit_update().unwrap();
        journal.rollback().unwrap();
        assert_eq!(journal.state().active, "0.7.0");
        assert_eq!(journal.state().previous, None);
        let _ = fs::remove_file(&path);
    }

    #[test]
    fn malformed_journal_is_rejected() {
        let path = temp_journal("bad");
        fs::write(&path, "{not json").unwrap();
        assert!(UpdateJournal::open(&path, "0.7.0").is_err());
        let _ = fs::remove_file(&path);
    }

    #[test]
    fn begin_update_rejects_downgrade_and_orders_prereleases() {
        assert_eq!(compare_versions("0.8.0-alpha.1", "0.8.0-beta.1"), Ordering::Less);
        assert_eq!(compare_versions("0.8.0-beta.1", "0.8.0"), Ordering::Less);
        let path = temp_journal("downgrade");
        let mut journal = UpdateJournal::open(&path, "0.8.0").unwrap();
        assert!(journal.begin_update("0.7.0").is_err());
        assert!(journal.begin_update("0.8.0").is_err());
        assert!(journal.begin_update("0.8.1").is_ok());
        let _ = fs::remove_file(&path);
    }

    #[test]
    fn builtin_plugins_and_updater_binaries_match_release_inventory() {
        assert_eq!(BUILTIN_PLUGINS.len(), 11);
        assert!(BUILTIN_PLUGINS.contains(&"arc-offsec"));
        assert!(BUILTIN_PLUGINS.contains(&"arc-core"));
        assert!(BUILTIN_PLUGINS.contains(&"arc-hoh"));
        assert_eq!(UPDATER_BINARIES.len(), 10);
        assert!(UPDATER_BINARIES.contains(&"arc-gateway-rs"));
        assert!(UPDATER_BINARIES.contains(&"arc-gateway"));
        assert!(UPDATER_BINARIES.contains(&"arc"));
        assert!(UPDATER_BINARIES.contains(&"archer"));
    }
}
