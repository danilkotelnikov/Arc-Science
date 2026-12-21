#![forbid(unsafe_code)]

use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

pub const MAX_ATTEMPTS: u32 = 3;
const BASE_BACKOFF_MS: u64 = 500;
const MAX_BACKOFF_MS: u64 = 30_000;

pub struct ResearchScheduler {
    path: PathBuf,
    state: Value,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn job_id(seq: u64) -> String {
    format!("job-{}-{}", now_ms(), seq)
}

impl ResearchScheduler {
    pub fn open(path: &Path) -> Result<Self, String> {
        if path.exists() {
            let raw = fs::read_to_string(path).map_err(|e| format!("failed to read research queue: {e}"))?;
            let state: Value = serde_json::from_str(&raw).map_err(|e| format!("invalid research queue: {e}"))?;
            if !state.get("jobs").map_or(false, Value::is_array) {
                return Err("research queue has no jobs array".to_string());
            }
            return Ok(Self { path: path.to_path_buf(), state });
        }
        let state = json!({ "version": 1, "seq": 0, "jobs": [] });
        let scheduler = Self { path: path.to_path_buf(), state };
        scheduler.save()?;
        Ok(scheduler)
    }

    fn save(&self) -> Result<(), String> {
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("failed to create queue directory: {e}"))?;
        }
        let temp = self.path.with_extension("json.tmp");
        let body = serde_json::to_string_pretty(&self.state).map_err(|e| format!("failed to encode queue: {e}"))?;
        fs::write(&temp, body).map_err(|e| format!("failed to write queue: {e}"))?;
        fs::rename(&temp, &self.path).map_err(|e| format!("failed to replace queue: {e}"))
    }

    pub fn enqueue(&mut self, kind: &str, query: &str, url: Option<&str>) -> Result<Value, String> {
        if kind.trim().is_empty() || kind.len() > 32 {
            return Err("invalid job kind".to_string());
        }
        if query.trim().is_empty() || query.len() > 2000 {
            return Err("invalid job query".to_string());
        }
        let seq = self.state.get("seq").and_then(Value::as_u64).unwrap_or(0) + 1;
        self.state["seq"] = json!(seq);
        let job = json!({
            "id": job_id(seq),
            "kind": kind.trim(),
            "query": query.trim(),
            "url": url.map(str::trim).filter(|s| !s.is_empty()),
            "status": "queued",
            "attempts": 0,
            "maxAttempts": MAX_ATTEMPTS,
            "createdAt": now_ms(),
            "nextAttemptAt": now_ms(),
        });
        if let Some(arr) = self.state["jobs"].as_array_mut() {
            arr.push(job.clone());
        }
        self.save()?;
        Ok(job)
    }

    pub fn list(&self) -> Vec<Value> {
        self.state.get("jobs").and_then(Value::as_array).cloned().unwrap_or_default()
    }

    pub fn claim(&mut self, now: u64) -> Result<Option<Value>, String> {
        let Some(jobs) = self.state.get_mut("jobs").and_then(Value::as_array_mut) else {
            return Ok(None);
        };
        for job in jobs.iter_mut() {
            let status = job.get("status").and_then(Value::as_str).unwrap_or("");
            let next_at = job.get("nextAttemptAt").and_then(Value::as_u64).unwrap_or(0);
            if (status == "queued" || status == "retry") && next_at <= now {
                job["status"] = json!("running");
                let attempts = job.get("attempts").and_then(Value::as_u64).unwrap_or(0) + 1;
                job["attempts"] = json!(attempts);
                job["startedAt"] = json!(now);
                let claimed = job.clone();
                self.save()?;
                return Ok(Some(claimed));
            }
        }
        Ok(None)
    }

    pub fn complete(&mut self, id: &str, result: Value) -> Result<(), String> {
        self.update(id, |job| {
            job["status"] = json!("done");
            job["result"] = result;
            job["finishedAt"] = json!(now_ms());
        })
    }

    pub fn fail(&mut self, id: &str, error: &str) -> Result<(), String> {
        let now = now_ms();
        self.update(id, |job| {
            let attempts = job.get("attempts").and_then(Value::as_u64).unwrap_or(0);
            let max_attempts = job.get("maxAttempts").and_then(Value::as_u64).unwrap_or(MAX_ATTEMPTS as u64);
            job["error"] = json!(error.chars().take(1000).collect::<String>());
            if attempts >= max_attempts {
                job["status"] = json!("failed");
                job["finishedAt"] = json!(now);
            } else {
                let shift = (attempts.saturating_sub(1)).min(5) as u32;
                let delay = BASE_BACKOFF_MS.saturating_mul(1u64 << shift).min(MAX_BACKOFF_MS);
                job["status"] = json!("retry");
                job["nextAttemptAt"] = json!(now + delay);
            }
        })
    }

    pub fn cancel(&mut self, id: &str) -> Result<(), String> {
        self.update(id, |job| {
            job["status"] = json!("cancelled");
            job["finishedAt"] = json!(now_ms());
        })
    }

    fn update<F: FnOnce(&mut Value)>(&mut self, id: &str, f: F) -> Result<(), String> {
        let Some(jobs) = self.state.get_mut("jobs").and_then(Value::as_array_mut) else {
            return Err("missing jobs".to_string());
        };
        let Some(job) = jobs.iter_mut().find(|j| j.get("id").and_then(Value::as_str) == Some(id)) else {
            return Err(format!("job not found: {id}"));
        };
        f(job);
        self.save()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_queue(name: &str) -> PathBuf {
        let nanos = now_ms();
        { let p = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../build/test-tmp"); let _ = std::fs::create_dir_all(&p); p }.join(format!("arc_research_{name}_{}_{nanos}.json", std::process::id()))
    }

    #[test]
    fn enqueue_claim_retry_complete_and_restart() {
        let path = temp_queue("lifecycle");
        let mut s = ResearchScheduler::open(&path).unwrap();
        let job = s.enqueue("web_search", "rust tls", None).unwrap();
        let id = job["id"].as_str().unwrap().to_string();
        let claimed = s.claim(u64::MAX).unwrap().unwrap();
        assert_eq!(claimed["status"], "running");
        s.fail(&id, "engine offline").unwrap();
        let jobs = s.list();
        assert_eq!(jobs[0]["status"], "retry");
        assert_eq!(jobs[0]["attempts"], 1);
        assert!(s.claim(0).unwrap().is_none());
        let claimed2 = s.claim(u64::MAX).unwrap().unwrap();
        assert_eq!(claimed2["attempts"], 2);
        s.complete(&id, json!({"ok": true})).unwrap();
        let reloaded = ResearchScheduler::open(&path).unwrap();
        assert_eq!(reloaded.list()[0]["status"], "done");
        let _ = fs::remove_file(&path);
    }

    #[test]
    fn retries_stop_at_max_attempts_and_cancel_works() {
        let path = temp_queue("fail");
        let mut s = ResearchScheduler::open(&path).unwrap();
        let id = s.enqueue("web_fetch", "https://example.com", Some("https://example.com")).unwrap()["id"].as_str().unwrap().to_string();
        for _ in 0..MAX_ATTEMPTS {
            let _ = s.claim(u64::MAX).unwrap().unwrap();
            s.fail(&id, "boom").unwrap();
        }
        assert_eq!(s.list()[0]["status"], "failed");
        let id2 = s.enqueue("web_search", "x", None).unwrap()["id"].as_str().unwrap().to_string();
        s.cancel(&id2).unwrap();
        assert_eq!(s.list()[1]["status"], "cancelled");
        let _ = fs::remove_file(&path);
    }
}
