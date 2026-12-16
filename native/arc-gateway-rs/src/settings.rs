use crate::config::{resolve_key, Config};
use serde_json::{json, Map, Value};
use std::path::Path;

pub fn sorted_key_refs(cfg: &Config) -> Vec<String> {
    let mut refs: Vec<String> = cfg
        .routes
        .iter()
        .map(|r| r.key_ref.trim())
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect();
    refs.sort();
    refs.dedup();
    refs
}

pub fn config_json(cfg: &Config, key_refs: &[String], home: &Path) -> Value {
    let routes: Vec<Value> = cfg
        .routes
        .iter()
        .map(|r| {
            json!({
                "prefix": r.prefix,
                "target": r.target,
                "keyRef": r.key_ref,
                "auth": r.auth,
            })
        })
        .collect();

    let mut keys = Map::new();
    for r in key_refs {
        let name = r.trim();
        if !name.is_empty() {
            let present = resolve_key(home, name).is_some();
            keys.insert(name.to_string(), Value::Bool(present));
        }
    }

    json!({
        "port": cfg.port,
        "defaultReasoningEffort": cfg.default_reasoning_effort,
        "forceReasoningEffort": cfg.force_reasoning_effort,
        "temperature": cfg.temperature,
        "maxTokens": cfg.max_tokens,
        "routes": routes,
        "keys": keys,
        "promptCaching": {
            "enabled": cfg.prompt_caching_enabled,
            "ttl": cfg.prompt_caching_ttl,
        },
    })
}

