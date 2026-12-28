#![forbid(unsafe_code)]

use crate::browser::DONUT_DEFAULT_PORT;
use crate::policy::default_arc_home;
use arc_validators::security::{constant_time_eq, generate_random_hex_token};
use serde_json::{json, Value};
use std::fs;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

const MAX_REQ_BYTES: usize = 512 * 1024;

#[derive(Debug, Clone)]
pub struct DonutProfile {
    pub id: String,
    pub name: String,
    pub label: String,
    pub class: String,
    pub running: bool,
    pub headless: bool,
    pub last_url: String,
    pub updated_roman: String,
    pub cookies: Vec<Value>,
    pub origins: Vec<Value>,
}

impl DonutProfile {
    pub fn to_summary_json(&self) -> Value {
        let cookie_names: Vec<String> = self
            .cookies
            .iter()
            .filter_map(|c| c.get("name").and_then(Value::as_str).map(str::to_string))
            .collect();
        let has_google_session = [
            "SID",
            "__Secure-1PSID",
            "__Secure-3PSID",
            "HSID",
            "SSID",
            "SAPISID",
        ]
        .iter()
        .any(|n| cookie_names.iter().any(|got| got == n));
        json!({
            "id": self.id,
            "name": self.name,
            "label": self.label,
            "class": self.class,
            "running": self.running,
            "headless": self.headless,
            "lastUrl": self.last_url,
            "updatedRoman": self.updated_roman,
            "cookieCount": self.cookies.len(),
            "cookieNames": cookie_names,
            "hasGoogleSession": has_google_session,
        })
    }

    pub fn to_full_json(&self) -> Value {
        json!({
            "id": self.id,
            "name": self.name,
            "label": self.label,
            "class": self.class,
            "running": self.running,
            "headless": self.headless,
            "lastUrl": self.last_url,
            "updatedRoman": self.updated_roman,
            "cookies": self.cookies,
            "origins": self.origins,
        })
    }

    pub fn from_json(val: &Value) -> Option<Self> {
        let obj = val.as_object()?;
        let id = obj.get("id")?.as_str()?.trim().to_string();
        if !valid_id(&id) {
            return None;
        }
        let name = obj
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or(&id)
            .trim()
            .to_string();
        let label = obj
            .get("label")
            .and_then(Value::as_str)
            .unwrap_or(&name)
            .trim()
            .to_string();
        let class = obj
            .get("class")
            .and_then(Value::as_str)
            .unwrap_or("personal")
            .trim()
            .to_string();
        let running = obj.get("running").and_then(Value::as_bool).unwrap_or(false);
        let headless = obj.get("headless").and_then(Value::as_bool).unwrap_or(false);
        let last_url = obj
            .get("lastUrl")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let updated_roman = obj
            .get("updatedRoman")
            .and_then(Value::as_str)
            .unwrap_or("17.XII.2026")
            .to_string();
        let cookies = obj
            .get("cookies")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let origins = obj
            .get("origins")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        Some(Self {
            id,
            name,
            label,
            class,
            running,
            headless,
            last_url,
            updated_roman,
            cookies,
            origins,
        })
    }
}

pub fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

pub fn valid_http_url(url: &str) -> bool {
    let trimmed = url.trim();
    !trimmed.is_empty()
        && trimmed.len() <= 2048
        && (trimmed.starts_with("https://") || trimmed.starts_with("http://"))
        && !trimmed.bytes().any(|b| b <= 0x20 || b == 0x7f)
}

fn default_profiles() -> Vec<DonutProfile> {
    vec![
        DonutProfile {
            id: "persistent".to_string(),
            name: "persistent".to_string(),
            label: "Persistent Arc Donut Profile".to_string(),
            class: "persistent".to_string(),
            running: false,
            headless: false,
            last_url: "http://127.0.0.1:10108/ui".to_string(),
            updated_roman: "23.XII.2026".to_string(),
            cookies: Vec::new(),
            origins: Vec::new(),
        },
        DonutProfile {
            id: "a2api".to_string(),
            name: "a2api".to_string(),
            label: "A2API Google Session".to_string(),
            class: "a2api".to_string(),
            running: true,
            headless: false,
            last_url: "https://gemini.google.com/app".to_string(),
            updated_roman: "17.XII.2026".to_string(),
            cookies: Vec::new(),
            origins: Vec::new(),
        },
        DonutProfile {
            id: "personal".to_string(),
            name: "personal".to_string(),
            label: "Operator Browser Profile".to_string(),
            class: "personal".to_string(),
            running: false,
            headless: false,
            last_url: "http://127.0.0.1:7424/settings".to_string(),
            updated_roman: "17.XII.2026".to_string(),
            cookies: Vec::new(),
            origins: Vec::new(),
        },
        DonutProfile {
            id: "research".to_string(),
            name: "research".to_string(),
            label: "Ephemeral Research Sandbox".to_string(),
            class: "research".to_string(),
            running: false,
            headless: true,
            last_url: "https://arxiv.org".to_string(),
            updated_roman: "17.XII.2026".to_string(),
            cookies: Vec::new(),
            origins: Vec::new(),
        },
        DonutProfile {
            id: "tor".to_string(),
            name: "tor".to_string(),
            label: "Tor Onion Research Profile".to_string(),
            class: "tor".to_string(),
            running: false,
            headless: true,
            last_url: "http://2gzyxa5ihm7nsggfxnu52rck2vv4rvmdlkiu3zzui5du4xyclen53wid.onion/".to_string(),
            updated_roman: "24.XII.2026".to_string(),
            cookies: Vec::new(),
            origins: Vec::new(),
        },
    ]
}

#[derive(Debug)]
pub struct DonutState {
    path: Option<PathBuf>,
    pub profiles: Vec<DonutProfile>,
}

impl DonutState {
    pub fn open(arc_home: Option<&Path>) -> Self {
        let resolved_home = arc_home.map(Path::to_path_buf).or_else(default_arc_home);
        let state_path = resolved_home.map(|h| h.join("donut").join("profiles.json"));
        if let Some(ref p) = state_path {
            if let Ok(raw) = fs::read_to_string(p) {
                if let Ok(parsed) = serde_json::from_str::<Value>(&raw) {
                    if let Some(arr) = parsed.get("profiles").and_then(Value::as_array) {
                        let loaded: Vec<DonutProfile> =
                            arr.iter().filter_map(DonutProfile::from_json).collect();
                        if !loaded.is_empty() {
                            let mut profiles = loaded;
                            if !profiles.iter().any(|p| p.id == "tor") {
                                if let Some(tor) = default_profiles().into_iter().find(|p| p.id == "tor") {
                                    profiles.push(tor);
                                }
                            }
                            return Self {
                                path: state_path,
                                profiles,
                            };
                        }
                    }
                }
            }
        }
        let initial = Self {
            path: state_path,
            profiles: default_profiles(),
        };
        let _ = initial.persist();
        initial
    }

