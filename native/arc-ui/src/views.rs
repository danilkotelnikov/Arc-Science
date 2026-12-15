use crate::mermaid;
use crate::molecullage;
use crate::palette;

pub const CONSOLE_VIEWS: [&str; 6] = [
    "Research",
    "Memory",
    "Cammut",
    "Figures",
    "Prose",
    "Status",
];

pub fn render_shell() -> String {
    let css_vars = palette::palette_css();
    let sample_svg = mermaid::render_svg("A[Start] --> B[Check]")
        .unwrap_or_else(|_| "<svg></svg>".to_string());
    let molecullage_html = molecullage::render_panel();

    let mut view_tabs = String::new();
    let mut view_panels = String::new();
    for (idx, view_name) in CONSOLE_VIEWS.iter().enumerate() {
        let active_class = if idx == 0 { " tab-btn active" } else { " tab-btn" };
        let selected = if idx == 0 { "true" } else { "false" };
        let hidden_attr = if idx == 0 { "" } else { " hidden" };
        view_tabs.push_str(&format!(
            "<button type=\"button\" class=\"{cls}\" data-view=\"{name}\" aria-selected=\"{sel}\">{name}</button>",
            cls = active_class,
            name = view_name,
            sel = selected
        ));

        let extra_body = if *view_name == "Figures" {
            format!(
                "<div class=\"figures-box\"><p>Deterministic flow preview (A[Start] --&gt; B[Check]):</p><div id=\"mermaid-preview\">{svg}</div><button type=\"button\" id=\"refresh-mermaid-btn\">Reload from /api/mermaid</button></div>",
                svg = sample_svg
            )
        } else if *view_name == "Status" {
            "<div class=\"status-box\"><p>Live loopback status from <code>/api/status</code>:</p><button type=\"button\" id=\"refresh-status-btn\">Refresh Status</button><pre id=\"status-output\">Loading /api/status...</pre></div>".to_string()
        } else {
            format!(
                "<p class=\"placeholder-copy\">{name} console view placeholder panel for R5a loopback shell.</p>",
                name = view_name
            )
        };

        view_panels.push_str(&format!(
            "<div class=\"view-panel\" data-view-panel=\"{name}\"{hidden}><h2>{name}</h2>{body}</div>",
            name = view_name,
            hidden = hidden_attr,
            body = extra_body
        ));
    }

    format!(
        "<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\"/>\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"/>\n<title>Arc Harness — Console</title>\n<style>\n{css_vars}\n* {{ box-sizing: border-box; }}\nbody {{\n  margin: 0;\n  background: var(--bg, {paper});\n  color: var(--fg, {dark});\n  font-family: Geist, ui-sans-serif, system-ui, -apple-system, sans-serif;\n}}\n@media (prefers-color-scheme: dark) {{\n  body:not([data-theme]) {{ background: {dark}; color: {paper}; }}\n}}\n@keyframes introProgress {{\n  from {{ width: 0%; }}\n  to {{ width: 100%; }}\n}}\n#intro-overlay {{\n  position: fixed;\n  inset: 0;\n  z-index: 999;\n  display: flex;\n  flex-direction: column;\n  align-items: center;\n  justify-content: center;\n  gap: 16px;\n  background: {dark};\n  color: {paper};\n}}\n#intro-overlay.hidden {{ display: none; }}\n.intro-track {{\n  width: 260px;\n  height: 6px;\n  border-radius: 3px;\n  background: {accent};\n  overflow: hidden;\n}}\n.intro-bar {{\n  height: 100%;\n  width: 0%;\n  background: {sand};\n  animation: introProgress 7.4s linear forwards;\n}}\n.topbar {{\n  display: flex;\n  align-items: center;\n  justify-content: space-between;\n  padding: 12px 18px;\n  border-bottom: 1px solid var(--border, #d8d1c5);\n  background: var(--panel, #f3f0ea);\n}}\n.shell-grid {{\n  display: grid;\n  grid-template-columns: 220px 1fr 290px;\n  min-height: calc(100vh - 54px);\n}}\n.pane {{\n  padding: 14px;\n  border-right: 1px solid var(--border, #d8d1c5);\n  background: var(--panel, #f3f0ea);\n}}\n.pane-right {{ border-right: none; border-left: 1px solid var(--border, #d8d1c5); }}\n.pane-center {{ background: var(--bg, {paper}); }}\n.view-tabs, .side-tabs {{ display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 12px; }}\nbutton {{\n  cursor: pointer;\n  border: 1px solid {accent};\n  background: {paper};\n  color: {dark};\n  padding: 6px 10px;\n  border-radius: 4px;\n  font-family: inherit;\n}}\nbutton.active {{ background: {accent}; color: {paper}; }}\n.session-list {{ list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 8px; }}\n.session-item {{ padding: 8px; border: 1px solid {sand}; border-radius: 4px; }}\n.gate-list {{ list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 6px; }}\n.gate-item {{ display: flex; justify-content: space-between; align-items: center; padding: 4px 6px; border: 1px solid {sand}; border-radius: 4px; }}\npre {{ background: #26231f; color: #faf9f6; padding: 10px; border-radius: 4px; overflow: auto; }}\n</style>\n</head>\n<body data-theme=\"paper\">\n<div id=\"intro-overlay\" role=\"dialog\" aria-label=\"Arc Harness Intro\">\n  <svg width=\"64\" height=\"64\" viewBox=\"0 0 64 64\" aria-hidden=\"true\">\n    <polygon points=\"32,6 56,20 56,44 32,58 8,44 8,20\" fill=\"none\" stroke=\"#a89272\" stroke-width=\"3\"/>\n    <polyline points=\"8,20 32,34 56,20\" fill=\"none\" stroke=\"#a89272\" stroke-width=\"3\"/>\n    <line x1=\"32\" y1=\"34\" x2=\"32\" y2=\"58\" stroke=\"#a89272\" stroke-width=\"3\"/>\n  </svg>\n  <div>Arc Harness</div>\n  <div class=\"intro-track\"><div class=\"intro-bar\"></div></div>\n  <button type=\"button\" id=\"skip-intro-btn\">Skip intro</button>\n</div>\n<header class=\"topbar\">\n  <strong>Arc Harness</strong>\n  <button type=\"button\" id=\"theme-toggle-btn\">Toggle Theme (Paper/Dark)</button>\n</header>\n<div class=\"shell-grid\">\n  <aside class=\"pane pane-left\" aria-label=\"Sessions\">\n    <h3>Sessions</h3>\n    <ul class=\"session-list\">\n      <li class=\"session-item\">Session 01 — R5a Shell</li>\n      <li class=\"session-item\">Session 02 — Mermaid Flow</li>\n      <li class=\"session-item\">Session 03 — Gate Audit</li>\n    </ul>\n  </aside>\n  <main class=\"pane-center\" aria-label=\"Main Console\">\n    <nav class=\"view-tabs\" aria-label=\"Console Views\">{view_tabs}</nav>\n    <section id=\"console-stage\">{view_panels}</section>\n  </main>\n  <aside class=\"pane pane-right\" aria-label=\"Inspector\">\n    <div class=\"side-tabs\" role=\"tablist\">\n      <button type=\"button\" class=\"side-tab active\" data-side-tab=\"Trace\">Trace</button>\n      <button type=\"button\" class=\"side-tab\" data-side-tab=\"Files\">Files</button>\n      <button type=\"button\" class=\"side-tab\" data-side-tab=\"Terminal\">Terminal</button>\n    </div>\n    <div class=\"side-panel\" data-side-panel=\"Trace\"><p>Trace log ready (R5a loopback).</p></div>\n    <div class=\"side-panel\" data-side-panel=\"Files\" hidden><p>Workspace files: Cargo.toml, src/lib.rs, src/main.rs</p></div>\n    <div class=\"side-panel\" data-side-panel=\"Terminal\" hidden><p>Terminal stub active (process runner scheduled for R5b).</p></div>\n    {molecullage_html}\n  </aside>\n</div>\n<script>\n(function() {{\n  window.__AS_INTRO_ACTIVE__ = true;\n  const overlay = document.getElementById('intro-overlay');\n  const skipBtn = document.getElementById('skip-intro-btn');\n  function dismissIntro() {{\n    window.__AS_INTRO_ACTIVE__ = false;\n    if (overlay) overlay.classList.add('hidden');\n  }}\n  if (skipBtn) skipBtn.addEventListener('click', dismissIntro);\n  window.addEventListener('keydown', function(ev) {{\n    if (ev.key === 'Escape') dismissIntro();\n  }});\n  window.setTimeout(dismissIntro, 7400);\n\n  const themeBtn = document.getElementById('theme-toggle-btn');\n  if (themeBtn) {{\n    themeBtn.addEventListener('click', function() {{\n      const cur = document.body.getAttribute('data-theme') || 'paper';\n      const next = cur === 'paper' ? 'dark' : 'paper';\n      document.body.setAttribute('data-theme', next);\n    }});\n  }}\n\n  const viewBtns = Array.from(document.querySelectorAll('.tab-btn'));\n  const viewPanels = Array.from(document.querySelectorAll('.view-panel'));\n  function loadStatus() {{\n    const out = document.getElementById('status-output');\n    if (!out) return;\n    fetch('/api/status').then(r => r.text()).then(txt => {{ out.textContent = txt; }}).catch(err => {{ out.textContent = String(err); }});\n  }}\n  viewBtns.forEach(btn => {{\n    btn.addEventListener('click', function() {{\n      const target = btn.getAttribute('data-view');\n      viewBtns.forEach(b => {{\n        const isMatch = b === btn;\n        b.classList.toggle('active', isMatch);\n        b.setAttribute('aria-selected', isMatch ? 'true' : 'false');\n      }});\n      viewPanels.forEach(p => {{\n        p.hidden = p.getAttribute('data-view-panel') !== target;\n      }});\n      if (target === 'Status') loadStatus();\n    }});\n  }});\n\n  const refreshStatusBtn = document.getElementById('refresh-status-btn');\n  if (refreshStatusBtn) refreshStatusBtn.addEventListener('click', loadStatus);\n\n  const refreshMermaidBtn = document.getElementById('refresh-mermaid-btn');\n  if (refreshMermaidBtn) {{\n    refreshMermaidBtn.addEventListener('click', function() {{\n      const expr = encodeURIComponent('A[Start] --> B[Check]');\n      fetch('/api/mermaid?src=' + expr)\n        .then(r => r.text())\n        .then(svg => {{ const box = document.getElementById('mermaid-preview'); if (box) box.innerHTML = svg; }});\n    }});\n  }}\n\n  const sideBtns = Array.from(document.querySelectorAll('.side-tab'));\n  const sidePanels = Array.from(document.querySelectorAll('.side-panel'));\n  sideBtns.forEach(btn => {{\n    btn.addEventListener('click', function() {{\n      const target = btn.getAttribute('data-side-tab');\n      sideBtns.forEach(b => b.classList.toggle('active', b === btn));\n      sidePanels.forEach(p => {{ p.hidden = p.getAttribute('data-side-panel') !== target; }});\n    }});\n  }});\n}})();\n</script>\n</body>\n</html>\n",
        css_vars = css_vars,
        paper = palette::PAPER,
        dark = palette::DARK,
        accent = palette::ACCENT,
        sand = palette::SAND,
        view_tabs = view_tabs,
        view_panels = view_panels,
        molecullage_html = molecullage_html,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shell_contains_views_intro_panes_and_warm_palette() {
        let html = render_shell();
        for view in CONSOLE_VIEWS {
            assert!(html.contains(view), "missing view {}", view);
        }
        assert!(html.contains("7.4"));
        assert!(html.contains("Skip intro"));
        assert!(html.contains("Trace"));
        assert!(html.contains("Files"));
        assert!(html.contains("Terminal"));

        let lower = html.to_lowercase();
        assert!(!lower.contains("#2d6cdf"));
        assert!(!lower.contains("#0000ff"));
    }
}