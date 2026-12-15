pub const GATES: [&str; 5] = ["Structure", "Colour", "Typography", "Layout", "Export"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GateState {
    pub gate: &'static str,
    pub passed: bool,
}

impl GateState {
    pub const fn new(gate: &'static str, passed: bool) -> Self {
        Self { gate, passed }
    }
}

pub fn default_gates() -> [GateState; 5] {
    [
        GateState::new("Structure", true),
        GateState::new("Colour", true),
        GateState::new("Typography", true),
        GateState::new("Layout", true),
        GateState::new("Export", false),
    ]
}

pub fn render_panel() -> String {
    let gates = default_gates();
    let mut items = String::new();
    for g in &gates {
        let checked_attr = if g.passed { " checked" } else { "" };
        let status_label = if g.passed { "Ready" } else { "Pending" };
        items.push_str(&format!(
            "<li class=\"gate-item\" data-gate=\"{gate}\"><label><input type=\"checkbox\" name=\"gate-{gate}\" value=\"{gate}\"{checked}/> <span>{gate}</span></label> <span class=\"gate-status\">{status}</span></li>",
            gate = g.gate,
            checked = checked_attr,
            status = status_label
        ));
    }
    format!(
        "<section id=\"molecullage-panel\" aria-label=\"Molecullage Five-Gate Studio\"><h3>Molecullage Gates</h3><ul class=\"gate-list\">{items}</ul></section>",
        items = items
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn panel_contains_all_five_gates_and_id() {
        let html = render_panel();
        assert!(html.contains("id=\"molecullage-panel\""));
        for gate in GATES {
            assert!(html.contains(gate), "missing gate {}", gate);
        }
    }
}