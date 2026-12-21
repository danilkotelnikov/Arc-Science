use serde_json::Value;
use std::fs;
use std::path::Path;

pub const GATES: [&str; 5] = ["Structure", "Colour", "Typography", "Layout", "Export"];
const MAX_RECEIPT_BYTES: u64 = 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GateState {
    pub gate: &'static str,
    pub passed: bool,
    pub status: &'static str,
}

impl GateState {
    pub const fn new(gate: &'static str, passed: bool) -> Self {
        Self {
            gate,
            passed,
            status: if passed { "Passed" } else { "Not run" },
        }
    }

    pub const fn cold(gate: &'static str) -> Self {
        Self {
            gate,
            passed: false,
            status: "Not run",
        }
    }

    pub const fn with_status(gate: &'static str, passed: bool, status: &'static str) -> Self {
        Self {
            gate,
            passed,
            status,
        }
    }
}

pub fn default_gates() -> [GateState; 5] {
    [
        GateState::cold("Structure"),
        GateState::cold("Colour"),
        GateState::cold("Typography"),
        GateState::cold("Layout"),
        GateState::cold("Export"),
    ]
}

fn gate_matches_key(gate: &str, key: &str) -> bool {
    let k = key.trim();
    k.eq_ignore_ascii_case(gate) || (gate == "Colour" && k.eq_ignore_ascii_case("color"))
}

fn classify_status(raw: &str) -> Option<(&'static str, bool)> {
    let t = raw.trim();
    if t.eq_ignore_ascii_case("passed") || t.eq_ignore_ascii_case("pass") {
        Some(("Passed", true))
    } else if t.eq_ignore_ascii_case("verified") {
        Some(("Verified", true))
    } else if t.eq_ignore_ascii_case("ready") {
        Some(("Ready", true))
    } else if t.eq_ignore_ascii_case("failed") || t.eq_ignore_ascii_case("fail") {
        Some(("Failed", false))
    } else if t.eq_ignore_ascii_case("pending") {
        Some(("Pending", false))
    } else if t.eq_ignore_ascii_case("not run")
        || t.eq_ignore_ascii_case("not_run")
        || t.eq_ignore_ascii_case("not-run")
    {
        Some(("Not run", false))
    } else {
        None
    }
}

fn parse_optional_bool_field(map: &serde_json::Map<String, Value>, key: &str) -> Result<Option<bool>, ()> {
    match map.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Bool(b)) => Ok(Some(*b)),
        Some(_) => Err(()),
    }
}

fn parse_gate_entry(gate: &'static str, val: &Value) -> GateState {
    match val {
        Value::Null => GateState::cold(gate),
        Value::Bool(b) => GateState::with_status(
            gate,
            *b,
            if *b { "Passed" } else { "Failed" },
        ),
        Value::String(s) => match classify_status(s) {
            Some((label, passed)) => GateState::with_status(gate, passed, label),
            None => GateState::with_status(gate, false, "Failed"),
        },
        Value::Object(map) => {
            let Ok(passed_field) = parse_optional_bool_field(map, "passed") else {
                return GateState::with_status(gate, false, "Failed");
            };
            let Ok(ok_field) = parse_optional_bool_field(map, "ok") else {
                return GateState::with_status(gate, false, "Failed");
            };
            let bool_opt = match (passed_field, ok_field) {
                (Some(p), Some(o)) if p != o => {
                    return GateState::with_status(gate, false, "Failed");
                }
                (Some(p), _) => Some(p),
                (None, Some(o)) => Some(o),
                (None, None) => None,
            };

            let status_opt = match map.get("status") {
                None | Some(Value::Null) => None,
                Some(Value::String(s)) => match classify_status(s) {
                    Some(pair) => Some(pair),
                    None => return GateState::with_status(gate, false, "Failed"),
                },
                Some(_) => return GateState::with_status(gate, false, "Failed"),
            };

            match (bool_opt, status_opt) {
                (Some(true), None) => GateState::with_status(gate, true, "Passed"),
                (Some(false), None) => GateState::with_status(gate, false, "Failed"),
                (Some(true), Some((label, true))) => GateState::with_status(gate, true, label),
                (Some(false), Some((label, false))) => GateState::with_status(gate, false, label),
                (Some(true), Some((label, false))) => GateState::with_status(gate, false, label),
                (Some(false), Some((_label, true))) => GateState::with_status(gate, false, "Failed"),
                (None, Some((label, passed))) => GateState::with_status(gate, passed, label),
                (None, None) => GateState::with_status(gate, false, "Failed"),
            }
        }
        _ => GateState::with_status(gate, false, "Failed"),
    }
}

