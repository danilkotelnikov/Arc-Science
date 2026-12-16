#![forbid(unsafe_code)]

use serde_json::Value;

pub const SECURITY_TOOLS_JSON: &str = include_str!("../toolpacks/security-tools.json");

pub fn manifest() -> Result<Value, String> {
    serde_json::from_str(SECURITY_TOOLS_JSON).map_err(|e| format!("invalid security-tools manifest: {e}"))
}

pub fn tools() -> Result<Vec<Value>, String> {
    let value = manifest()?;
    Ok(value
        .get("tools")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default())
}

pub fn summary() -> Value {
    match tools() {
        Ok(list) => {
            let ready = list.iter().filter(|t| t.get("status").and_then(Value::as_str) == Some("ready")).count();
            let invalid = list.len().saturating_sub(ready);
            serde_json::json!({
                "count": list.len(),
                "ready": ready,
                "invalid": invalid,
                "tools": list,
            })
        }
        Err(err) => serde_json::json!({ "count": 0, "error": err }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    #[test]
    fn embeds_all_thirteen_requested_tools() {
        let list = tools().unwrap();
        assert_eq!(list.len(), 13);
        let names: Vec<String> = list
            .iter()
            .map(|t| t.get("id").and_then(Value::as_str).unwrap_or("").to_string())
            .collect();
        for expected in [
            "vulnx", "radamsa", "rustbuster", "feroxbuster", "gobuster", "ffuf", "dirsearch",
            "exploitarium", "jaeles", "Striker", "tsunami-security-scanner", "clusterd", "droopescan",
        ] {
            assert!(names.iter().any(|n| n == expected), "missing {expected}");
        }
    }

    #[test]
    fn archive_files_are_present_and_non_empty_except_marked_invalid() {
        for tool in tools().unwrap() {
            let archive = tool["archive"].as_str().unwrap();
            let rel = archive.trim_start_matches("archives/");
            let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("toolpacks").join("archives").join(rel);
            assert!(path.exists(), "missing archive for {}", tool["id"]);
            let len = std::fs::metadata(&path).unwrap().len();
            if tool["status"] == "ready" {
                assert!(len > 0, "empty archive for {}", tool["id"]);
            } else {
                assert_eq!(tool["status"], "invalid-archive");
                assert_eq!(len, 0);
            }
        }
    }
}