pub fn render_html(port: u16, key_refs: &[String]) -> String {
    let mut unique_refs: Vec<String> = key_refs
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect();
    unique_refs.sort();
    unique_refs.dedup();

    let mut key_rows = String::new();
    if unique_refs.is_empty() {
        key_rows.push_str("<p class=\"muted\">No route key references configured.</p>\n");
    } else {
        for k in &unique_refs {
            let esc = escape_html(k);
            key_rows.push_str("<div class=\"row\">\n");
            key_rows.push_str(&format!(
                "  <label>{esc} <span class=\"badge\" data-key-status=\"{esc}\">unknown</span></label>\n"
            ));
            key_rows.push_str(&format!(
                "  <input type=\"password\" data-key-ref=\"{esc}\" placeholder=\"Leave blank to keep existing\" autocomplete=\"off\" />\n"
            ));
            key_rows.push_str("</div>\n");
        }
    }

    let mut html = String::new();
    html.push_str("<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\" />\n");
    html.push_str("<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\" />\n");
    html.push_str("<title>Arc gateway</title>\n<style>\n");
    html.push_str("body{font-family:system-ui,-apple-system,sans-serif;max-width:640px;margin:2rem auto;padding:0 1rem;background:#111;color:#eee}\n");
    html.push_str("h1{font-size:1.35rem;margin-bottom:.25rem}\n");
    html.push_str(".sub,.muted{color:#9aa;font-size:.9rem}\n");
    html.push_str("fieldset{border:1px solid #333;border-radius:8px;padding:1rem;margin:1rem 0}\n");
    html.push_str("legend{padding:0 .4rem;color:#ccc;font-weight:600}\n");
    html.push_str(".row{display:flex;flex-direction:column;gap:.3rem;margin:.7rem 0}\n");
    html.push_str("input,select{background:#1c1c1c;color:#eee;border:1px solid #3a3a3a;border-radius:6px;padding:.45rem .6rem;font-size:.95rem}\n");
    html.push_str("button{background:#2d6cdf;color:#fff;border:none;border-radius:6px;padding:.55rem 1.1rem;font-size:.95rem;cursor:pointer}\n");
    html.push_str("button:hover{background:#2459b8}\n");
    html.push_str(".badge{font-size:.78rem;padding:.1rem .4rem;border-radius:4px;background:#2a2a2a;color:#bbb}\n");
    html.push_str(".badge.ok{background:#183a24;color:#6ee7a0}\n");
    html.push_str(".badge.missing{background:#3a1c1c;color:#f58a8a}\n");
    html.push_str("#status{margin-left:.75rem;font-size:.9rem}\n");
    html.push_str("</style>\n</head>\n<body>\n");
    html.push_str("<h1>Arc gateway</h1>\n");
    html.push_str(&format!("<div class=\"sub\">Listening on 127.0.0.1:{port}</div>\n"));

    html.push_str("<fieldset>\n<legend>Authentication</legend>\n<div class=\"row\">\n");
    html.push_str("<label for=\"gatewayToken\">Gateway Token (X-Arc-Gateway-Token)</label>\n");
    html.push_str("<input id=\"gatewayToken\" type=\"password\" placeholder=\"Required if gatewayToken is set\" autocomplete=\"off\" />\n");
    html.push_str("</div>\n</fieldset>\n");

    html.push_str("<fieldset>\n<legend>Inference Defaults</legend>\n");
    html.push_str("<div class=\"row\">\n<label for=\"defaultReasoningEffort\">defaultReasoningEffort</label>\n");
    html.push_str("<input id=\"defaultReasoningEffort\" type=\"text\" placeholder=\"e.g. medium\" />\n</div>\n");
    html.push_str("<div class=\"row\">\n<label for=\"forceReasoningEffort\">forceReasoningEffort</label>\n");
    html.push_str("<input id=\"forceReasoningEffort\" type=\"text\" placeholder=\"optional override\" />\n</div>\n");
    html.push_str("<div class=\"row\">\n<label for=\"temperature\">temperature</label>\n");
    html.push_str("<input id=\"temperature\" type=\"number\" step=\"any\" placeholder=\"unset\" />\n</div>\n");
    html.push_str("<div class=\"row\">\n<label for=\"maxTokens\">maxTokens</label>\n");
    html.push_str("<input id=\"maxTokens\" type=\"number\" step=\"1\" min=\"1\" placeholder=\"unset\" />\n</div>\n");
    html.push_str("</fieldset>\n");

    html.push_str("<fieldset>\n<legend>API Keys</legend>\n");
    html.push_str(&key_rows);
    html.push_str("</fieldset>\n");

    html.push_str("<div>\n<button id=\"saveBtn\" type=\"button\">Save</button>\n");
    html.push_str("<button id=\"reloadBtn\" type=\"button\">Reload</button>\n");
    html.push_str("<span id=\"status\"></span>\n</div>\n");

    html.push_str("<script>\n");
    html.push_str("function authHeaders() {\n");
    html.push_str("  const tok = document.getElementById('gatewayToken').value.trim();\n");
    html.push_str("  return tok ? { 'X-Arc-Gateway-Token': tok } : {};\n");
    html.push_str("}\n");
    html.push_str("function setStatus(msg) {\n");
    html.push_str("  document.getElementById('status').textContent = msg;\n");
    html.push_str("}\n");
    html.push_str("async function loadConfig() {\n");
    html.push_str("  try {\n");
    html.push_str("    const res = await fetch('/api/config', { headers: authHeaders() });\n");
    html.push_str("    if (!res.ok) { setStatus('Load failed: ' + res.status); return; }\n");
    html.push_str("    const cfg = await res.json();\n");
    html.push_str("    document.getElementById('defaultReasoningEffort').value = cfg.defaultReasoningEffort || '';\n");
    html.push_str("    document.getElementById('forceReasoningEffort').value = cfg.forceReasoningEffort || '';\n");
    html.push_str("    document.getElementById('temperature').value = cfg.temperature ?? '';\n");
    html.push_str("    document.getElementById('maxTokens').value = cfg.maxTokens ?? '';\n");
    html.push_str("    const keys = cfg.keys || {};\n");
    html.push_str("    document.querySelectorAll('[data-key-status]').forEach(el => {\n");
    html.push_str("      const ref = el.getAttribute('data-key-status');\n");
    html.push_str("      const ok = Boolean(keys[ref]);\n");
    html.push_str("      el.textContent = ok ? 'configured' : 'missing';\n");
    html.push_str("      el.className = 'badge ' + (ok ? 'ok' : 'missing');\n");
    html.push_str("    });\n");
    html.push_str("    setStatus('Loaded');\n");
    html.push_str("  } catch (err) {\n");
    html.push_str("    setStatus('Load error: ' + err);\n");
    html.push_str("  }\n");
    html.push_str("}\n");
    html.push_str("async function saveConfig() {\n");
    html.push_str("  const tempRaw = document.getElementById('temperature').value.trim();\n");
    html.push_str("  const maxRaw = document.getElementById('maxTokens').value.trim();\n");
    html.push_str("  const keys = {};\n");
    html.push_str("  document.querySelectorAll('input[data-key-ref]').forEach(inp => {\n");
    html.push_str("    if (inp.value.trim()) { keys[inp.getAttribute('data-key-ref')] = inp.value.trim(); }\n");
    html.push_str("  });\n");
    html.push_str("  const payload = {\n");
    html.push_str("    defaultReasoningEffort: document.getElementById('defaultReasoningEffort').value.trim(),\n");
    html.push_str("    forceReasoningEffort: document.getElementById('forceReasoningEffort').value.trim(),\n");
    html.push_str("    temperature: tempRaw === '' ? null : Number(tempRaw),\n");
    html.push_str("    maxTokens: maxRaw === '' ? null : parseInt(maxRaw, 10),\n");
    html.push_str("    keys\n");
    html.push_str("  };\n");
    html.push_str("  try {\n");
    html.push_str("    const headers = Object.assign({ 'Content-Type': 'application/json' }, authHeaders());\n");
    html.push_str("    const res = await fetch('/api/config', { method: 'POST', headers, body: JSON.stringify(payload) });\n");
    html.push_str("    if (!res.ok) { setStatus('Save failed: ' + res.status); return; }\n");
    html.push_str("    document.querySelectorAll('input[data-key-ref]').forEach(inp => { inp.value = ''; });\n");
    html.push_str("    setStatus('Saved');\n");
    html.push_str("    await loadConfig();\n");
    html.push_str("  } catch (err) {\n");
    html.push_str("    setStatus('Save error: ' + err);\n");
    html.push_str("  }\n");
    html.push_str("}\n");
    html.push_str("document.getElementById('saveBtn').addEventListener('click', saveConfig);\n");
    html.push_str("document.getElementById('reloadBtn').addEventListener('click', loadConfig);\n");
    html.push_str("loadConfig();\n");
    html.push_str("</script>\n</body>\n</html>\n");
    html
}