    pub fn in_memory() -> Self {
        Self {
            path: None,
            profiles: default_profiles(),
        }
    }

    pub fn profile_data_dir(&self, profile_id: &str) -> Option<PathBuf> {
        self.path
            .as_ref()
            .and_then(|p| p.parent())
            .map(|dir| dir.join("profiles").join(profile_id))
    }

    pub fn persist(&self) -> Result<(), String> {
        let Some(ref path) = self.path else {
            return Ok(());
        };
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("failed creating donut state dir: {e}"))?;
        }
        let doc = json!({
            "version": crate::VERSION,
            "profiles": self.profiles.iter().map(DonutProfile::to_full_json).collect::<Vec<_>>(),
        });
        let encoded = serde_json::to_vec_pretty(&doc)
            .map_err(|e| format!("failed serializing donut profiles: {e}"))?;
        let tmp = path.with_extension(format!("json.{}.tmp", std::process::id()));
        fs::write(&tmp, encoded).map_err(|e| format!("failed writing donut profiles: {e}"))?;
        if let Err(e) = fs::rename(&tmp, path) {
            let _ = fs::remove_file(&tmp);
            return Err(format!("failed replacing donut profiles: {e}"));
        }
        Ok(())
    }
}

pub fn render_donut_ui(state: &DonutState, port: u16, initial_theme: &str) -> String {
    let theme = if initial_theme.eq_ignore_ascii_case("dark") {
        "dark"
    } else {
        "paper"
    };
    let mut rows_html = String::new();
    for p in &state.profiles {
        let dot_cls = if p.running { "dot on" } else { "dot" };
        let status_word = if p.running {
            if p.headless {
                "Running headless"
            } else {
                "Active"
            }
        } else {
            "Idle"
        };
        let cookie_summary = if p.cookies.is_empty() {
            "0 stored cookies".to_string()
        } else {
            format!("{} stored cookies (values redacted)", p.cookies.len())
        };
        let last_url = if p.last_url.is_empty() {
            "No page opened yet"
        } else {
            p.last_url.as_str()
        };
        rows_html.push_str(&format!(
            "<div class=\"profile-row\" data-profile-id=\"{id}\">\n  \
               <div class=\"profile-main\">\n    \
                 <div class=\"profile-title\">\n      \
                   <svg class=\"ic\" viewBox=\"0 0 16 16\" aria-hidden=\"true\"><rect x=\"2.2\" y=\"2.5\" width=\"11.6\" height=\"11\" rx=\"2\"/><path d=\"M2.2 6h11.6\"/><circle cx=\"5\" cy=\"4.3\" r=\".7\"/></svg>\n      \
                   <span class=\"profile-name\">{label}</span>\n      \
                   <span class=\"chip mono\">{class}</span>\n      \
                   <span class=\"chip mono\">{cookies}</span>\n    \
                 </div>\n    \
                 <div class=\"profile-sub mono\">{url}</div>\n  \
               </div>\n  \
               <div class=\"profile-actions\">\n    \
                 <span class=\"status-pill\"><span class=\"{dot}\" aria-hidden=\"true\"></span>{status}</span>\n    \
                 <span class=\"roman-date mono\">{roman}</span>\n    \
                 <button type=\"button\" class=\"btn outline sm\" data-run-profile=\"{id}\">Launch</button>\n  \
               </div>\n\
             </div>\n",
            id = escape_html(&p.id),
            label = escape_html(&p.label),
            class = escape_html(&p.class),
            cookies = escape_html(&cookie_summary),
            url = escape_html(last_url),
            dot = dot_cls,
            status = status_word,
            roman = escape_html(&p.updated_roman),
        ));
    }

    format!(
        "<!doctype html>\n\
<html lang=\"en\">\n\
<head>\n\
<meta charset=\"utf-8\"/>\n\
<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"/>\n\
<title>Arc Donut Browser Daemon</title>\n\
<style>\n\
:root {{\n\
  --paper: #faf9f6;\n\
  --dark: #171614;\n\
  --accent: #54453c;\n\
  --sand: #a89272;\n\
  --font-sans: \"Geist\", ui-sans-serif, system-ui, -apple-system, \"Segoe UI\", sans-serif;\n\
  --font-mono: \"Geist Mono\", ui-monospace, SFMono-Regular, Consolas, monospace;\n\
  --radius-sm: 8px;\n\
  --radius-md: 12px;\n\
}}\n\
body[data-theme=\"paper\"] {{\n\
  --bg: #faf9f6;\n\
  --panel: #f3f0ea;\n\
  --surface: #ffffff;\n\
  --ink: #171614;\n\
  --ink-2: #4a453e;\n\
  --ink-3: #6e665c;\n\
  --line: #e2dcd2;\n\
  --line-strong: #cfc7ba;\n\
  --hover: #ede8df;\n\
  --btn-fg: #faf9f6;\n\
}}\n\
body[data-theme=\"dark\"] {{\n\
  --bg: #171614;\n\
  --panel: #201e1b;\n\
  --surface: #26231f;\n\
  --ink: #faf9f6;\n\
  --ink-2: #d7d0c5;\n\
  --ink-3: #a79e91;\n\
  --line: #332f2a;\n\
  --line-strong: #47413a;\n\
  --hover: #2e2a25;\n\
  --btn-fg: #171614;\n\
}}\n\
* {{ box-sizing: border-box; }}\n\
body {{\n\
  margin: 0;\n\
  min-height: 100vh;\n\
  background: var(--bg);\n\
  color: var(--ink);\n\
  font-family: var(--font-sans);\n\
  font-size: 14px;\n\
  line-height: 1.5;\n\
}}\n\
.ic {{\n\
  width: 16px;\n\
  height: 16px;\n\
  flex: none;\n\
  fill: none;\n\
  stroke: currentColor;\n\
  stroke-width: 1.3;\n\
  stroke-linecap: round;\n\
  stroke-linejoin: round;\n\
}}\n\
.mono {{ font-family: var(--font-mono); font-size: 12px; font-variant-numeric: tabular-nums; }}\n\
.topbar {{\n\
  display: flex;\n\
  align-items: center;\n\
  justify-content: space-between;\n\
  gap: 12px;\n\
  padding: 14px 24px;\n\
  border-bottom: 1px solid var(--line);\n\
  background: var(--panel);\n\
}}\n\
.brand {{\n\
  display: inline-flex;\n\
  align-items: center;\n\
  gap: 10px;\n\
  font-weight: 600;\n\
  font-size: 15px;\n\
}}\n\
.topbar-end {{\n\
  display: flex;\n\
  align-items: center;\n\
  gap: 10px;\n\
  flex-wrap: wrap;\n\
}}\n\
.layout {{\n\
  max-width: 1040px;\n\
  margin: 0 auto;\n\
  padding: 28px 24px 48px;\n\
  display: grid;\n\
  gap: 24px;\n\
}}\n\
.hero {{\n\
  display: flex;\n\
  align-items: flex-start;\n\
  justify-content: space-between;\n\
  gap: 16px;\n\
  flex-wrap: wrap;\n\
}}\n\
.hero h1 {{\n\
  margin: 0;\n\
  font-size: 22px;\n\
  line-height: 1.3;\n\
  font-weight: 600;\n\
}}\n\
.hero p {{\n\
  margin: 6px 0 0;\n\
  color: var(--ink-2);\n\
  max-width: 66ch;\n\
}}\n\
.table-card {{\n\
  border: 1px solid var(--line-strong);\n\
  border-radius: var(--radius-md);\n\
  background: var(--surface);\n\
  padding: 0 18px;\n\
}}\n\
.table-head {{\n\
  display: flex;\n\
  justify-content: space-between;\n\
  align-items: center;\n\
  gap: 12px;\n\
  padding: 12px 0 10px;\n\
  border-bottom: 1px solid var(--line);\n\
  font-size: 12px;\n\
  font-weight: 500;\n\
  color: var(--ink-3);\n\
}}\n\
.profile-row {{\n\
  display: flex;\n\
  align-items: center;\n\
  justify-content: space-between;\n\
  gap: 14px 20px;\n\
  padding: 15px 0;\n\
  border-bottom: 1px solid var(--line);\n\
  flex-wrap: wrap;\n\
}}\n\
.profile-row:last-child {{ border-bottom: 0; }}\n\
.profile-main {{ flex: 1; min-width: 220px; }}\n\
.profile-title {{\n\
  display: flex;\n\
  align-items: center;\n\
  gap: 8px;\n\
  flex-wrap: wrap;\n\
  font-weight: 500;\n\
}}\n\
.profile-sub {{\n\
  margin-top: 4px;\n\
  color: var(--ink-3);\n\
  overflow-wrap: anywhere;\n\
}}\n\
.profile-actions {{\n\
  display: flex;\n\
  align-items: center;\n\
  gap: 12px;\n\
  flex-wrap: wrap;\n\
}}\n\
.chip {{\n\
  display: inline-flex;\n\
  align-items: center;\n\
  padding: 2px 9px;\n\
  border-radius: 999px;\n\
  background: var(--hover);\n\
  color: var(--ink-2);\n\
}}\n\
.status-pill {{\n\
  display: inline-flex;\n\
  align-items: center;\n\
  gap: 6px;\n\
  font-size: 13px;\n\
  color: var(--ink-2);\n\
}}\n\
.dot {{\n\
  width: 8px;\n\
  height: 8px;\n\
  border-radius: 50%;\n\
  background: var(--line-strong);\n\
}}\n\
.dot.on {{ background: var(--accent); }}\n\
body[data-theme=\"dark\"] .dot.on {{ background: var(--sand); }}\n\
.roman-date {{ color: var(--ink-3); }}\n\
.launcher-bar {{\n\
  display: flex;\n\
  gap: 10px;\n\
  align-items: center;\n\
  flex-wrap: wrap;\n\
  padding: 16px 0 4px;\n\
  border-top: 1px solid var(--line);\n\
}}\n\
.field, .select {{\n\
  height: 36px;\n\
  padding: 0 12px;\n\
  border: 1px solid var(--line-strong);\n\
  border-radius: var(--radius-sm);\n\
  background: var(--surface);\n\
  color: var(--ink);\n\
  font: inherit;\n\
}}\n\
.field {{ flex: 1; min-width: 210px; }}\n\
.btn {{\n\
  display: inline-flex;\n\
  align-items: center;\n\
  justify-content: center;\n\
  gap: 6px;\n\
  height: 36px;\n\
  padding: 0 14px;\n\
  border-radius: var(--radius-sm);\n\
  border: 0;\n\
  background: var(--ink);\n\
  color: var(--btn-fg);\n\
  font: inherit;\n\
  font-weight: 500;\n\
  cursor: pointer;\n\
}}\n\
.btn.outline {{\n\
  background: transparent;\n\
  color: var(--ink);\n\
  border: 1px solid var(--line-strong);\n\
}}\n\
.btn.outline:hover {{ background: var(--hover); }}\n\
.btn.sm {{ height: 30px; padding: 0 11px; font-size: 13px; }}\n\
.btn:focus-visible, .field:focus-visible, .select:focus-visible {{\n\
  outline: 2px solid currentColor;\n\
  outline-offset: 2px;\n\
}}\n\
.status-note {{ margin: 0; font-size: 13px; color: var(--ink-2); }}\n\
@media (max-width: 640px) {{\n\
  .topbar {{ padding: 12px 16px; }}\n\
  .layout {{ padding: 20px 16px 36px; }}\n\
  .table-card {{ padding: 0 14px; }}\n\
}}\n\
</style>\n\
</head>\n\
<body data-theme=\"{theme}\" data-donut-ui-token=\"{ui_token}\">\n\
<header class=\"topbar\">\n\
  <div class=\"brand\">\n\
    <svg width=\"22\" height=\"22\" viewBox=\"0 0 24 24\" fill=\"none\" aria-hidden=\"true\">\n\
      <path d=\"M12 2.4 20.5 7.3v9.4L12 21.6 3.5 16.7V7.3Z\" stroke=\"currentColor\" stroke-width=\"1.7\" stroke-linejoin=\"round\"/>\n\
      <path d=\"M3.5 7.3 12 12.2l8.5-4.9M12 12.2v9.4\" stroke=\"currentColor\" stroke-width=\"1.7\" stroke-linejoin=\"round\"/>\n\
    </svg>\n\
    <span>Arc Donut</span>\n\
  </div>\n\
  <div class=\"topbar-end\">\n\
    <span class=\"chip mono\">127.0.0.1:{port}</span>\n\
    <span class=\"chip mono\">1.0.0</span>\n\
    <button type=\"button\" class=\"btn outline sm\" id=\"theme-btn\">Switch theme</button>\n\
  </div>\n\
</header>\n\
<main class=\"layout\">\n\
  <section class=\"hero\" aria-label=\"Browser isolation profiles\">\n\
    <div>\n\
      <h1>Isolated browser profiles</h1>\n\
      <p>Pure-Rust loopback profile daemon for OAuth sign-in, A2API cookie storage-state export, and isolated research sessions without external Chromium scraping.</p>\n\
    </div>\n\
  </section>\n\
  <section aria-label=\"Active profiles\">\n\
    <div class=\"table-card\" data-donut-profiles=\"true\">\n\
      <div class=\"table-head\">\n\
        <span>Browser profile</span>\n\
        <span>Session state</span>\n\
      </div>\n\
      {rows}\n\
    </div>\n\
  </section>\n\
  <section aria-label=\"Open URL in profile\">\n\
    <form class=\"launcher-bar\" id=\"open-url-form\">\n\
      <select class=\"select\" id=\"profile-select\" aria-label=\"Target profile\">\n\
        <option value=\"a2api\">a2api</option>\n\
        <option value=\"personal\">personal</option>\n\
        <option value=\"research\">research</option>\n\
      </select>\n\
      <input class=\"field\" id=\"url-input\" type=\"url\" value=\"https://gemini.google.com/app\" aria-label=\"Target URL\"/>\n\
      <button type=\"submit\" class=\"btn\">Open URL</button>\n\
    </form>\n\
    <p class=\"status-note\" id=\"action-feedback\">Loopback routes ready: /v1/profiles, /v1/profiles/:id/run, /v1/profiles/:id/open-url, /v1/profiles/:id/storage-state.</p>\n\
  </section>\n\
</main>\n\
<script>\n\
(function() {{\n\
  var uiToken = document.body.getAttribute('data-donut-ui-token') || '';\n\
  function donutPostHeaders() {{\n\
    return {{ 'Content-Type': 'application/json', 'X-Arc-Donut-Ui-Token': uiToken }};\n\
  }}\n\
  var themeBtn = document.getElementById('theme-btn');\n\
  if (themeBtn) {{\n\
    themeBtn.addEventListener('click', function() {{\n\
      var cur = document.body.getAttribute('data-theme') || 'paper';\n\
      document.body.setAttribute('data-theme', cur === 'paper' ? 'dark' : 'paper');\n\
    }});\n\
  }}\n\
  var fb = document.getElementById('action-feedback');\n\
  Array.from(document.querySelectorAll('[data-run-profile]')).forEach(function(btn) {{\n\
    btn.addEventListener('click', function() {{\n\
      var id = btn.getAttribute('data-run-profile');\n\
      fetch('/v1/profiles/' + encodeURIComponent(id) + '/run', {{\n\
        method: 'POST',\n\
        headers: donutPostHeaders(),\n\
        body: JSON.stringify({{ headless: false }})\n\
      }}).then(function(r) {{ return r.json(); }}).then(function(d) {{\n\
        if (fb) fb.textContent = d.ok ? ('Launched profile ' + id + '.') : ('Error: ' + (d.error || 'failed'));\n\
      }});\n\
    }});\n\
  }});\n\
  var form = document.getElementById('open-url-form');\n\
  if (form) {{\n\
    form.addEventListener('submit', function(ev) {{\n\
      ev.preventDefault();\n\
      var id = document.getElementById('profile-select').value;\n\
      var url = document.getElementById('url-input').value.trim();\n\
      fetch('/v1/profiles/' + encodeURIComponent(id) + '/open-url', {{\n\
        method: 'POST',\n\
        headers: donutPostHeaders(),\n\
        body: JSON.stringify({{ url: url }})\n\
      }}).then(function(r) {{ return r.json(); }}).then(function(d) {{\n\
        if (fb) fb.textContent = d.ok ? ('Opened ' + url + ' in ' + id + '.') : ('Error: ' + (d.error || 'failed'));\n\
      }});\n\
    }});\n\
  }}\n\
}})();\n\
</script>\n\
</body>\n\
</html>\n",
        theme = theme,
        ui_token = escape_html(donut_ui_session_token()),
        port = port,
        rows = rows_html,
    )
}

fn escape_html(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

fn write_http_response(stream: &mut TcpStream, status: &str, ctype: &str, body: &[u8]) {
    let head = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {ctype}\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(body);
    let _ = stream.flush();
}

fn write_json(stream: &mut TcpStream, status: &str, val: &Value) {
    let s = val.to_string();
    write_http_response(stream, status, "application/json; charset=utf-8", s.as_bytes());
}

fn host_allowed(host: &str, port: u16) -> bool {
    let h = host.trim().to_ascii_lowercase();
    h == format!("127.0.0.1:{port}")
        || h == format!("localhost:{port}")
        || h == "127.0.0.1"
        || h == "localhost"
}

fn origin_allowed(origin: &str, port: u16) -> bool {
    let o = origin.trim().to_ascii_lowercase();
    o.is_empty()
        || o == format!("http://127.0.0.1:{port}")
        || o == format!("http://localhost:{port}")
}

fn is_json_content_type(raw: &str) -> bool {
    raw.split(';')
        .next()
        .unwrap_or("")
        .trim()
        .eq_ignore_ascii_case("application/json")
}

pub fn load_existing_donut_token() -> Option<String> {
    if let Ok(raw) = std::env::var("ARC_DONUT_TOKEN").or_else(|_| std::env::var("ARC_DONUT_API_TOKEN")) {
        let trimmed = raw.trim();
        if trimmed.len() >= 16 {
            return Some(trimmed.to_string());
        }
    }
    let home = default_arc_home()?;
    for name in [".donut-token", ".gateway-token"] {
        if let Ok(raw) = fs::read_to_string(home.join(name)) {
            let trimmed = raw.trim();
            if trimmed.len() >= 16 {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

static DONUT_UI_SESSION_TOKEN: OnceLock<String> = OnceLock::new();

pub fn donut_ui_session_token() -> &'static str {
    DONUT_UI_SESSION_TOKEN
        .get_or_init(|| {
            generate_random_hex_token().expect("failed generating Donut UI session token")
        })
        .as_str()
}

pub fn load_or_provision_donut_token() -> Option<String> {
    if let Some(existing) = load_existing_donut_token() {
        return Some(existing);
    }
    let home = default_arc_home()?;
    let _ = fs::create_dir_all(&home);
    let tok = generate_random_hex_token().ok()?;
    let path = home.join(".donut-token");
    if fs::write(&path, format!("{tok}\n")).is_ok() {
        Some(tok)
    } else {
        None
    }
}

fn required_daemon_token() -> Option<String> {
    load_or_provision_donut_token()
}

pub fn handle_donut_connection(
    stream: &mut TcpStream,
    state: &Arc<Mutex<DonutState>>,
    port: u16,
    expected_token: Option<&str>,
) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));

    let mut buf = Vec::with_capacity(4096);
    let mut chunk = [0u8; 4096];
    let header_end = loop {
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos + 4;
        }
        if buf.len() >= MAX_REQ_BYTES {
            write_json(stream, "413 Payload Too Large", &json!({"ok": false, "error": "headers too large"}));
            return;
        }
        match stream.read(&mut chunk) {
            Ok(0) | Err(_) => return,
            Ok(n) => buf.extend_from_slice(&chunk[..n]),
        }
    };

    let head_str = match std::str::from_utf8(&buf[..header_end]) {
        Ok(s) => s,
        Err(_) => {
            write_json(stream, "400 Bad Request", &json!({"ok": false, "error": "invalid utf-8"}));
            return;
        }
    };

    let mut lines = head_str.split("\r\n");
    let first = lines.next().unwrap_or("");
    let mut parts = first.split_whitespace();
    let method = parts.next().unwrap_or("");
    let raw_target = parts.next().unwrap_or("/");

    let mut host_hdr = String::new();
    let mut origin_hdr = String::new();
    let mut ctype_hdr = String::new();
    let mut auth_hdr = String::new();
    let mut ui_tok_hdr = String::new();
    let mut content_len = 0usize;
    for line in lines {
        if line.is_empty() {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            let kn = k.trim();
            let vn = v.trim();
            if kn.eq_ignore_ascii_case("host") {
                host_hdr = vn.to_string();
            } else if kn.eq_ignore_ascii_case("origin") {
                origin_hdr = vn.to_string();
            } else if kn.eq_ignore_ascii_case("content-type") {
                ctype_hdr = vn.to_string();
            } else if kn.eq_ignore_ascii_case("authorization") {
                auth_hdr = vn.to_string();
            } else if kn.eq_ignore_ascii_case("x-arc-donut-ui-token") {
                ui_tok_hdr = vn.to_string();
            } else if kn.eq_ignore_ascii_case("content-length") {
                content_len = vn.parse::<usize>().unwrap_or(0);
            }
        }
    }

    if host_hdr.is_empty() || !host_allowed(&host_hdr, port) {
        write_json(stream, "403 Forbidden", &json!({"ok": false, "error": "forbidden host"}));
        return;
    }
    if method.eq_ignore_ascii_case("POST") && !origin_allowed(&origin_hdr, port) {
        write_json(stream, "403 Forbidden", &json!({"ok": false, "error": "forbidden origin"}));
        return;
    }
    if method.eq_ignore_ascii_case("POST") && !is_json_content_type(&ctype_hdr) {
        write_json(
            stream,
            "415 Unsupported Media Type",
            &json!({"ok": false, "error": "application/json required"}),
        );
        return;
    }
    if content_len > MAX_REQ_BYTES {
        write_json(stream, "413 Payload Too Large", &json!({"ok": false, "error": "body too large"}));
        return;
    }

    let mut body = Vec::with_capacity(content_len);
    let initial = &buf[header_end..];
    let take = initial.len().min(content_len);
    body.extend_from_slice(&initial[..take]);
    while body.len() < content_len {
        let rem = content_len - body.len();
        let to_read = rem.min(chunk.len());
        match stream.read(&mut chunk[..to_read]) {
            Ok(0) | Err(_) => break,
            Ok(n) => body.extend_from_slice(&chunk[..n]),
        }
    }

    let (path, query) = match raw_target.split_once('?') {
        Some((p, q)) => (p, q),
        None => (raw_target, ""),
    };

    if method == "GET" && path == "/health" {
        write_json(
            stream,
            "200 OK",
            &json!({
                "ok": true,
                "name": "arc-donut",
                "version": crate::VERSION,
                "port": port,
                "localAutomation": true,
                "cdpEngine": true,
                "browserAvailable": crate::cdp::discover_chromium_binary().is_some(),
                "dsh_dependency": false,
            }),
        );
        return;
    }

    if method == "GET" && path == "/" {
        let theme = query
            .split('&')
            .find_map(|kv| kv.strip_prefix("theme="))
            .unwrap_or("paper");
        let guard = state.lock().unwrap_or_else(|e| e.into_inner());
        let html = render_donut_ui(&guard, port, theme);
        write_http_response(stream, "200 OK", "text/html; charset=utf-8", html.as_bytes());
        return;
    }

    if let Some(tok) = expected_token {
        let trimmed = auth_hdr.trim();
        let provided = trimmed
            .strip_prefix("Bearer ")
            .or_else(|| trimmed.strip_prefix("bearer "))
            .map(str::trim)
            .unwrap_or("");
        let bearer_ok = constant_time_eq(provided.as_bytes(), tok.trim().as_bytes());
        let is_ui_launch_or_open = method == "POST"
            && path.strip_prefix("/v1/profiles/").is_some_and(|rest| {
                let mut segs = rest.split('/');
                segs.next().is_some_and(valid_id)
                    && matches!(segs.next(), Some("run" | "open-url"))
                    && segs.next().is_none()
            });
        let ui_ok = is_ui_launch_or_open
            && constant_time_eq(
                ui_tok_hdr.trim().as_bytes(),
                donut_ui_session_token().as_bytes(),
            );
        if !(bearer_ok || ui_ok) {
            write_json(stream, "401 Unauthorized", &json!({"ok": false, "error": "unauthorized"}));
            return;
        }
    }

    if method == "GET" && path == "/v1/profiles" {
        let guard = state.lock().unwrap_or_else(|e| e.into_inner());
        let profiles: Vec<Value> = guard.profiles.iter().map(DonutProfile::to_summary_json).collect();
        write_json(stream, "200 OK", &json!({ "ok": true, "profiles": profiles }));
        return;
    }

    if method == "POST" && path == "/v1/profiles" {
        let payload: Value = match serde_json::from_slice(&body) {
            Ok(v) => v,
            Err(_) => {
                write_json(stream, "400 Bad Request", &json!({"ok": false, "error": "invalid json"}));
                return;
            }
        };
        let id = payload.get("id").or_else(|| payload.get("name")).and_then(Value::as_str).unwrap_or("").trim();
        if !valid_id(id) {
            write_json(stream, "400 Bad Request", &json!({"ok": false, "error": "invalid profile id"}));
            return;
        }
        let name = payload.get("name").and_then(Value::as_str).unwrap_or(id).trim().to_string();
        let label = payload.get("label").and_then(Value::as_str).unwrap_or(&name).trim().to_string();
        let class = payload.get("class").and_then(Value::as_str).unwrap_or("personal").trim().to_string();
        let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = guard.profiles.iter_mut().find(|p| p.id == id) {
            existing.name = name;
            existing.label = label;
            existing.class = class;
        } else {
            guard.profiles.push(DonutProfile {
                id: id.to_string(),
                name,
                label,
                class,
                running: false,
                headless: false,
                last_url: String::new(),
                updated_roman: "17.XII.2026".to_string(),
                cookies: Vec::new(),
                origins: Vec::new(),
            });
        }
        let _ = guard.persist();
        write_json(stream, "200 OK", &json!({ "ok": true, "profileId": id }));
        return;
    }

    if let Some(rest) = path.strip_prefix("/v1/profiles/") {
        let segments: Vec<&str> = rest.split('/').collect();
        if segments.len() == 2 && valid_id(segments[0]) {
            let profile_id = segments[0];
            let action = segments[1];
            match (method, action) {
                ("POST", "run") => {
                    let payload: Value = if body.is_empty() {
                        json!({})
                    } else {
                        match serde_json::from_slice(&body) {
                            Ok(v) => v,
                            Err(_) => {
                                write_json(stream, "400 Bad Request", &json!({"ok": false, "error": "invalid json"}));
                                return;
                            }
                        }
                    };
                    let headless = payload.get("headless").and_then(Value::as_bool).unwrap_or(false);
                    let maybe_url = payload.get("url").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty());
                    if let Some(u) = maybe_url {
                        if !valid_http_url(u) {
                            write_json(stream, "400 Bad Request", &json!({"ok": false, "error": "url must be an http(s) URL"}));
                            return;
                        }
                    }
                    let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());
                    let Some(profile) = guard.profiles.iter_mut().find(|p| p.id == profile_id || p.name == profile_id) else {
                        write_json(stream, "404 Not Found", &json!({"ok": false, "error": "profile not found"}));
                        return;
                    };
                    profile.running = true;
                    profile.headless = headless;
                    if let Some(u) = maybe_url {
                        profile.last_url = u.to_string();
                    }
                    let final_url = profile.last_url.clone();
                    let _ = guard.persist();
                    write_json(
                        stream,
                        "200 OK",
                        &json!({
                            "ok": true,
                            "profileId": profile_id,
                            "running": true,
                            "headless": headless,
                            "url": final_url,
                        }),
                    );
                    return;
                }
                ("POST", "open-url") => {
                    let payload: Value = match serde_json::from_slice(&body) {
                        Ok(v) => v,
                        Err(_) => {
                            write_json(stream, "400 Bad Request", &json!({"ok": false, "error": "invalid json"}));
                            return;
                        }
                    };
                    let url = payload.get("url").and_then(Value::as_str).unwrap_or("").trim();
                    if !valid_http_url(url) {
                        write_json(stream, "400 Bad Request", &json!({"ok": false, "error": "url must be an http(s) URL"}));
                        return;
                    }
                    let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());
                    let Some(profile) = guard.profiles.iter_mut().find(|p| p.id == profile_id || p.name == profile_id) else {
                        write_json(stream, "404 Not Found", &json!({"ok": false, "error": "profile not found"}));
                        return;
                    };
                    profile.running = true;
                    profile.last_url = url.to_string();
                    let _ = guard.persist();
                    write_json(
                        stream,
                        "200 OK",
                        &json!({ "ok": true, "profileId": profile_id, "url": url }),
                    );
                    return;
                }
                ("GET", "storage-state") => {
                    let guard = state.lock().unwrap_or_else(|e| e.into_inner());
                    let Some(profile) = guard.profiles.iter().find(|p| p.id == profile_id || p.name == profile_id) else {
                        write_json(stream, "404 Not Found", &json!({"ok": false, "error": "profile not found"}));
                        return;
                    };
                    write_json(
                        stream,
                        "200 OK",
                        &json!({
                            "ok": true,
                            "profileId": profile.id,
                            "cookies": profile.cookies,
                            "origins": profile.origins,
                        }),
                    );
                    return;
                }
                ("POST", "storage-state") => {
                    let payload: Value = match serde_json::from_slice(&body) {
                        Ok(v) => v,
                        Err(_) => {
                            write_json(stream, "400 Bad Request", &json!({"ok": false, "error": "invalid json"}));
                            return;
                        }
                    };
                    let cookies: Vec<Value> = payload
                        .get("cookies")
                        .and_then(Value::as_array)
                        .map(|arr| arr.iter().map(crate::cdp::sanitize_cookie_record).collect())
                        .unwrap_or_default();
                    let origins = payload.get("origins").and_then(Value::as_array).cloned().unwrap_or_default();
                    let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());
                    let Some(profile) = guard.profiles.iter_mut().find(|p| p.id == profile_id || p.name == profile_id) else {
                        write_json(stream, "404 Not Found", &json!({"ok": false, "error": "profile not found"}));
                        return;
                    };
                    profile.cookies = cookies;
                    profile.origins = origins;
                    let count = profile.cookies.len();
                    let _ = guard.persist();
                    write_json(
                        stream,
                        "200 OK",
                        &json!({ "ok": true, "profileId": profile_id, "cookieCount": count }),
                    );
                    return;
                }
                ("POST", "observe") => {
                    let mut payload: Value = if body.is_empty() {
                        json!({})
                    } else {
                        match serde_json::from_slice(&body) {
                            Ok(v) => v,
                            Err(_) => {
                                write_json(stream, "400 Bad Request", &json!({"ok": false, "error": "invalid json"}));
                                return;
                            }
                        }
                    };
                    if let Some(obj) = payload.as_object_mut() {
                        obj.remove("wsUrl");
                    }
                    let (resolved_id, data_dir, headless, initial_url) = {
                        let guard = state.lock().unwrap_or_else(|e| e.into_inner());
                        let Some(profile) = guard.profiles.iter().find(|p| p.id == profile_id || p.name == profile_id) else {
                            write_json(stream, "404 Not Found", &json!({"ok": false, "error": "profile not found"}));
                            return;
                        };
                        let h = payload
                            .get("headless")
                            .and_then(Value::as_bool)
                            .unwrap_or(profile.headless || profile.id == "research");
                        let u = payload
                            .get("url")
                            .and_then(Value::as_str)
                            .map(str::to_string)
                            .or_else(|| (!profile.last_url.is_empty()).then(|| profile.last_url.clone()));
                        (
                            profile.id.clone(),
                            guard.profile_data_dir(&profile.id),
                            h,
                            u,
                        )
                    };
                    match crate::cdp::global_donut_engine().observe(
                        &resolved_id,
                        data_dir.as_deref(),
                        headless,
                        initial_url.as_deref(),
                        &payload,
                    ) {
                        Ok(snap) => {
                            let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());
                            if let Some(profile) = guard.profiles.iter_mut().find(|p| p.id == resolved_id) {
                                profile.running = true;
                                profile.headless = headless;
                                if valid_http_url(&snap.url) {
                                    profile.last_url = snap.url.clone();
                                }
                                let _ = guard.persist();
                            }
                            write_json(stream, "200 OK", &snap.to_json());
                        }
                        Err(err) => {
                            write_json(stream, "502 Bad Gateway", &json!({"ok": false, "error": err}));
                        }
                    }
                    return;
                }
                ("POST", "act") => {
                    let mut payload: Value = match serde_json::from_slice(&body) {
                        Ok(v) => v,
                        Err(_) => {
                            write_json(stream, "400 Bad Request", &json!({"ok": false, "error": "invalid json"}));
                            return;
                        }
                    };
                    if let Some(obj) = payload.as_object_mut() {
                        obj.remove("wsUrl");
                    }
                    let (resolved_id, data_dir, headless, initial_url) = {
                        let guard = state.lock().unwrap_or_else(|e| e.into_inner());
                        let Some(profile) = guard.profiles.iter().find(|p| p.id == profile_id || p.name == profile_id) else {
                            write_json(stream, "404 Not Found", &json!({"ok": false, "error": "profile not found"}));
                            return;
                        };
                        let h = payload
                            .get("headless")
                            .and_then(Value::as_bool)
                            .unwrap_or(profile.headless || profile.id == "research");
                        let u = (!profile.last_url.is_empty()).then(|| profile.last_url.clone());
                        (
                            profile.id.clone(),
                            guard.profile_data_dir(&profile.id),
                            h,
                            u,
                        )
                    };
                    match crate::cdp::global_donut_engine().act(
                        &resolved_id,
                        data_dir.as_deref(),
                        headless,
                        initial_url.as_deref(),
                        &payload,
                    ) {
                        Ok((summary, synced_cookies)) => {
                            let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());
                            if let Some(profile) = guard.profiles.iter_mut().find(|p| p.id == resolved_id) {
                                profile.running = true;
                                profile.headless = headless;
                                if let Some(u) = summary
                                    .pointer("/finalObservation/url")
                                    .and_then(Value::as_str)
                                    .filter(|u| valid_http_url(u))
                                {
                                    profile.last_url = u.to_string();
                                }
                                if let Some(cookies) = synced_cookies {
                                    profile.cookies = cookies;
                                }
                                let _ = guard.persist();
                            }
                            write_json(stream, "200 OK", &summary);
                        }
                        Err(err) => {
                            write_json(stream, "502 Bad Gateway", &json!({"ok": false, "error": err}));
                        }
                    }
                    return;
                }
                ("POST", "stop") => {
                    let stopped = crate::cdp::global_donut_engine().stop_profile(profile_id);
                    let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some(profile) = guard.profiles.iter_mut().find(|p| p.id == profile_id || p.name == profile_id) {
                        profile.running = false;
                        let _ = guard.persist();
                    }
                    write_json(
                        stream,
                        "200 OK",
                        &json!({ "ok": true, "profileId": profile_id, "stopped": stopped }),
                    );
                    return;
                }
                _ => {}
            }
        }
    }

    write_json(stream, "404 Not Found", &json!({ "ok": false, "error": "route not found" }));
}