fn lookup_gate_in_receipt(gate: &'static str, doc: &Value) -> Option<GateState> {
    let top = doc.as_object()?;
    let mut found: Vec<GateState> = Vec::new();

    if let Some(gates_val) = top.get("gates").filter(|v| !v.is_null()) {
        match gates_val {
            Value::Object(map) => {
                for (k, v) in map {
                    if gate_matches_key(gate, k) {
                        found.push(parse_gate_entry(gate, v));
                    }
                }
            }
            Value::Array(items) => {
                for item in items {
                    if let Some(obj) = item.as_object() {
                        let name = obj
                            .get("gate")
                            .or_else(|| obj.get("id"))
                            .or_else(|| obj.get("name"))
                            .and_then(Value::as_str);
                        if let Some(n) = name {
                            if gate_matches_key(gate, n) {
                                found.push(parse_gate_entry(gate, item));
                            }
                        }
                    }
                }
            }
            _ => return None,
        }
    } else {
        for (k, v) in top {
            if !k.eq_ignore_ascii_case("gates") && gate_matches_key(gate, k) {
                found.push(parse_gate_entry(gate, v));
            }
        }
    }

    if found.is_empty() {
        return None;
    }
    if found.len() == 1 {
        return found.into_iter().next();
    }
    if found.iter().all(|g| g.passed) {
        return Some(found[0].clone());
    }
    if found.iter().all(|g| !g.passed && g.status == found[0].status) {
        return Some(found[0].clone());
    }
    Some(GateState::with_status(gate, false, "Failed"))
}

pub fn load_gates_from_home(arc_home: &Path) -> [GateState; 5] {
    let mut out = default_gates();
    let path = arc_home.join("molecullage-qa.json");
    let Ok(meta) = fs::metadata(&path) else {
        return out;
    };
    if !meta.is_file() || meta.len() > MAX_RECEIPT_BYTES {
        return out;
    };
    let Ok(raw) = fs::read_to_string(&path) else {
        return out;
    };
    let Ok(doc) = serde_json::from_str::<Value>(&raw) else {
        return out;
    };
    for slot in &mut out {
        if let Some(parsed) = lookup_gate_in_receipt(slot.gate, &doc) {
            *slot = parsed;
        }
    }
    out
}

pub fn render_panel_with_gates(gates: &[GateState; 5]) -> String {
    let mut items = String::new();
    for g in gates {
        let checked_attr = if g.passed { " checked" } else { "" };
        items.push_str(&format!(
            "<li class=\"gate-item\" data-gate=\"{gate}\"><label><input type=\"checkbox\" name=\"gate-{gate}\" value=\"{gate}\" disabled{checked}/> <span>{gate}</span></label> <span class=\"gate-status\">{status}</span></li>",
            gate = g.gate,
            checked = checked_attr,
            status = g.status
        ));
    }
    format!(
        "<section id=\"molecullage-panel\" aria-label=\"Molecullage Five-Gate Studio\"><h3>Molecullage Gates</h3><ul class=\"gate-list\">{items}</ul></section>",
        items = items
    )
}

pub fn render_panel_for_home(arc_home: &Path) -> String {
    let gates = load_gates_from_home(arc_home);
    render_panel_with_gates(&gates)
}

