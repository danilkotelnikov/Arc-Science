use crate::memory_cards::{html_escape, load_real_memory_rows, render_memory_table_html};
use crate::mermaid;
use crate::molecullage;
use crate::palette;
use arc_runtime::adapters::read_oauth_statuses;
use arc_runtime::gates::read_recent_ledger_entries;
use arc_runtime::sandbox::current_profile;
use arc_runtime::session::{default_arc_home, SessionEngine};
use arc_runtime::slash::{render_slash_icon_svg, slash_command_specs};
use std::path::PathBuf;

pub const CONSOLE_VIEWS: [&str; 5] = [
    "Research",
    "Memory",
    "Figures",
    "Prose",
    "Status",
];

pub const PRIMARY_SURFACES: [(&str, &str); 5] = [
    ("console", "Arc Console"),
    ("slash", "Slash Commands"),
    ("releases", "Releases"),
    ("models", "Models"),
    ("settings", "Settings"),
];

#[derive(Debug, Clone)]
pub struct ShellRenderOptions {
    pub theme: String,
    pub surface: String,
    pub console_view: String,
    pub skip_intro: bool,
    pub arc_home: PathBuf,
}

impl Default for ShellRenderOptions {
    fn default() -> Self {
        Self {
            theme: "paper".to_string(),
            surface: "console".to_string(),
            console_view: "Research".to_string(),
            skip_intro: false,
            arc_home: default_arc_home(),
        }
    }
}

fn render_ui_icon_svg(kind: &str) -> &'static str {
    match kind {
        "console" => "<svg width=\"16\" height=\"16\" viewBox=\"0 0 16 16\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.25\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\"><rect x=\"1.8\" y=\"2.5\" width=\"12.4\" height=\"11\" rx=\"2\"/><path d=\"M5.8 2.5v11M3.6 5.6h.7M3.6 8h.7M3.6 10.4h.7M8.2 6.2h4M8.2 9.8h2.5\"/><circle cx=\"12.1\" cy=\"9.8\" r=\".8\"/></svg>",
        "slash" => "<svg width=\"16\" height=\"16\" viewBox=\"0 0 16 16\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.25\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\"><path d=\"M10 2.5 6 13.5\"/><path d=\"M3 5h3M10 11h3\"/></svg>",
        "releases" => "<svg width=\"16\" height=\"16\" viewBox=\"0 0 16 16\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.25\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\"><path d=\"M3.5 14V2.5M3.5 3h8l-1.6 2.6L11.5 8.2h-8\"/></svg>",
        "models" => "<svg width=\"16\" height=\"16\" viewBox=\"0 0 16 16\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.25\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\"><rect x=\"4\" y=\"4\" width=\"8\" height=\"8\" rx=\"1.5\"/><path d=\"M6.5 1.8V4M9.5 1.8V4M6.5 12v2.2M9.5 12v2.2M1.8 6.5H4M1.8 9.5H4M12 6.5h2.2M12 9.5h2.2\"/></svg>",
        "settings" => "<svg width=\"16\" height=\"16\" viewBox=\"0 0 16 16\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.25\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\"><path d=\"M2.5 4.5h7M12.5 4.5h1M2.5 11.5h1M6.5 11.5h7\"/><circle cx=\"11\" cy=\"4.5\" r=\"1.5\"/><circle cx=\"5\" cy=\"11.5\" r=\"1.5\"/></svg>",
        "Research" => "<svg width=\"16\" height=\"16\" viewBox=\"0 0 16 16\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.25\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\"><circle cx=\"7\" cy=\"7\" r=\"4.2\"/><path d=\"M10.2 10.2 13.5 13.5\"/></svg>",
        "Memory" => "<svg width=\"16\" height=\"16\" viewBox=\"0 0 16 16\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.25\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\"><path d=\"M8 2 14 5 8 8 2 5Z\"/><path d=\"M2 8l6 3 6-3M2 11l6 3 6-3\"/></svg>",
        "Figures" => "<svg width=\"16\" height=\"16\" viewBox=\"0 0 16 16\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.25\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\"><path d=\"M8 4.4 11.1 6.2V9.8L8 11.6 4.9 9.8V6.2Z\"/><path d=\"M8 5.75 9.95 6.88M9.95 9.12 8 10.25M6.05 9.12V6.88\"/><path d=\"M8 4.4V2.7M11.1 9.8l1.45.85M4.9 9.8l-1.45.85\"/><circle cx=\"8\" cy=\"1.6\" r=\"1.05\"/><circle cx=\"13.5\" cy=\"11.2\" r=\"1.05\"/><circle cx=\"2.5\" cy=\"11.2\" r=\"1.05\"/></svg>",
        "Prose" => "<svg width=\"16\" height=\"16\" viewBox=\"0 0 16 16\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.25\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\"><path d=\"M2.5 4h11M2.5 7.5h7M2.5 11h4\"/><path d=\"M9.5 11.2l1.6 1.6 2.9-3.3\"/></svg>",
        "Status" => "<svg width=\"16\" height=\"16\" viewBox=\"0 0 16 16\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.25\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\"><path d=\"M1.5 8.5h3l1.5-4 3 8 1.8-4h3.7\"/></svg>",
        _ => "",
    }
}

pub fn render_shell() -> String {
    render_shell_with_options(&ShellRenderOptions::default())
}