pub fn serve_donut_on(
    listener: TcpListener,
    state: Arc<Mutex<DonutState>>,
    expected_token: Option<String>,
) -> Result<(), String> {
    let port = listener
        .local_addr()
        .map_err(|e| format!("failed reading donut listener addr: {e}"))?
        .port();
    for conn in listener.incoming() {
        match conn {
            Ok(mut stream) => {
                handle_donut_connection(&mut stream, &state, port, expected_token.as_deref());
            }
            Err(err) => return Err(format!("donut accept error: {err}")),
        }
    }
    Ok(())
}

pub fn run_donut_cli(args: &[String]) -> Result<(), String> {
    let mut port = std::env::var("ARC_DONUT_PORT")
        .ok()
        .and_then(|v| v.parse::<u16>().ok())
        .unwrap_or(DONUT_DEFAULT_PORT);
    let mut cmd = "serve";
    let mut i = 0usize;
    while i < args.len() {
        match args[i].as_str() {
            "version" | "--version" | "-V" => {
                println!("arc-donut {} (zero-DSH pure-Rust daemon)", crate::VERSION);
                return Ok(());
            }
            "status" => {
                cmd = "status";
                i += 1;
            }
            "serve" | "--daemon" | "--headless" => {
                cmd = "serve";
                i += 1;
            }
            "--port" if i + 1 < args.len() => {
                port = args[i + 1]
                    .parse::<u16>()
                    .map_err(|_| "invalid --port value".to_string())?;
                i += 2;
            }
            arg if arg.starts_with("--port=") => {
                port = arg["--port=".len()..]
                    .parse::<u16>()
                    .map_err(|_| "invalid --port value".to_string())?;
                i += 1;
            }
            "--help" | "-h" => {
                println!("Usage: donut-browser-daemon [version | status | serve [--port N]]");
                return Ok(());
            }
            _ => {
                i += 1;
            }
        }
    }

    let state = DonutState::open(None);
    if cmd == "status" {
        let out = json!({
            "ok": true,
            "name": "arc-donut",
            "version": crate::VERSION,
            "dsh_dependency": false,
            "api": format!("http://127.0.0.1:{port}"),
            "profiles": state.profiles.iter().map(DonutProfile::to_summary_json).collect::<Vec<_>>(),
        });
        println!(
            "{}",
            serde_json::to_string_pretty(&out).unwrap_or_else(|_| out.to_string())
        );
        return Ok(());
    }

    let daemon_tok = required_daemon_token()
        .ok_or_else(|| "failed to load or provision Donut bearer token".to_string())?;
    let listener = TcpListener::bind(("127.0.0.1", port))
        .map_err(|e| format!("failed binding 127.0.0.1:{port}: {e}"))?;
    let bound_port = listener.local_addr().map(|a| a.port()).unwrap_or(port);
    if port == 0 {
        println!("arc-donut listening on http://127.0.0.1:{bound_port}");
    }
    serve_donut_on(listener, Arc::new(Mutex::new(state)), Some(daemon_tok))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::browser::DonutClient;
    use std::thread;

    #[test]
    fn real_donut_daemon_serves_profiles_run_open_url_storage_state_and_visual_floor_ui() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let state = Arc::new(Mutex::new(DonutState::in_memory()));
        let state_srv = Arc::clone(&state);
        thread::spawn(move || {
            let _ = serve_donut_on(listener, state_srv, None);
        });

        let client = DonutClient::new(port);
        let listed = client.list_profiles().unwrap();
        assert_eq!(listed["ok"], true);
        let profiles = listed["profiles"].as_array().unwrap();
        assert_eq!(profiles.len(), 5);
        assert_eq!(client.find_profile_id("tor").unwrap().as_deref(), Some("tor"));
        assert_eq!(client.find_profile_id("persistent").unwrap().as_deref(), Some("persistent"));
        assert_eq!(client.find_profile_id("a2api").unwrap().as_deref(), Some("a2api"));

        let ran = client
            .run_profile_at("research", "https://arxiv.org/abs/2610.14224", true)
            .unwrap();
        assert_eq!(ran["ok"], true);
        assert_eq!(ran["running"], true);
        assert_eq!(ran["headless"], true);

        let opened = client
            .open_url("a2api", "https://gemini.google.com/u/0/app")
            .unwrap();
        assert_eq!(opened["ok"], true);
        assert_eq!(opened["url"], "https://gemini.google.com/u/0/app");

        let storage = client.storage_state("a2api").unwrap();
        assert_eq!(storage["ok"], true);
        assert_eq!(storage["profileId"], "a2api");
        assert!(storage["cookies"].is_array());

        // Check Visual Floor HTML at GET /
        let html = render_donut_ui(&state.lock().unwrap(), port, "paper");
        assert!(html.contains("--paper: #faf9f6;"));
        assert!(html.contains("--dark: #171614;"));
        assert!(!html.contains('\u{00b7}')); // zero middle-dots
        assert!(!html.to_lowercase().contains("transition: all"));
        assert!(!html.to_lowercase().contains("100vw"));
        assert!(!html.to_lowercase().contains("#2d6cdf"));

        // Cross-origin POST and non-JSON POST must fail closed on Donut daemon
        let mut s_origin = TcpStream::connect(("127.0.0.1", port)).unwrap();
        s_origin
            .write_all(
                format!(
                    "POST /v1/profiles/a2api/open-url HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: https://evil.example\r\nContent-Type: application/json\r\nContent-Length: 27\r\n\r\n{{\"url\":\"https://arxiv.org\"}}"
                )
                .as_bytes(),
            )
            .unwrap();
        let mut r_origin = String::new();
        s_origin.read_to_string(&mut r_origin).unwrap();
        assert!(r_origin.starts_with("HTTP/1.1 403 Forbidden"));

        let mut s_form = TcpStream::connect(("127.0.0.1", port)).unwrap();
        s_form
            .write_all(
                format!(
                    "POST /v1/profiles/a2api/open-url HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: text/plain\r\nContent-Length: 27\r\n\r\n{{\"url\":\"https://arxiv.org\"}}"
                )
                .as_bytes(),
            )
            .unwrap();
        let mut r_form = String::new();
        s_form.read_to_string(&mut r_form).unwrap();
        assert!(r_form.starts_with("HTTP/1.1 415 Unsupported Media Type"));

        // Empty-body POST without Content-Type: application/json and application/jsonx must also fail closed with 415
        for bad_req in [
            format!("POST /v1/profiles/a2api/run HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Length: 0\r\n\r\n"),
            format!("POST /v1/profiles/a2api/run HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/jsonx\r\nContent-Length: 2\r\n\r\n{{}}"),
        ] {
            let mut s_bad = TcpStream::connect(("127.0.0.1", port)).unwrap();
            s_bad.write_all(bad_req.as_bytes()).unwrap();
            let mut r_bad = String::new();
            s_bad.read_to_string(&mut r_bad).unwrap();
            assert!(
                r_bad.starts_with("HTTP/1.1 415 Unsupported Media Type"),
                "expected 415, got {r_bad}"
            );
        }

        // Token-protected Donut listener enforces constant-time Bearer check before cookie export
        let auth_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let auth_port = auth_listener.local_addr().unwrap().port();
        let auth_state = Arc::new(Mutex::new(DonutState::in_memory()));
        let expected_tok = "donut-test-bearer-secret-0123456789".to_string();
        let expected_srv = expected_tok.clone();
        thread::spawn(move || {
            let _ = serve_donut_on(auth_listener, auth_state, Some(expected_srv));
        });
        assert!(DonutClient::new(auth_port).storage_state("a2api").is_err());
        let authed_client = DonutClient {
            port: auth_port,
            token: Some(expected_tok),
        };
        let authed_storage = authed_client.storage_state("a2api").unwrap();
        assert_eq!(authed_storage["ok"], true);

        // Donut UI Launch and Open URL succeed on token-protected listener via X-Arc-Donut-Ui-Token,
        // while cookie export (/storage-state) still rejects X-Arc-Donut-Ui-Token without Bearer token!
        let ui_tok = donut_ui_session_token();
        let run_body = r#"{"headless":true}"#;
        let mut s_ui_run = TcpStream::connect(("127.0.0.1", auth_port)).unwrap();
        s_ui_run
            .write_all(
                format!(
                    "POST /v1/profiles/a2api/run HTTP/1.1\r\nHost: 127.0.0.1:{auth_port}\r\nContent-Type: application/json\r\nX-Arc-Donut-Ui-Token: {ui_tok}\r\nContent-Length: {}\r\n\r\n{run_body}",
                    run_body.len()
                )
                .as_bytes(),
            )
            .unwrap();
        let mut r_ui_run = String::new();
        s_ui_run.read_to_string(&mut r_ui_run).unwrap();
        assert!(r_ui_run.starts_with("HTTP/1.1 200 OK"), "UI run failed: {r_ui_run}");

        let open_body = r#"{"url":"https://arxiv.org"}"#;
        let mut s_ui_open = TcpStream::connect(("127.0.0.1", auth_port)).unwrap();
        s_ui_open
            .write_all(
                format!(
                    "POST /v1/profiles/a2api/open-url HTTP/1.1\r\nHost: 127.0.0.1:{auth_port}\r\nContent-Type: application/json\r\nX-Arc-Donut-Ui-Token: {ui_tok}\r\nContent-Length: {}\r\n\r\n{open_body}",
                    open_body.len()
                )
                .as_bytes(),
            )
            .unwrap();
        let mut r_ui_open = String::new();
        s_ui_open.read_to_string(&mut r_ui_open).unwrap();
        assert!(r_ui_open.starts_with("HTTP/1.1 200 OK"), "UI open-url failed: {r_ui_open}");

        let mut s_ui_cookies = TcpStream::connect(("127.0.0.1", auth_port)).unwrap();
        s_ui_cookies
            .write_all(
                format!(
                    "GET /v1/profiles/a2api/storage-state HTTP/1.1\r\nHost: 127.0.0.1:{auth_port}\r\nX-Arc-Donut-Ui-Token: {ui_tok}\r\n\r\n"
                )
                .as_bytes(),
            )
            .unwrap();
        let mut r_ui_cookies = String::new();
        s_ui_cookies.read_to_string(&mut r_ui_cookies).unwrap();
        assert!(
            r_ui_cookies.starts_with("HTTP/1.1 401 Unauthorized"),
            "UI token must never authorize storage-state cookie export: {r_ui_cookies}"
        );
    }
}