fn escape_html(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    fn temp_home(name: &str) -> PathBuf {
        static TEST_SEQ: AtomicU64 = AtomicU64::new(0);
        let n = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "arc_gateway_settings_{name}_{}_{n}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn html_contains_port_and_escaped_key_refs() {
        let refs = vec![
            "ZETA_KEY".to_string(),
            "<tag>&\"quote\"'".to_string(),
            "ZETA_KEY".to_string(),
        ];
        let html = render_html(18432, &refs);
        assert!(html.contains("127.0.0.1:18432"));
        assert!(html.contains("<title>Arc gateway</title>"));
        assert!(html.contains("&lt;tag&gt;&amp;&quot;quote&quot;&#39;"));
        assert!(!html.contains("<tag>"));
        assert!(html.contains("X-Arc-Gateway-Token"));
        assert!(html.contains("/api/config"));
    }

    #[test]
    fn config_json_redacts_secrets_and_reports_key_presence() {
        let home = temp_home("cfg");
        let keys_dir = home.join("keys");
        fs::create_dir_all(&keys_dir).unwrap();
        fs::write(keys_dir.join("PRESENT_KEY"), "super-secret-value-999").unwrap();
        fs::write(
            home.join(".credentials.yaml"),
            "refs:\n  PRESENT_KEY: super-secret-value-999\n",
        )
        .unwrap();
        fs::write(
            home.join("gateway.json"),
            r#"{
                "port": 19191,
                "defaultReasoningEffort": "medium",
                "forceReasoningEffort": "",
                "temperature": 0.25,
                "maxTokens": 4096,
                "routes": [
                    {
                        "prefix": "/google",
                        "target": "https://generativelanguage.googleapis.com/v1beta/openai",
                        "keyRef": "PRESENT_KEY",
                        "auth": "bearer"
                    },
                    {
                        "prefix": "/openai",
                        "target": "https://api.openai.com/v1",
                        "keyRef": "MISSING_KEY",
                        "auth": "bearer"
                    }
                ],
                "promptCaching": {
                    "enabled": true,
                    "ttl": "5m"
                }
            }"#,
        )
        .unwrap();

        let cfg = crate::config::load_config(&home);

        let refs = sorted_key_refs(&cfg);
        assert_eq!(refs, vec!["MISSING_KEY", "PRESENT_KEY"]);

        let out = config_json(&cfg, &refs, &home);
        let serialized = out.to_string();
        assert!(!serialized.contains("super-secret-value-999"));
        assert!(!serialized.contains("gateway-secret-token"));
        assert_eq!(out["port"], 19191);
        assert_eq!(out["defaultReasoningEffort"], "medium");
        assert_eq!(out["temperature"], 0.25);
        assert_eq!(out["maxTokens"], 4096);
        assert_eq!(out["keys"]["PRESENT_KEY"], true);
        assert_eq!(out["keys"]["MISSING_KEY"], false);
        assert_eq!(out["promptCaching"]["enabled"], true);
        assert_eq!(out["promptCaching"]["ttl"], "5m");

        let _ = fs::remove_dir_all(&home);
    }
}