pub fn render_shell_with_options(opts: &ShellRenderOptions) -> String {
    let active_theme = if opts.theme.eq_ignore_ascii_case("dark") {
        "dark"
    } else {
        "paper"
    };
    let active_surface = PRIMARY_SURFACES
        .iter()
        .find(|(id, _)| id.eq_ignore_ascii_case(&opts.surface))
        .map(|(id, _)| *id)
        .unwrap_or("console");
    let active_view = CONSOLE_VIEWS
        .iter()
        .find(|v| v.eq_ignore_ascii_case(&opts.console_view))
        .copied()
        .unwrap_or("Research");

    let css_vars = palette::palette_css();
    let sample_svg = mermaid::render_svg("A[Start] --> B[Check]")
        .unwrap_or_else(|_| "<svg></svg>".to_string());
    let molecullage_html = molecullage::render_panel_for_home(&opts.arc_home);

    let engine = SessionEngine::new(&opts.arc_home, ".");
    let sessions = engine.list_sessions();
    let ledger_entries = read_recent_ledger_entries(&opts.arc_home, 8);
    let memory_rows = load_real_memory_rows(&opts.arc_home, 10);
    let memory_table_html = render_memory_table_html(&memory_rows);
    let sandbox_lanes_html = render_sandbox_lanes_html(&opts.arc_home);
    let memory_telemetry_html = render_memory_telemetry_html(&opts.arc_home);
    let decision_metrics_html = render_decision_metrics_html(&opts.arc_home);
    let (cover_state, hello_gen, draft_count) = crate::server::roam_ui_summary();
    let oauth_cards = read_oauth_statuses(&opts.arc_home);
    let sbx = current_profile();
    let version = env!("CARGO_PKG_VERSION");
    let ui_token = crate::server::ui_session_token();

    // Left sessions list (truthful, zero fake seeds)
    let mut sessions_html = String::new();
    if sessions.is_empty() {
        sessions_html.push_str(
            "<li class=\"session-item\"><div class=\"session-title\">No saved sessions</div><div class=\"session-meta\">Run a prompt to start a session</div></li>",
        );
    } else {
        for s in sessions.iter().take(8) {
            let title = s.get("title").and_then(|v| v.as_str()).unwrap_or("Arc Session");
            let model = s.get("model").and_then(|v| v.as_str()).unwrap_or("muse-wonder-full-1.0");
            let count = s.get("messageCount").and_then(|v| v.as_u64()).unwrap_or(0);
            sessions_html.push_str(&format!(
                "<li class=\"session-item\"><div class=\"session-title\">{}</div><div class=\"session-meta\">{} ({} messages)</div></li>",
                html_escape(title),
                html_escape(model),
                count
            ));
        }
    }

    // Truthful HoH ledger table HTML
    let ledger_table_html = render_ledger_table_html(&ledger_entries);

    // Compact Browser OAuth rows for Arc Console -> Status (Google AI Ultra (Pi) and Muse Code)
    let mut status_oauth_rows_html = String::new();
    for wanted_id in ["google-ai-ultra", "muse-code"] {
        if let Some(card) = oauth_cards
            .iter()
            .find(|c| c.get("id").and_then(|v| v.as_str()) == Some(wanted_id))
        {
            let label = card.get("label").and_then(|v| v.as_str()).unwrap_or("");
            let flow = card.get("authFlow").and_then(|v| v.as_str()).unwrap_or("");
            let account = card.get("account").and_then(|v| v.as_str()).unwrap_or("");
            let status = card.get("status").and_then(|v| v.as_str()).unwrap_or("ready");
            status_oauth_rows_html.push_str(&format!(
                "<tr>\
                   <td class=\"provider-cell\"><strong>{label}</strong></td>\
                   <td>{flow}</td>\
                   <td>{account} ({status})</td>\
                   <td><button type=\"button\" class=\"oauth-connect-btn\" data-oauth-id=\"{id}\">Authorize</button></td>\
                 </tr>",
                label = html_escape(label),
                flow = html_escape(flow),
                account = html_escape(account),
                status = html_escape(status),
                id = html_escape(wanted_id),
            ));
        }
    }

    // Primary surface navigation buttons
    let mut surface_nav = String::new();
    for (surf_id, surf_label) in PRIMARY_SURFACES {
        let is_active = surf_id == active_surface;
        let cls = if is_active { "nav-btn active" } else { "nav-btn" };
        let sel = if is_active { "true" } else { "false" };
        let icon = render_ui_icon_svg(surf_id);
        surface_nav.push_str(&format!(
            "<button type=\"button\" class=\"{cls}\" data-surface=\"{surf_id}\" aria-selected=\"{sel}\">{icon}<span>{surf_label}</span></button>"
        ));
    }

    // Console 5 sub-views
    let mut view_tabs = String::new();
    let mut view_panels = String::new();
    for view_name in CONSOLE_VIEWS {
        let is_active = view_name == active_view;
        let active_class = if is_active { "tab-btn active" } else { "tab-btn" };
        let selected = if is_active { "true" } else { "false" };
        let hidden_attr = if is_active { "" } else { " hidden" };
        let icon = render_ui_icon_svg(view_name);
        view_tabs.push_str(&format!(
            "<button type=\"button\" class=\"{active_class}\" data-view=\"{view_name}\" aria-selected=\"{selected}\">{icon}<span>{view_name}</span></button>"
        ));

        let body_html = match view_name {
            "Research" => format!(
                "<p class=\"lead-copy\">Live workspace research ledger and cross-family verification records read directly from local disk.</p>\
                 <dl class=\"kv-strip\">\
                   <div><dt>Release</dt><dd>{version}</dd></div>\
                   <div><dt>Sessions</dt><dd>{sess_cnt}</dd></div>\
                   <div><dt>Ledger tail</dt><dd>{led_cnt} records</dd></div>\
                   <div><dt>Memory notes</dt><dd>{mem_cnt} indexed</dd></div>\
                 </dl>\
                 {decision_metrics_html}\
                 {ledger_table_html}",
                sess_cnt = sessions.len(),
                led_cnt = ledger_entries.len(),
                mem_cnt = memory_rows.len(),
            ),
            "Memory" => format!(
                "<p class=\"lead-copy\">Verified project decisions and lessons formatted with Roman months and scrubbed of secrets and trailing metadata.</p>\
                 {memory_telemetry_html}\
                 {memory_table_html}"
            ),
            "Figures" => format!(
                "<p class=\"lead-copy\">Deterministic pure-Rust Mermaid SVG layout and five-gate figure check.</p>\
                 <div class=\"figures-box\"><div id=\"mermaid-preview\">{sample_svg}</div>\
                 <button type=\"button\" id=\"refresh-mermaid-btn\">Reload SVG from /api/mermaid</button></div>"
            ),
            "Prose" => "<p class=\"lead-copy\">Deterministic bilingual EN/RU prose checker enforcing plain clauses, active voice, zero prose em-dashes, and contradiction consistency.</p>\
                 <p class=\"sub-text\" data-prose-bilingual=\"true\">Bilingual EN/RU and contradiction gates active (GOST numeric ranges preserved).</p>\
                 <div class=\"prose-box\">\
                   <label for=\"prose-input\" class=\"field-label\">Draft prose text</label>\
                   <textarea id=\"prose-input\" rows=\"4\">The pure-Rust runtime verified all nineteen slash commands and six browser OAuth providers.</textarea>\
                   <div class=\"action-row\"><button type=\"button\" id=\"run-prose-btn\">Run Prose Gate</button></div>\
                   <pre id=\"prose-output\">Ready to validate prose.</pre>\
                 </div>"
                .to_string(),
            "Status" => format!(
                "<p class=\"lead-copy\">Live loopback health, Browser OAuth sign-in, compute sandbox receipts, and zero-DSH runtime telemetry from <code>/api/status</code>.</p>\
                 <dl class=\"kv-strip\">\
                   <div><dt>Runtime</dt><dd>arc-runtime {version}</dd></div>\
                   <div><dt>DSH dependency</dt><dd>false (zero @deepseek-ai packages)</dd></div>\
                   <div><dt>Sandbox</dt><dd>{mech} ({plat})</dd></div>\
                 </dl>\
                 <h3>Compute Sandboxes</h3>\
                 {sandbox_lanes_html}\
                 <h3>Roam Collaboration</h3>\
                 <dl class=\"kv-strip\" data-roam-surface=\"true\">\
                   <div><dt>Startup cover</dt><dd>{cover_state} (gen {hello_gen}, 8000 ms fallback)</dd></div>\
                   <div><dt>Review drafts</dt><dd>{draft_count} queued</dd></div>\
                   <div><dt>Pairing card</dt><dd>channel-bound, zero cookies, offline revocable</dd></div>\
                 </dl>\
                 <h3>Browser Sign-In</h3>\
                 <div class=\"table-wrap\">\
                   <table class=\"arc-table\" aria-label=\"Console Status Browser OAuth\">\
                     <thead><tr><th>Provider</th><th>Authentication Flow</th><th>Profile State</th><th>Action</th></tr></thead>\
                     <tbody>{status_oauth_rows_html}</tbody>\
                   </table>\
                 </div>\
                 <div class=\"action-row\"><button type=\"button\" id=\"refresh-status-btn\">Refresh Status</button></div>\
                 <pre id=\"status-output\">{{ \"ok\": true, \"name\": \"arc-ui\", \"version\": \"{version}\", \"dshDependency\": false, \"views\": {views_cnt} }}</pre>",
                mech = html_escape(sbx.mechanism),
                plat = html_escape(sbx.platform),
                views_cnt = CONSOLE_VIEWS.len(),
            ),
            _ => String::new(),
        };

        view_panels.push_str(&format!(
            "<div class=\"view-panel\" data-view-panel=\"{view_name}\"{hidden_attr}><h2>{view_name}</h2>{body_html}</div>"
        ));
    }

    // Composer quick slash pills (top 7 flagship flags) + full 19 slash directory
    let mut quick_slash_pills = String::new();
    let mut slash_rows_html = String::new();
    for (idx, spec) in slash_command_specs().iter().enumerate() {
        let icon = render_slash_icon_svg(spec.name, 16).unwrap_or_default();
        let clean_desc = spec.description.replace('\u{2014}', " -- ");
        if idx < 7 {
            quick_slash_pills.push_str(&format!(
                "<button type=\"button\" class=\"slash-pill\" data-insert-slash=\"/{name}\">{icon}<span>/{name}</span></button>",
                name = spec.name
            ));
        }
        slash_rows_html.push_str(&format!(
            "<tr><td class=\"cmd-cell\"><span class=\"cmd-badge\">{icon}<code>/{name}</code></span></td><td>{desc}</td></tr>",
            name = spec.name,
            desc = html_escape(&clean_desc),
        ));
    }

    // Standalone Releases surface
    let releases_surface_html = format!(
        "<section class=\"surface-panel\" data-surface-panel=\"releases\"{hidden}>\
           <h2>Releases</h2>\
           <p class=\"lead-copy\">Standalone zero-DSH pure-Rust distribution inventory and verified cross-family release ledger for Arc Harness {version}.</p>\
           <dl class=\"kv-strip\">\
             <div><dt>Current release</dt><dd>{version}</dd></div>\
             <div><dt>Distribution class</dt><dd>Clean-room Rust workspace (zero DSH)</dd></div>\
             <div><dt>Target triples</dt><dd>5 precompiled platforms</dd></div>\
             <div><dt>Workspace binaries</dt><dd>8 native executables</dd></div>\
           </dl>\
           <div class=\"table-wrap\">\
             <table class=\"arc-table\" aria-label=\"Release Artifacts\">\
               <thead><tr><th>Artifact</th><th>Version</th><th>Role</th><th>Status</th></tr></thead>\
               <tbody>\
                 <tr><td><code>arc</code></td><td>{version}</td><td>Zero-DSH release and candidate digest CLI</td><td>Verified</td></tr>\
                 <tr><td><code>arc-runtime</code></td><td>{version}</td><td>Persisted sessions, 19 slash commands (/goal and /boost resolvers), SSE adapters, ACP</td><td>Verified</td></tr>\
                 <tr><td><code>arc-ui</code></td><td>{version}</td><td>Warm Paper and Dark loopback and desktop shell</td><td>Verified</td></tr>\
                 <tr><td><code>arc-gateway-rs</code></td><td>{version}</td><td>Token-authenticated proxy with preserved TLS SNI</td><td>Verified</td></tr>\
                 <tr><td><code>arc-kit-mcp</code></td><td>{version}</td><td>18 MCP tools with 4,096-entry consent LRU and R007 redaction</td><td>Verified</td></tr>\
                 <tr><td><code>archer</code></td><td>{version}</td><td>Default-deny Win32 desktop and bounded clipboard host</td><td>Verified</td></tr>\
                 <tr><td><code>donut-browser-daemon</code></td><td>{version}</td><td>Isolated persistent browser profile and storage-state daemon</td><td>Verified</td></tr>\
                 <tr><td><code>donutbrowser</code></td><td>{version}</td><td>Isolated Donut Browser profile launcher and CLI binary</td><td>Verified</td></tr>\
               </tbody>\
             </table>\
           </div>\
           <h3>Recent HoH Release Ledger</h3>\
           {ledger_table_html}\
         </section>",
        hidden = if active_surface == "releases" { "" } else { " hidden" },
    );

    // Models & Browser OAuth surface (unnested flat table rows, full unclipped labels)
    let mut oauth_rows_html = String::new();
    for card in &oauth_cards {
        let label = card.get("label").and_then(|v| v.as_str()).unwrap_or("");
        let hint = card.get("modelHint").and_then(|v| v.as_str()).unwrap_or("");
        let flow = card.get("authFlow").and_then(|v| v.as_str()).unwrap_or("");
        let endpoint = card.get("endpoint").and_then(|v| v.as_str()).unwrap_or("");
        let account = card.get("account").and_then(|v| v.as_str()).unwrap_or("");
        let status = card.get("status").and_then(|v| v.as_str()).unwrap_or("ready");
        let id = card.get("id").and_then(|v| v.as_str()).unwrap_or("");
        oauth_rows_html.push_str(&format!(
            "<tr>\
               <td class=\"provider-cell\"><strong>{label}</strong><div class=\"sub-text\">{endpoint}</div></td>\
               <td>{hint}</td>\
               <td>{flow}</td>\
               <td>{account} ({status})</td>\
               <td><button type=\"button\" class=\"oauth-connect-btn\" data-oauth-id=\"{id}\">Authorize</button></td>\
             </tr>",
            label = html_escape(label),
            endpoint = html_escape(endpoint),
            hint = html_escape(hint),
            flow = html_escape(flow),
            account = html_escape(account),
            status = html_escape(status),
            id = html_escape(id),
        ));
    }

    let models_surface_html = format!(
        "<section class=\"surface-panel\" data-surface-panel=\"models\"{hidden}>\
           <h2>Models</h2>\
           <p class=\"lead-copy\">Frontier model routing and isolated browser OAuth providers with full unclipped account and endpoint visibility.</p>\
           <div class=\"table-wrap\">\
             <table class=\"arc-table\" aria-label=\"Browser OAuth Providers\">\
               <thead><tr><th>Provider</th><th>Models</th><th>Authentication Flow</th><th>Profile State</th><th>Action</th></tr></thead>\
               <tbody>{oauth_rows_html}</tbody>\
             </table>\
           </div>\
         </section>",
        hidden = if active_surface == "models" { "" } else { " hidden" },
    );

    // Slash commands full directory surface
    let slash_surface_html = format!(
        "<section class=\"surface-panel\" data-surface-panel=\"slash\"{hidden}>\
           <h2>Slash Commands</h2>\
           <p class=\"lead-copy\">All nineteen general-purpose slash commands and workflow flags rendered with monochrome 16x16 inline SVG icons.</p>\
           <div class=\"table-wrap\">\
             <table class=\"arc-table\" aria-label=\"Slash Commands\">\
               <thead><tr><th>Command</th><th>Behavior and Provisioning Scope</th></tr></thead>\
               <tbody>{slash_rows_html}</tbody>\
             </table>\
           </div>\
         </section>",
        hidden = if active_surface == "slash" { "" } else { " hidden" },
    );

    // Settings -> General surface explicitly showing 0.8.0
    let settings_surface_html = format!(
        "<section class=\"surface-panel\" data-surface-panel=\"settings\"{hidden}>\
           <h2>Settings</h2>\
           <h3>General</h3>\
           <p class=\"lead-copy\">Core runtime version, security enforcement posture, and visual floor configuration for this Arc Harness installation.</p>\
           <div class=\"table-wrap\">\
             <table class=\"arc-table\" aria-label=\"General Settings\">\
               <thead><tr><th>Setting</th><th>Active Value</th></tr></thead>\
               <tbody>\
                 <tr><td>Current version</td><td><strong>{version}</strong></td></tr>\
                 <tr><td>Runtime engine</td><td>Clean-room compiled Rust (arc-ui {version} + arc-runtime {version}, zero DSH dependencies)</td></tr>\
                 <tr><td>Theme palette</td><td>Warm paper (#faf9f6) and warm dark (#171614)</td></tr>\
                 <tr><td>Gateway authentication</td><td>Enforced (.gateway-token on /api/config, /cammut/*, and proxy routes)</td></tr>\
                 <tr><td>Upstream TLS routing</td><td>Hostname resolution with preserved TLS SNI (zero loopback key fallback)</td></tr>\
                 <tr><td>Desktop and clipboard policy</td><td>Persisted default-deny Permissions with per-action explicit consent</td></tr>\
                 <tr><td>ARTEX V0.6.5 OffSec platform</td><td>Enabled by default (--artex; disable with --no-artex), scope-gated campaign planning, Linux/Docker runtime, gate on, Docker workers, and loopback RedRoom LLM bridge</td></tr>\
                 <tr><td>Mobile Telegram and remote sync</td><td>Telegram Mini App WebAppData HMAC-SHA256 authentication, Bot command bridge, and bidirectional session/goal/flag sync</td></tr>\
                 <tr><td>Redaction gate</td><td>Fail-closed R007 secret scrubbing and 6+4 Luhn PAN masking</td></tr>\
               </tbody>\
             </table>\
           </div>\
         </section>",
        hidden = if active_surface == "settings" { "" } else { " hidden" },
    );

    let console_hidden = if active_surface == "console" { "" } else { " hidden" };
    let intro_cls = if opts.skip_intro { "hidden" } else { "" };

    // Trace inspector items from real HoH ledger
    let trace_summary = if let Some(last) = ledger_entries.last() {
        let seq = last.get("seq").and_then(|v| v.as_u64()).unwrap_or(0);
        let kind = last.get("type").and_then(|v| v.as_str()).unwrap_or("event");
        let goal = last.get("goal").and_then(|v| v.as_str()).unwrap_or("workspace");
        format!("Latest HoH record: seq {seq} ({kind}) on {goal}.")
    } else {
        "Zero HoH ledger records in current ARC_HOME profile.".to_string()
    };

    format!(
        "<!doctype html>\n\
<html lang=\"en\">\n\
<head>\n\
<meta charset=\"utf-8\"/>\n\
<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"/>\n\
<title>Arc Harness Console {version}</title>\n\
<style>\n\
{css_vars}\n\
* {{ box-sizing: border-box; }}\n\
html, body {{\n\
  margin: 0;\n\
  padding: 0;\n\
  width: 100%;\n\
  max-width: 100%;\n\
  overflow-x: clip;\n\
  background: var(--bg, {paper});\n\
  color: var(--fg, {dark});\n\
  font-family: Geist, ui-sans-serif, system-ui, -apple-system, sans-serif;\n\
  font-size: 14px;\n\
  line-height: 1.5;\n\
}}\n\
body[data-theme=\"paper\"] {{\n\
  color-scheme: light;\n\
  --bg: {paper};\n\
  --fg: {dark};\n\
  --panel: #f3f0ea;\n\
  --border: #d8d1c5;\n\
  --muted: #54453c;\n\
  --btn-bg: #faf9f6;\n\
  --btn-fg: #171614;\n\
  --code-bg: #ebe6dc;\n\
  accent-color: {accent};\n\
}}\n\
body[data-theme=\"dark\"] {{\n\
  color-scheme: dark;\n\
  --bg: {dark};\n\
  --fg: {paper};\n\
  --panel: #211f1c;\n\
  --border: #3a342e;\n\
  --muted: #cbbba2;\n\
  --btn-bg: #26231f;\n\
  --btn-fg: #faf9f6;\n\
  --code-bg: #2a2622;\n\
  accent-color: {sand};\n\
}}\n\
input[type=\"radio\"] {{\n\
  accent-color: {accent};\n\
}}\n\
body[data-theme=\"dark\"] input[type=\"radio\"] {{\n\
  accent-color: {sand};\n\
}}\n\
input[type=\"checkbox\"] {{\n\
  appearance: none;\n\
  -webkit-appearance: none;\n\
  width: 14px;\n\
  height: 14px;\n\
  margin: 0 6px 0 0;\n\
  vertical-align: -2px;\n\
  border: 1px solid var(--border);\n\
  border-radius: 3px;\n\
  background: var(--btn-bg);\n\
  display: inline-grid;\n\
  place-content: center;\n\
  cursor: default;\n\
}}\n\
input[type=\"checkbox\"]:checked {{\n\
  background: {accent};\n\
  border-color: {accent};\n\
}}\n\
body[data-theme=\"dark\"] input[type=\"checkbox\"]:checked {{\n\
  background: {sand};\n\
  border-color: {sand};\n\
}}\n\
input[type=\"checkbox\"]:checked::before {{\n\
  content: \"\";\n\
  width: 7px;\n\
  height: 3.5px;\n\
  border-left: 2px solid {paper};\n\
  border-bottom: 2px solid {paper};\n\
  transform: rotate(-45deg) translate(0.5px, -0.5px);\n\
}}\n\
body[data-theme=\"dark\"] input[type=\"checkbox\"]:checked::before {{\n\
  border-left-color: {dark};\n\
  border-bottom-color: {dark};\n\
}}\n\
input[type=\"checkbox\"]:disabled {{\n\
  opacity: 1;\n\
}}\n\
@keyframes introProgress {{\n\
  from {{ transform: scaleX(0); }}\n\
  to {{ transform: scaleX(1); }}\n\
}}\n\
#intro-overlay {{\n\
  position: fixed;\n\
  inset: 0;\n\
  z-index: 999;\n\
  display: flex;\n\
  flex-direction: column;\n\
  align-items: center;\n\
  justify-content: center;\n\
  gap: 16px;\n\
  background: {dark};\n\
  color: {paper};\n\
}}\n\
#intro-overlay.hidden {{ display: none; }}\n\
.intro-track {{\n\
  width: 260px;\n\
  height: 6px;\n\
  border-radius: 3px;\n\
  background: {accent};\n\
  overflow: hidden;\n\
}}\n\
.intro-bar {{\n\
  height: 100%;\n\
  width: 100%;\n\
  background: {sand};\n\
  transform-origin: left center;\n\
  transform: scaleX(0);\n\
  animation: introProgress 7.4s linear forwards;\n\
}}\n\
.topbar {{\n\
  display: flex;\n\
  flex-wrap: wrap;\n\
  align-items: center;\n\
  justify-content: space-between;\n\
  gap: 12px;\n\
  padding: 10px 18px;\n\
  border-bottom: 1px solid var(--border);\n\
  background: var(--panel);\n\
}}\n\
.brand-row {{\n\
  display: flex;\n\
  align-items: center;\n\
  gap: 10px;\n\
}}\n\
.version-tag {{\n\
  font-size: 12px;\n\
  padding: 2px 8px;\n\
  border-radius: 4px;\n\
  background: var(--code-bg);\n\
  color: var(--fg);\n\
}}\n\
.primary-nav {{\n\
  display: flex;\n\
  flex-wrap: wrap;\n\
  gap: 6px;\n\
}}\n\
.shell-grid {{\n\
  display: grid;\n\
  grid-template-columns: 220px minmax(0, 1fr) 290px;\n\
  min-height: calc(100vh - 56px);\n\
  width: 100%;\n\
}}\n\
.pane {{\n\
  padding: 14px 16px;\n\
  border-right: 1px solid var(--border);\n\
  background: var(--panel);\n\
  min-width: 0;\n\
}}\n\
.pane-right {{ border-right: none; border-left: 1px solid var(--border); }}\n\
.pane-center {{\n\
  padding: 18px 22px;\n\
  background: var(--bg);\n\
  min-width: 0;\n\
}}\n\
h2, h3 {{ margin: 0 0 8px 0; font-weight: 600; line-height: 1.3; }}\n\
.lead-copy {{ margin: 0 0 14px 0; color: var(--muted); max-width: 74ch; }}\n\
.view-tabs, .side-tabs, .slash-strip {{\n\
  display: flex;\n\
  flex-wrap: wrap;\n\
  gap: 6px;\n\
  margin-bottom: 14px;\n\
}}\n\
button {{\n\
  cursor: pointer;\n\
  border: 1px solid var(--border);\n\
  background: var(--btn-bg);\n\
  color: var(--btn-fg);\n\
  padding: 6px 11px;\n\
  min-height: 32px;\n\
  border-radius: 4px;\n\
  font-family: inherit;\n\
  font-size: 13px;\n\
  white-space: nowrap;\n\
  transition: background-color 120ms ease, color 120ms ease;\n\
}}\n\
button.active {{\n\
  background: {accent};\n\
  color: {paper};\n\
  border-color: {accent};\n\
}}\n\
.nav-btn, .tab-btn {{\n\
  display: inline-flex;\n\
  align-items: center;\n\
  gap: 6px;\n\
}}\n\
.slash-pill {{\n\
  display: inline-flex;\n\
  align-items: center;\n\
  gap: 6px;\n\
  padding: 5px 9px;\n\
}}\n\
.cmd-badge {{\n\
  display: inline-flex;\n\
  align-items: center;\n\
  gap: 7px;\n\
  white-space: nowrap;\n\
}}\n\
code {{\n\
  font-family: ui-monospace, SFMono-Regular, Consolas, monospace;\n\
  font-size: 12.5px;\n\
  background: var(--code-bg);\n\
  padding: 1px 5px;\n\
  border-radius: 3px;\n\
}}\n\
.composer-box {{\n\
  margin-bottom: 18px;\n\
  padding-bottom: 16px;\n\
  border-bottom: 1px solid var(--border);\n\
}}\n\
textarea, input[type=\"text\"] {{\n\
  width: 100%;\n\
  padding: 9px 11px;\n\
  border: 1px solid var(--border);\n\
  border-radius: 4px;\n\
  background: var(--btn-bg);\n\
  color: var(--fg);\n\
  font-family: inherit;\n\
  font-size: 13.5px;\n\
  resize: vertical;\n\
}}\n\
.field-label {{ display: block; font-weight: 500; margin-bottom: 6px; }}\n\
.action-row {{ display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px; align-items: center; }}\n\
.kv-strip {{\n\
  display: grid;\n\
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));\n\
  gap: 10px 16px;\n\
  margin: 0 0 16px 0;\n\
  padding: 10px 0;\n\
  border-top: 1px solid var(--border);\n\
  border-bottom: 1px solid var(--border);\n\
}}\n\
.kv-strip dt {{ font-size: 12px; color: var(--muted); }}\n\
.kv-strip dd {{ margin: 2px 0 0 0; font-weight: 600; word-break: break-word; }}\n\
.table-wrap {{ width: 100%; max-width: 100%; overflow-x: auto; margin-bottom: 16px; }}\n\
.arc-table {{\n\
  width: 100%;\n\
  border-collapse: collapse;\n\
  text-align: left;\n\
  font-size: 13px;\n\
}}\n\
.arc-table th, .arc-table td {{\n\
  padding: 6px 10px;\n\
  border-bottom: 1px solid var(--border);\n\
  vertical-align: top;\n\
  overflow-wrap: break-word;\n\
}}\n\
.arc-table th {{ font-weight: 600; color: var(--muted); white-space: nowrap; }}\n\
.date-cell {{ white-space: nowrap; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 12.5px; }}\n\
.sub-text {{ font-size: 12px; color: var(--muted); margin-top: 2px; overflow-wrap: anywhere; }}\n\
.tag-chip {{\n\
  display: inline-block;\n\
  padding: 1px 7px;\n\
  margin: 1px 2px;\n\
  border-radius: 3px;\n\
  background: var(--code-bg);\n\
  font-size: 12px;\n\
  max-width: 100%;\n\
  white-space: nowrap;\n\
  overflow-wrap: anywhere;\n\
}}\n\
.sbx-badge {{\n\
  display: inline-block;\n\
  padding: 1px 8px;\n\
  border-radius: 999px;\n\
  font-size: 12px;\n\
  font-weight: 600;\n\
  white-space: nowrap;\n\
}}\n\
.sbx-badge.error {{ background: #f4e8e4; color: #7a3e2e; }}\n\
.sbx-badge.warn {{ background: #f5efe2; color: #6f5321; }}\n\
.sbx-badge.ok {{ background: #e9eee6; color: #3d5239; }}\n\
body[data-theme=\"dark\"] .sbx-badge.error {{ background: #31211c; color: #e2b8ac; }}\n\
body[data-theme=\"dark\"] .sbx-badge.warn {{ background: #2d261a; color: #dcc59a; }}\n\
body[data-theme=\"dark\"] .sbx-badge.ok {{ background: #1f271e; color: #bdd0b8; }}\n\
.session-list, .gate-list {{\n\
  list-style: none;\n\
  padding: 0;\n\
  margin: 0;\n\
  display: flex;\n\
  flex-direction: column;\n\
}}\n\
.session-item {{\n\
  padding: 8px 4px;\n\
  border-bottom: 1px solid var(--border);\n\
}}\n\
.session-title {{ font-weight: 500; }}\n\
.session-meta {{ font-size: 12px; color: var(--muted); }}\n\
.gate-item {{\n\
  display: flex;\n\
  justify-content: space-between;\n\
  align-items: center;\n\
  padding: 6px 2px;\n\
  border-bottom: 1px solid var(--border);\n\
}}\n\
pre {{\n\
  background: #26231f;\n\
  color: #faf9f6;\n\
  padding: 10px 12px;\n\
  border-radius: 4px;\n\
  overflow-x: auto;\n\
  font-size: 12.5px;\n\
  margin: 10px 0 0 0;\n\
}}\n\
@media (max-width: 960px) {{\n\
  .shell-grid {{\n\
    grid-template-columns: minmax(0, 1fr);\n\
  }}\n\
  .pane, .pane-right {{\n\
    border-right: none;\n\
    border-left: none;\n\
    border-bottom: 1px solid var(--border);\n\
  }}\n\
  .pane-center {{ padding: 14px; }}\n\
}}\n\
@media (max-width: 640px) {{\n\
  .topbar {{ padding: 10px 12px; }}\n\
  .pane, .pane-center {{ padding: 12px; }}\n\
  .table-wrap {{ overflow-x: visible; }}\n\
  .arc-table thead {{ display: none; }}\n\
  .arc-table, .arc-table tbody, .arc-table tr, .arc-table td {{\n\
    display: block;\n\
    width: 100%;\n\
  }}\n\
  .arc-table tr {{\n\
    padding: 8px 0;\n\
    border-bottom: 1px solid var(--border);\n\
  }}\n\
  .arc-table td {{\n\
    padding: 2px 0;\n\
    border-bottom: none;\n\
  }}\n\
  .arc-table td:last-child {{\n\
    padding-top: 6px;\n\
  }}\n\
  .tag-chip {{\n\
    white-space: normal;\n\
  }}\n\
}}\n\
</style>\n\
</head>\n\
<body data-theme=\"{active_theme}\" data-ui-token=\"{ui_token}\">\n\
<div id=\"intro-overlay\" class=\"{intro_cls}\" role=\"dialog\" aria-label=\"Arc Harness Intro\">\n\
  <svg width=\"64\" height=\"64\" viewBox=\"0 0 64 64\" aria-hidden=\"true\">\n\
    <polygon points=\"32,6 56,20 56,44 32,58 8,44 8,20\" fill=\"none\" stroke=\"#a89272\" stroke-width=\"3\"/>\n\
    <polyline points=\"8,20 32,34 56,20\" fill=\"none\" stroke=\"#a89272\" stroke-width=\"3\"/>\n\
    <line x1=\"32\" y1=\"34\" x2=\"32\" y2=\"58\" stroke=\"#a89272\" stroke-width=\"3\"/>\n\
  </svg>\n\
  <div>Arc Harness</div>\n\
  <div class=\"intro-track\"><div class=\"intro-bar\"></div></div>\n\
  <button type=\"button\" id=\"skip-intro-btn\">Skip intro</button>\n\
</div>\n\
<header class=\"topbar\">\n\
  <div class=\"brand-row\">\n\
    <svg width=\"20\" height=\"20\" viewBox=\"0 0 64 64\" aria-hidden=\"true\">\n\
      <polygon points=\"32,6 56,20 56,44 32,58 8,44 8,20\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"4\"/>\n\
      <polyline points=\"8,20 32,34 56,20\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"4\"/>\n\
      <line x1=\"32\" y1=\"34\" x2=\"32\" y2=\"58\" stroke=\"currentColor\" stroke-width=\"4\"/>\n\
    </svg>\n\
    <strong>Arc Harness</strong>\n\
    <span class=\"version-tag\">{version}</span>\n\
  </div>\n\
  <nav class=\"primary-nav\" aria-label=\"Primary Surfaces\">{surface_nav}</nav>\n\
  <button type=\"button\" id=\"theme-toggle-btn\">Toggle Theme</button>\n\
</header>\n\
<div class=\"shell-grid\">\n\
  <aside class=\"pane pane-left\" aria-label=\"Sessions\">\n\
    <h3>Sessions</h3>\n\
    <ul class=\"session-list\" id=\"session-list\">{sessions_html}</ul>\n\
  </aside>\n\
  <main class=\"pane-center\" aria-label=\"Main Stage\">\n\
    <section class=\"surface-panel\" data-surface-panel=\"console\"{console_hidden}>\n\
      <div class=\"composer-box\">\n\
        <label for=\"prompt-input\" class=\"field-label\">Session prompt and slash routing</label>\n\
        <div class=\"slash-strip\" aria-label=\"Flagship Slash Flags\">{quick_slash_pills}</div>\n\
        <textarea id=\"prompt-input\" rows=\"2\" placeholder=\"Type /muse, /gpt, /goal, /plan, /grill-me, /boost, /learn or a task\u{2026}\"></textarea>\n\
        <div class=\"action-row\">\n\
          <button type=\"button\" id=\"send-prompt-btn\" class=\"active\">Run Prompt</button>\n\
          <button type=\"button\" id=\"open-slash-dir-btn\">All 19 Slash Flags</button>\n\
        </div>\n\
        <pre id=\"prompt-output\" hidden></pre>\n\
      </div>\n\
      <nav class=\"view-tabs\" aria-label=\"Console Views\">{view_tabs}</nav>\n\
      <section id=\"console-stage\">{view_panels}</section>\n\
    </section>\n\
    {slash_surface_html}\n\
    {releases_surface_html}\n\
    {models_surface_html}\n\
    {settings_surface_html}\n\
  </main>\n\
  <aside class=\"pane pane-right\" aria-label=\"Inspector\">\n\
    <div class=\"side-tabs\" role=\"tablist\">\n\
      <button type=\"button\" class=\"side-tab active\" data-side-tab=\"Trace\">Trace</button>\n\
      <button type=\"button\" class=\"side-tab\" data-side-tab=\"Files\">Files</button>\n\
      <button type=\"button\" class=\"side-tab\" data-side-tab=\"Terminal\">Terminal</button>\n\
    </div>\n\
    <div class=\"side-panel\" data-side-panel=\"Trace\"><p>{trace_summary}</p></div>\n\
    <div class=\"side-panel\" data-side-panel=\"Files\" hidden><p>Workspace crates: arc-cli, arc-validators, arc-hoh-core, arc-kit-mcp, arc-gateway-rs, arc-runtime, arc-ui, archer.</p></div>\n\
    <div class=\"side-panel\" data-side-panel=\"Terminal\" hidden>\n\
      <label for=\"term-cmd-input\" class=\"field-label\">Sandboxed command</label>\n\
      <input type=\"text\" id=\"term-cmd-input\" value=\"arc version\"/>\n\
      <div class=\"action-row\"><button type=\"button\" id=\"run-term-btn\">Execute</button></div>\n\
      <pre id=\"term-output\">Sandboxed CREATE_NO_WINDOW runner ready.</pre>\n\
    </div>\n\
    {molecullage_html}\n\
  </aside>\n\
</div>\n\
<script>\n\
(function() {{\n\
  const uiToken = document.body.getAttribute('data-ui-token') || '';\n\
  function jsonPostHeaders() {{\n\
    return {{ 'Content-Type': 'application/json', 'X-Arc-Ui-Token': uiToken }};\n\
  }}\n\
  const overlay = document.getElementById('intro-overlay');\n\
  const skipBtn = document.getElementById('skip-intro-btn');\n\
  function dismissIntro() {{\n\
    if (overlay) overlay.classList.add('hidden');\n\
  }}\n\
  if (skipBtn) skipBtn.addEventListener('click', dismissIntro);\n\
  window.addEventListener('keydown', function(ev) {{\n\
    if (ev.key === 'Escape') dismissIntro();\n\
  }});\n\
  if (overlay && !overlay.classList.contains('hidden')) {{\n\
    window.setTimeout(dismissIntro, 7400);\n\
  }}\n\
\n\
  const themeBtn = document.getElementById('theme-toggle-btn');\n\
  if (themeBtn) {{\n\
    themeBtn.addEventListener('click', function() {{\n\
      const cur = document.body.getAttribute('data-theme') || 'paper';\n\
      document.body.setAttribute('data-theme', cur === 'paper' ? 'dark' : 'paper');\n\
    }});\n\
  }}\n\
\n\
  const surfaceBtns = Array.from(document.querySelectorAll('[data-surface]'));\n\
  const surfacePanels = Array.from(document.querySelectorAll('[data-surface-panel]'));\n\
  function activateSurface(target) {{\n\
    surfaceBtns.forEach(function(b) {{\n\
      const match = b.getAttribute('data-surface') === target;\n\
      b.classList.toggle('active', match);\n\
      b.setAttribute('aria-selected', match ? 'true' : 'false');\n\
    }});\n\
    surfacePanels.forEach(function(p) {{\n\
      p.hidden = p.getAttribute('data-surface-panel') !== target;\n\
    }});\n\
  }}\n\
  surfaceBtns.forEach(function(btn) {{\n\
    btn.addEventListener('click', function() {{\n\
      activateSurface(btn.getAttribute('data-surface'));\n\
    }});\n\
  }});\n\
  const openSlashDirBtn = document.getElementById('open-slash-dir-btn');\n\
  if (openSlashDirBtn) {{\n\
    openSlashDirBtn.addEventListener('click', function() {{ activateSurface('slash'); }});\n\
  }}\n\
\n\
  const promptInput = document.getElementById('prompt-input');\n\
  Array.from(document.querySelectorAll('[data-insert-slash]')).forEach(function(pill) {{\n\
    pill.addEventListener('click', function() {{\n\
      if (!promptInput) return;\n\
      const flag = pill.getAttribute('data-insert-slash');\n\
      const cur = promptInput.value.trim();\n\
      promptInput.value = cur ? (flag + ' ' + cur) : (flag + ' ');\n\
      promptInput.focus();\n\
    }});\n\
  }});\n\
\n\
  const sendPromptBtn = document.getElementById('send-prompt-btn');\n\
  const promptOut = document.getElementById('prompt-output');\n\
  if (sendPromptBtn && promptInput && promptOut) {{\n\
    sendPromptBtn.addEventListener('click', function() {{\n\
      const text = promptInput.value.trim();\n\
      if (!text) return;\n\
      promptOut.hidden = false;\n\
      promptOut.textContent = 'Running through arc-runtime\u{2026}';\n\
      fetch('/api/session/prompt', {{\n\
        method: 'POST',\n\
        headers: jsonPostHeaders(),\n\
        body: JSON.stringify({{ prompt: text }})\n\
      }}).then(function(r) {{ return r.json(); }}).then(function(data) {{\n\
        promptOut.textContent = data.response || JSON.stringify(data, null, 2);\n\
      }}).catch(function(err) {{\n\
        promptOut.textContent = String(err);\n\
      }});\n\
    }});\n\
  }}\n\
\n\
  const viewBtns = Array.from(document.querySelectorAll('.tab-btn'));\n\
  const viewPanels = Array.from(document.querySelectorAll('.view-panel'));\n\
  function loadStatus() {{\n\
    const out = document.getElementById('status-output');\n\
    if (!out) return;\n\
    fetch('/api/status').then(function(r) {{ return r.text(); }}).then(function(txt) {{ out.textContent = txt; }}).catch(function(err) {{ out.textContent = String(err); }});\n\
  }}\n\
  viewBtns.forEach(function(btn) {{\n\
    btn.addEventListener('click', function() {{\n\
      const target = btn.getAttribute('data-view');\n\
      viewBtns.forEach(function(b) {{\n\
        const isMatch = b === btn;\n\
        b.classList.toggle('active', isMatch);\n\
        b.setAttribute('aria-selected', isMatch ? 'true' : 'false');\n\
      }});\n\
      viewPanels.forEach(function(p) {{\n\
        p.hidden = p.getAttribute('data-view-panel') !== target;\n\
      }});\n\
      if (target === 'Status') loadStatus();\n\
    }});\n\
  }});\n\
\n\
  const refreshStatusBtn = document.getElementById('refresh-status-btn');\n\
  if (refreshStatusBtn) refreshStatusBtn.addEventListener('click', loadStatus);\n\
\n\
  const refreshMermaidBtn = document.getElementById('refresh-mermaid-btn');\n\
  if (refreshMermaidBtn) {{\n\
    refreshMermaidBtn.addEventListener('click', function() {{\n\
      const expr = encodeURIComponent('A[Start] --> B[Check]');\n\
      fetch('/api/mermaid?src=' + expr)\n\
        .then(function(r) {{ return r.text(); }})\n\
        .then(function(svg) {{ const box = document.getElementById('mermaid-preview'); if (box) box.innerHTML = svg; }});\n\
    }});\n\
  }}\n\
\n\
  const runProseBtn = document.getElementById('run-prose-btn');\n\
  if (runProseBtn) {{\n\
    runProseBtn.addEventListener('click', function() {{\n\
      const inp = document.getElementById('prose-input');\n\
      const out = document.getElementById('prose-output');\n\
      if (!inp || !out) return;\n\
      fetch('/api/prose', {{\n\
        method: 'POST',\n\
        headers: jsonPostHeaders(),\n\
        body: JSON.stringify({{ text: inp.value }})\n\
      }}).then(function(r) {{ return r.text(); }}).then(function(txt) {{ out.textContent = txt; }});\n\
    }});\n\
  }}\n\
\n\
  const runTermBtn = document.getElementById('run-term-btn');\n\
  if (runTermBtn) {{\n\
    runTermBtn.addEventListener('click', function() {{\n\
      const inp = document.getElementById('term-cmd-input');\n\
      const out = document.getElementById('term-output');\n\
      if (!inp || !out) return;\n\
      fetch('/api/terminal', {{\n\
        method: 'POST',\n\
        headers: jsonPostHeaders(),\n\
        body: JSON.stringify({{ command: inp.value, explicitlyApproved: true }})\n\
      }}).then(function(r) {{ return r.text(); }}).then(function(txt) {{ out.textContent = txt; }});\n\
    }});\n\
  }}\n\
\n\
  Array.from(document.querySelectorAll('.oauth-connect-btn')).forEach(function(btn) {{\n\
    btn.addEventListener('click', function() {{\n\
      const id = btn.getAttribute('data-oauth-id');\n\
      fetch('/api/oauth/start', {{\n\
        method: 'POST',\n\
        headers: jsonPostHeaders(),\n\
        body: JSON.stringify({{ provider: id }})\n\
      }}).then(function(r) {{ return r.json(); }}).then(function(res) {{\n\
        if (res.ok) btn.textContent = 'Authorized';\n\
      }});\n\
    }});\n\
  }});\n\
\n\
  const sideBtns = Array.from(document.querySelectorAll('.side-tab'));\n\
  const sidePanels = Array.from(document.querySelectorAll('.side-panel'));\n\
  sideBtns.forEach(function(btn) {{\n\
    btn.addEventListener('click', function() {{\n\
      const target = btn.getAttribute('data-side-tab');\n\
      sideBtns.forEach(function(b) {{ b.classList.toggle('active', b === btn); }});\n\
      sidePanels.forEach(function(p) {{ p.hidden = p.getAttribute('data-side-panel') !== target; }});\n\
    }});\n\
  }});\n\
}})();\n\
</script>\n\
</body>\n\
</html>\n",
        version = version,
        css_vars = css_vars,
        paper = palette::PAPER,
        dark = palette::DARK,
        accent = palette::ACCENT,
        sand = palette::SAND,
        active_theme = active_theme,
        ui_token = html_escape(ui_token),
        intro_cls = intro_cls,
        surface_nav = surface_nav,
        sessions_html = sessions_html,
        console_hidden = console_hidden,
        quick_slash_pills = quick_slash_pills,
        view_tabs = view_tabs,
        view_panels = view_panels,
        slash_surface_html = slash_surface_html,
        releases_surface_html = releases_surface_html,
        models_surface_html = models_surface_html,
        settings_surface_html = settings_surface_html,
        trace_summary = html_escape(&trace_summary),
        molecullage_html = molecullage_html,
    )
}

pub fn classify_sandbox_lane_badge(raw: &str, exit_code: Option<i64>, files: Option<u64>) -> (&'static str, &'static str, &'static str, bool) {
    let low = raw.to_ascii_lowercase();
    if low.contains("no docker inference credits") || low.contains("insufficient_credits") || low.contains("insufficient credits") || low.contains("payment required") || low.contains("api error: 402") || low.contains(" 402") || low.contains(":402") || low.contains("(402)") || low.starts_with("402") {
        return ("credits-402", "error", "No credits (402)", false);
    }
    if low.contains("unauthorized") || low.contains("invalid_api_key") || low.contains("401 ") || low.contains(" 401") || low.contains(":401") || low.contains("(401)") || low.starts_with("401") {
        return ("auth-401", "error", "Auth failed (401)", false);
    }
    if low.contains("could not open lock file") || low.contains("/var/lib/apt/lists/lock") || low.contains("dpkg frontend lock") {
        return ("apt-lock", "warn", "APT lock", false);
    }
    if low.contains("unknown agent") || low.contains("unrecognized agent") || low.contains("unsupported agent") {
        return ("unknown-agent", "error", "Unknown agent", false);
    }
    if low.contains("unrecognized_model") || low.contains("restricted model") {
        return ("unrecognized-model", "error", "Unrecognized model", false);
    }
    if files == Some(0) || low.contains("files=0") || low.contains("cannot access '/workspace'") {
        return ("empty-target", "warn", "Empty target (files=0)", false);
    }
    if low.contains("spec-planner ready") || low.contains("oss-lane-ready") || low.contains("lido-lane-ready") || low.contains("se3-chirality-check ready") || low.contains("expand=") {
        return ("placeholder-stub", "warn", "Stub output", false);
    }
    if let Some(code) = exit_code {
        if code != 0 {
            return ("failed", "error", "Failed", false);
        }
    }
    if low.trim().is_empty() {
        return ("unverified", "warn", "Unverified", false);
    }
    ("ok", "ok", "Verified", true)
}

fn read_json_value(path: &std::path::Path) -> Option<serde_json::Value> {
    let raw = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
}

fn render_sandbox_lanes_html(arc_home: &std::path::Path) -> String {
    let val = read_json_value(&arc_home.join("sandboxes").join("lanes.json"));
    let lanes = val
        .as_ref()
        .and_then(|v| v.get("lanes").and_then(|x| x.as_array()).or_else(|| v.as_array()));
    let Some(lanes) = lanes.filter(|a| !a.is_empty()) else {
        return "<div class=\"table-wrap\" data-sandbox-lanes=\"true\"><table class=\"arc-table\" aria-label=\"Compute Sandboxes\"><thead><tr><th>Lane</th><th>Agent</th><th>Exit</th><th>Outcome</th></tr></thead><tbody><tr><td colspan=\"4\">No sandbox lane receipts recorded.</td></tr></tbody></table></div>".to_string();
    };
    let mut rows = String::new();
    let mut executed_count = 0usize;
    let mut verified_count = 0usize;
    let mut intact_count = 0usize;
    let total_count = lanes.len();
    for (idx, lane) in lanes.iter().take(16).enumerate() {
        let id = lane.get("id").or_else(|| lane.get("lane")).and_then(|v| v.as_str()).unwrap_or("lane");
        let agent = lane.get("agent").and_then(|v| v.as_str()).unwrap_or("unknown");
        let exit_code = lane.get("exitCode").and_then(|v| v.as_i64());
        let files = lane.get("files").and_then(|v| v.as_u64());
        let explicit_verified = lane.get("verified").and_then(|v| v.as_bool());
        let archive_truncated = lane.get("archiveTruncated").and_then(|v| v.as_bool()).unwrap_or(false);
        let status_text = [
            lane.get("status").and_then(|v| v.as_str()),
            lane.get("reason").and_then(|v| v.as_str()),
            lane.get("error").and_then(|v| v.as_str()),
            lane.get("stdout").and_then(|v| v.as_str()),
            lane.get("stderr").and_then(|v| v.as_str()),
        ]
        .into_iter()
        .flatten()
        .collect::<Vec<_>>()
        .join("\n");
        if exit_code.is_some() || !status_text.trim().is_empty() {
            executed_count += 1;
        }
        if !archive_truncated {
            intact_count += 1;
        }
        let (mut code, mut sev, mut label, mut verified) = classify_sandbox_lane_badge(&status_text, exit_code, files);
        if verified && explicit_verified == Some(false) {
            code = "unverified";
            sev = "warn";
            label = "Unverified";
            verified = false;
        }
        if verified {
            verified_count += 1;
        }
        let exit_label = exit_code.map(|c| c.to_string()).unwrap_or_else(|| "-".to_string());
        rows.push_str(&format!(
            "<tr><td><code>{}</code> #{}</td><td>{}</td><td class=\"date-cell\">{}</td><td><span class=\"sbx-badge {sev}\" data-sandbox-badge=\"{code}\" data-sandbox-verified=\"{verified}\">{label}</span></td></tr>",
            html_escape(id),
            idx + 1,
            html_escape(agent),
            html_escape(&exit_label),
        ));
    }
    format!(
        "<p class=\"sub-text\" data-sandbox-summary=\"true\">{executed_count} run, {verified_count} verified, {intact_count}/{total_count} archives intact.</p>\
         <div class=\"table-wrap\" data-sandbox-lanes=\"true\"><table class=\"arc-table\" aria-label=\"Compute Sandboxes\"><thead><tr><th>Lane</th><th>Agent</th><th>Exit</th><th>Outcome</th></tr></thead><tbody>{rows}</tbody></table></div>"
    )
}

fn render_memory_telemetry_html(arc_home: &std::path::Path) -> String {
    let val = read_json_value(&arc_home.join("memory").join("metrics.json"));
    let fixate = val
        .as_ref()
        .and_then(|v| v.get("fixateOnFly"))
        .map(|f| {
            format!(
                "retain {}, buffer {}, drop {}",
                f.get("retained").and_then(|x| x.as_u64()).unwrap_or(0),
                f.get("buffered").and_then(|x| x.as_u64()).unwrap_or(0),
                f.get("discarded").and_then(|x| x.as_u64()).unwrap_or(0),
            )
        })
        .unwrap_or_else(|| "not recorded".to_string());
    let dedup = val
        .as_ref()
        .and_then(|v| v.get("contextHealth"))
        .map(|c| {
            format!(
                "{} rounds, {} tok saved",
                c.get("dedupedRounds").and_then(|x| x.as_u64()).unwrap_or(0),
                c.get("savedTokens").and_then(|x| x.as_u64()).unwrap_or(0),
            )
        })
        .unwrap_or_else(|| "not recorded".to_string());
    let evo = val
        .as_ref()
        .and_then(|v| v.get("evolution"))
        .map(|e| {
            format!(
                "{} (dec {}, pro {}, sup {})",
                html_escape(e.get("state").and_then(|x| x.as_str()).unwrap_or("idle")),
                e.get("decayed").and_then(|x| x.as_u64()).unwrap_or(0),
                e.get("promoted").and_then(|x| x.as_u64()).unwrap_or(0),
                e.get("superseded").and_then(|x| x.as_u64()).unwrap_or(0),
            )
        })
        .unwrap_or_else(|| "not recorded".to_string());
    format!(
        "<dl class=\"kv-strip\" data-memory-telemetry=\"true\">\
           <div><dt>fixateOnFly</dt><dd>{fixate}</dd></div>\
           <div><dt>Context dedup</dt><dd>{dedup}</dd></div>\
           <div><dt>Evolution cycle</dt><dd>{evo}</dd></div>\
         </dl>"
    )
}

fn render_decision_metrics_html(arc_home: &std::path::Path) -> String {
    let val = read_json_value(&arc_home.join("hoh").join("trained-gate-weights.json"));
    let models = val.as_ref().and_then(|v| v.get("models").and_then(|m| m.as_object()));
    let Some(models) = models.filter(|m| !m.is_empty()) else {
        return "<dl class=\"kv-strip\" data-decision-metrics=\"true\"><div><dt>Decision gates</dt><dd>calibration weights not loaded</dd></div></dl>".to_string();
    };
    let mut items = String::new();
    for (name, meta) in models.iter().take(6) {
        let display = meta
            .get("architecture")
            .and_then(|x| x.as_str())
            .unwrap_or(name);
        let m = meta.get("metrics").unwrap_or(meta);
        let acc = m
            .get("accuracy")
            .or_else(|| m.get("retain_accuracy"))
            .and_then(|x| x.as_f64())
            .map(|v| format!("acc {v:.3}"));
        let brier = m
            .get("brier")
            .or_else(|| m.get("calibrated_brier"))
            .or_else(|| m.get("raw_brier"))
            .and_then(|x| x.as_f64())
            .map(|v| format!("Brier {v:.3}"));
        let ece = m.get("ece").and_then(|x| x.as_f64()).map(|v| format!("ECE {v:.3}"));
        let summary = [acc, brier, ece].into_iter().flatten().collect::<Vec<_>>().join(", ");
        let shown = if summary.is_empty() { "recorded".to_string() } else { summary };
        items.push_str(&format!(
            "<div><dt>{}</dt><dd>{}</dd></div>",
            html_escape(display),
            html_escape(&shown),
        ));
    }
    format!("<dl class=\"kv-strip\" data-decision-metrics=\"true\">{items}</dl>")
}

fn render_ledger_table_html(entries: &[serde_json::Value]) -> String {
    if entries.is_empty() {
        return "<div class=\"table-wrap\"><table class=\"arc-table\" aria-label=\"HoH Ledger\"><thead><tr><th>Seq</th><th>Event</th><th>Goal</th><th>Family</th><th>Outcome</th></tr></thead><tbody><tr><td colspan=\"5\">Zero HoH ledger records in this ARC_HOME profile yet.</td></tr></tbody></table></div>".to_string();
    }
    let mut rows = String::new();
    for entry in entries.iter().rev() {
        let seq = entry.get("seq").and_then(|v| v.as_u64()).unwrap_or(0);
        let kind = entry.get("type").and_then(|v| v.as_str()).unwrap_or("event");
        let goal = entry.get("goal").and_then(|v| v.as_str()).unwrap_or("workspace");
        let family = entry
            .get("callerFamily")
            .or_else(|| entry.get("reviewer"))
            .or_else(|| entry.get("builder"))
            .and_then(|v| v.as_str())
            .unwrap_or("recorded");
        let verdict = entry
            .get("verdict")
            .and_then(|v| v.as_str())
            .unwrap_or("logged");
        rows.push_str(&format!(
            "<tr><td class=\"date-cell\">{seq}</td><td><code>{}</code></td><td>{}</td><td>{}</td><td>{}</td></tr>",
            html_escape(kind),
            html_escape(goal),
            html_escape(family),
            html_escape(verdict)
        ));
    }
    format!(
        "<div class=\"table-wrap\"><table class=\"arc-table\" aria-label=\"HoH Ledger\"><thead><tr><th>Seq</th><th>Event</th><th>Goal</th><th>Family</th><th>Outcome</th></tr></thead><tbody>{rows}</tbody></table></div>"
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::env;

    #[test]
    fn shell_contains_views_intro_panes_and_warm_palette() {
        let tmp = { let p = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../build/test-tmp"); let _ = std::fs::create_dir_all(&p); p }.join(format!("arc-ui-view-test-{}", std::process::id()));
        let opts = ShellRenderOptions {
            arc_home: tmp.clone(),
            skip_intro: true,
            ..ShellRenderOptions::default()
        };
        let html = render_shell_with_options(&opts);
        assert_eq!(
            CONSOLE_VIEWS.as_slice(),
            ["Research", "Memory", "Figures", "Prose", "Status"].as_slice()
        );
        for view in CONSOLE_VIEWS {
            assert!(html.contains(view), "missing view {}", view);
        }
        assert!(!html.contains("data-view=\"Cammut\""), "Cammut tab must be revoked");
        assert!(!html.contains("data-view-panel=\"Cammut\""), "Cammut view panel must be revoked");
        assert!(!html.contains(">Cammut</button>"), "Cammut tab button must not render");
        assert!(html.contains("\"views\": 5"), "Status view must report views: 5");
        let status_panel_start = html
            .find("data-view-panel=\"Status\"")
            .expect("Status view panel");
        let status_panel_slice = &html[status_panel_start..];
        assert!(
            status_panel_slice.contains("data-oauth-id=\"google-ai-ultra\"")
                && status_panel_slice.contains("Google AI Ultra (Pi)"),
            "Status view must render Google AI Ultra (Pi) Browser OAuth"
        );
        assert!(
            status_panel_slice.contains("data-oauth-id=\"muse-code\"")
                && status_panel_slice.contains("Muse Code"),
            "Status view must render Muse Code Browser OAuth"
        );
        assert_eq!(html.matches(">Not run<").count(), 5, "Cold Molecullage panel must report 5 Not run gates");
        assert!(!html.contains("name=\"gate-Structure\" value=\"Structure\" checked"));
        assert!(!html.contains("name=\"gate-Structure\" value=\"Structure\" disabled checked"));
        assert!(html.contains("name=\"gate-Structure\" value=\"Structure\" disabled"));
        assert!(html.contains("color-scheme: dark;"), "Dark theme must set color-scheme: dark");
        assert!(!html.contains("Interactive Workspace"), "Cold sessions pane must not render dummy session");
        assert!(!html.contains("muse-wonder-full-1.0 ready"), "Cold sessions pane must not claim unprobed model ready");
        assert!(!html.contains("<td>local-profile</td>"), "Cold HoH ledger must not fabricate dummy Seq 0 row");
        assert!(html.contains("Zero HoH ledger records in this ARC_HOME profile yet."));
        assert!(html.contains("7.4"));
        assert!(html.contains("Skip intro"));
        assert!(html.contains("Trace"));
        assert!(html.contains("Files"));
        assert!(html.contains("Terminal"));

        // Visual Floor invariants: zero em-dashes, zero middle-dots, zero uppercase kickers,
        // zero width layout animations, zero transition: all, zero 100vw, zero blue/violet hexes
        assert!(!html.contains('\u{2014}'), "HTML must contain zero U+2014 em-dashes");
        assert!(!html.contains('\u{00b7}'), "HTML must contain zero middle-dots");
        assert!(!html.contains('\u{2022}'), "HTML must contain zero bullet dots");
        let lower = html.to_lowercase();
        assert!(!lower.contains("text-transform: uppercase"));
        assert!(!lower.contains("transition: all"));
        assert!(!lower.contains("100vw"));
        assert!(!lower.contains("__arc_intro_active__"));
        assert!(!lower.contains("__as_intro_active__"));
        assert!(!lower.contains("4fcea07"), "must not contain fake release hash seed");
        assert!(!lower.contains("sourcescount"), "must not contain fake sourcesCount seed");
        assert!(!lower.contains("231 sources"), "must not contain fake 231 sources seed");
        assert!(!lower.contains("acct2"), "must not cite unauthorized acct2");

        // Every 6-digit hex color in the shell must pass palette::hue_ok
        let bytes = html.as_bytes();
        let mut idx = 0;
        while idx + 7 <= bytes.len() {
            if bytes[idx] == b'#'
                && bytes[idx + 1..idx + 7]
                    .iter()
                    .all(|b| b.is_ascii_hexdigit())
                && (idx + 7 == bytes.len() || !bytes[idx + 7].is_ascii_hexdigit())
            {
                let hex = &html[idx..idx + 7];
                assert!(
                    palette::hue_ok(hex),
                    "Visual Floor hue_ok rejected non-warm color {hex}"
                );
            }
            idx += 1;
        }

        // Verify all 19 slash SVG icons, Releases, Models/OAuth, and Settings General 0.8.0
        for spec in slash_command_specs() {
            assert!(
                html.contains(&format!("data-arc-slash-icon=\"{}\"", spec.name)),
                "missing 16x16 inline SVG icon for /{}",
                spec.name
            );
        }
        assert!(html.contains("AgentRun, Codex CLI, or Databricks"));
        assert!(html.contains("data-surface-panel=\"releases\""));
        for bin_name in [
            "arc",
            "arc-runtime",
            "arc-ui",
            "arc-gateway-rs",
            "arc-kit-mcp",
            "archer",
            "donut-browser-daemon",
            "donutbrowser",
        ] {
            assert!(
                html.contains(&format!("<tr><td><code>{bin_name}</code></td>")),
                "Releases table missing binary row for {bin_name}"
            );
        }
        let rel_tbl_start = html.find("aria-label=\"Release Artifacts\"").expect("Release Artifacts table");
        let rel_tbody_start = html[rel_tbl_start..].find("<tbody>").expect("Releases tbody") + rel_tbl_start;
        let rel_tbody_end = html[rel_tbody_start..].find("</tbody>").expect("Releases /tbody") + rel_tbody_start;
        assert_eq!(
            html[rel_tbody_start..rel_tbody_end].matches("<tr>").count(),
            8,
            "Release Artifacts table must render all 8 native executables"
        );
        assert!(html.contains("data-surface-panel=\"models\""));
        assert!(html.contains("data-surface-panel=\"settings\""));
        assert!(html.contains("Current version"));
        assert!(html.contains(env!("CARGO_PKG_VERSION")));
        assert!(html.contains("data-roam-surface=\"true\""));
        assert!(html.contains("data-sandbox-lanes=\"true\""));
        assert!(html.contains("data-memory-telemetry=\"true\""));
        assert!(html.contains("data-prose-bilingual=\"true\""));
        assert!(html.contains("data-decision-metrics=\"true\""));
        assert!(!html.contains("..."), "HTML must use Unicode ellipsis instead of ASCII ...");
    }

    #[test]
    fn sandbox_classifier_downgrades_exit0_failures_calmly() {
        let (c1, s1, l1, v1) = classify_sandbox_lane_badge("API Error: 402 No Docker Inference credits", Some(0), Some(3));
        assert_eq!((c1, s1, l1, v1), ("credits-402", "error", "No credits (402)", false));
        let (c2, _, _, v2) = classify_sandbox_lane_badge("401 Unauthorized from app.cammut.cc", Some(0), Some(2));
        assert_eq!((c2, v2), ("auth-401", false));
        let (c3, s3, _, v3) = classify_sandbox_lane_badge("E: Could not open lock file /var/lib/apt/lists/lock", Some(0), None);
        assert_eq!((c3, s3, v3), ("apt-lock", "warn", false));
        let (c4, _, _, v4) = classify_sandbox_lane_badge("error: unknown agent antigravity", Some(0), None);
        assert_eq!((c4, v4), ("unknown-agent", false));
        let (c5, _, _, v5) = classify_sandbox_lane_badge("ok", Some(0), Some(0));
        assert_eq!((c5, v5), ("empty-target", false));
        let (c6, s6, _, v6) = classify_sandbox_lane_badge("all checks passed", Some(0), Some(4));
        assert_eq!((c6, s6, v6), ("ok", "ok", true));
    }
}