pub fn render_panel() -> String {
    render_panel_with_gates(&default_gates())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::env;
    use std::fs;

    #[test]
    fn panel_contains_all_five_gates_and_id() {
        let html = render_panel();
        assert!(html.contains("id=\"molecullage-panel\""));
        for gate in GATES {
            assert!(html.contains(gate), "missing gate {}", gate);
        }
    }

    #[test]
    fn cold_start_renders_all_five_gates_unchecked_and_not_run() {
        let gates = default_gates();
        for g in &gates {
            assert!(!g.passed, "cold gate {} must not be passed", g.gate);
            assert_eq!(g.status, "Not run", "cold gate {} must say Not run", g.gate);
        }
        let tmp = { let p = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../build/test-tmp"); let _ = std::fs::create_dir_all(&p); p }.join(format!("arc-ui-mol-cold-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let html = render_panel_for_home(&tmp);
        assert!(!html.contains(" checked"), "cold HTML must have zero checked boxes");
        assert!(!html.contains(">Ready<"), "cold HTML must not claim Ready");
        assert!(!html.contains(">Pending<"), "cold HTML must not claim Pending");
        assert_eq!(html.matches(">Not run<").count(), 5);
    }

    #[test]
    fn live_molecullage_qa_receipt_updates_gates_and_fails_closed_on_bad_json() {
        let tmp = { let p = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../build/test-tmp"); let _ = std::fs::create_dir_all(&p); p }.join(format!("arc-ui-mol-live-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();
        let receipt = tmp.join("molecullage-qa.json");

        fs::write(
            &receipt,
            r#"{"gates":{"Structure":true,"colour":true,"Typography":false,"Layout":{"passed":true}}}"#,
        )
        .unwrap();
        let gates = load_gates_from_home(&tmp);
        assert_eq!(gates[0], GateState::with_status("Structure", true, "Passed"));
        assert_eq!(gates[1], GateState::with_status("Colour", true, "Passed"));
        assert_eq!(gates[2], GateState::with_status("Typography", false, "Failed"));
        assert_eq!(gates[3], GateState::with_status("Layout", true, "Passed"));
        assert_eq!(gates[4], GateState::with_status("Export", false, "Not run"));

        let html = render_panel_for_home(&tmp);
        assert_eq!(html.matches(" checked").count(), 3);
        assert_eq!(html.matches(">Passed<").count(), 3);
        assert_eq!(html.matches(">Failed<").count(), 1);
        assert_eq!(html.matches(">Not run<").count(), 1);

        // Empty object or malformed JSON fails closed to all 5 Not run
        fs::write(&receipt, "{}").unwrap();
        assert!(load_gates_from_home(&tmp).iter().all(|g| !g.passed && g.status == "Not run"));
        fs::write(&receipt, "{corrupt").unwrap();
        assert!(load_gates_from_home(&tmp).iter().all(|g| !g.passed && g.status == "Not run"));

        // Array schema + "color" alias + untrusted XSS status string sanitized to static label
        fs::write(
            &receipt,
            r#"{"gates":[{"gate":"Structure","passed":true},{"id":"color","ok":true,"status":"verified"},{"name":"Export","status":"<script>alert(1)</script>"}]}"#,
        )
        .unwrap();
        let arr_html = render_panel_for_home(&tmp);
        assert!(!arr_html.contains("<script>"), "untrusted status must never render raw HTML");
        assert!(arr_html.contains(">Passed<"));
        assert!(arr_html.contains(">Verified<"));
        assert!(arr_html.contains(">Failed<"));
        assert_eq!(arr_html.matches(">Not run<").count(), 2);
        assert_eq!(arr_html.matches(" disabled").count(), 5, "gate checkboxes must be read-only disabled controls");

        // Contradictory passed/ok/status fields, duplicate Colour/color aliases, and malformed gates container fail closed
        fs::write(
            &receipt,
            r#"{
                "gates": {
                    "Structure": {"passed": false, "status": "Passed"},
                    "Colour": true,
                    "color": false,
                    "Typography": {"passed": true, "status": "Failed"},
                    "Layout": {"passed": true, "status": "<script>alert(1)</script>"},
                    "Export": {"status": "not-run"}
                }
            }"#,
        )
        .unwrap();
        let strict_gates = load_gates_from_home(&tmp);
        assert_eq!(strict_gates[0], GateState::with_status("Structure", false, "Failed"));
        assert_eq!(strict_gates[1], GateState::with_status("Colour", false, "Failed"));
        assert_eq!(strict_gates[2], GateState::with_status("Typography", false, "Failed"));
        assert_eq!(strict_gates[3], GateState::with_status("Layout", false, "Failed"));
        assert_eq!(strict_gates[4], GateState::with_status("Export", false, "Not run"));

        // Conflicting passed vs ok booleans and malformed gates container with top-level bypass attempt fail closed
        fs::write(&receipt, r#"{"gates":{"Structure":{"passed":true,"ok":false},"Layout":"Passed"}}"#).unwrap();
        let ok_conflict = load_gates_from_home(&tmp);
        assert_eq!(ok_conflict[0], GateState::with_status("Structure", false, "Failed"));
        assert_eq!(ok_conflict[3], GateState::with_status("Layout", true, "Passed"));

        fs::write(&receipt, r#"{"gates":"corrupt","Structure":true}"#).unwrap();
        assert!(load_gates_from_home(&tmp).iter().all(|g| !g.passed && g.status == "Not run"));

        let _ = fs::remove_dir_all(&tmp);
    }
}