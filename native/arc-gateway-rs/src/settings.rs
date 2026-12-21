use crate::cammut::parse_http_target;
use crate::config::{cammut_ref, known_addr, norm_upstream, plain_addr, resolve_key, Config};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::net::IpAddr;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};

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

    let mut cammut_ups = Vec::with_capacity(cfg.cammut_upstreams.len());
    let mut cammut_auth = Map::new();
    let mut cammut_present = Map::new();
    for u in &cfg.cammut_upstreams {
        let plain = plain_addr(u);
        cammut_ups.push(Value::String(plain.clone()));
        if let Some(ref_name) = cammut_ref(cfg, u) {
            let has_val = !ref_name.is_empty() && resolve_key(home, &ref_name).is_some();
            cammut_auth.insert(plain.clone(), Value::String(ref_name));
            cammut_present.insert(plain, Value::Bool(has_val));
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
        "cammut": {
            "upstreams": cammut_ups,
            "auth": cammut_auth,
            "keyPresent": cammut_present,
            "authFile": !cfg.cammut_auth_file.trim().is_empty(),
        },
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
    html.push_str("body{font-family:system-ui,-apple-system,sans-serif;max-width:640px;margin:2rem auto;padding:0 1rem;background:#171614;color:#faf9f6}\n");
    html.push_str("h1{font-size:1.35rem;margin-bottom:.25rem}\n");
    html.push_str(".sub,.muted{color:#a89272;font-size:.9rem}\n");
    html.push_str("fieldset{border:1px solid #3a342e;border-radius:8px;padding:1rem;margin:1rem 0}\n");
    html.push_str("legend{padding:0 .4rem;color:#d8d1c5;font-weight:600}\n");
    html.push_str(".row{display:flex;flex-direction:column;gap:.3rem;margin:.7rem 0}\n");
    html.push_str("input,select{background:#26231f;color:#faf9f6;border:1px solid #3a342e;border-radius:6px;padding:.45rem .6rem;font-size:.95rem}\n");
    html.push_str("button{background:#54453c;color:#faf9f6;border:none;border-radius:6px;padding:.55rem 1.1rem;font-size:.95rem;cursor:pointer}\n");
    html.push_str("button:hover{background:#6b584d}\n");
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

fn valid_effort(effort: &str) -> bool {
    matches!(
        effort,
        "" | "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "extra" | "max"
    )
}

fn valid_key_ref_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 128
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
}

fn valid_cammut_key_ref(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

fn is_loopback_host(host: &str) -> bool {
    if host.eq_ignore_ascii_case("localhost") {
        return true;
    }
    host.parse::<IpAddr>().map(|ip| ip.is_loopback()).unwrap_or(false)
}

const MAX_CAMMUT_UPSTREAMS: usize = 8;

fn merge_cammut_patch(raw_map: &mut Map<String, Value>, patch_val: &Value) -> Result<(), (u16, String)> {
    let Some(patch_obj) = patch_val.as_object() else {
        return Err((
            400,
            format!("cammut.upstreams must list 1 to {MAX_CAMMUT_UPSTREAMS} addresses"),
        ));
    };
    let Some(list) = patch_obj.get("upstreams").and_then(|v| v.as_array()) else {
        return Err((
            400,
            format!("cammut.upstreams must list 1 to {MAX_CAMMUT_UPSTREAMS} addresses"),
        ));
    };
    if list.is_empty() || list.len() > MAX_CAMMUT_UPSTREAMS {
        return Err((
            400,
            format!("cammut.upstreams must list 1 to {MAX_CAMMUT_UPSTREAMS} addresses"),
        ));
    }

    let mut ups = Vec::with_capacity(list.len());
    let mut seen = HashSet::with_capacity(list.len());
    for item in list {
        let s = item.as_str().unwrap_or("");
        let n = norm_upstream(s).map_err(|e| (400, e))?;
        if !seen.insert(n.clone()) {
            return Err((400, format!("a Cammut address is listed twice: {n}")));
        }
        ups.push(n);
    }

    let mut cm = raw_map
        .get("cammut")
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();

    let mut known = HashSet::new();
    let mut stored_as: HashMap<String, String> = HashMap::new();
    if let Some(old_arr) = cm.get("upstreams").and_then(|v| v.as_array()) {
        for old_item in old_arr {
            if let Some(s) = old_item.as_str() {
                if !s.trim().is_empty() {
                    let ka = known_addr(s);
                    known.insert(ka.clone());
                    if norm_upstream(s).is_err() {
                        stored_as.insert(ka, s.trim().trim_end_matches('/').to_string());
                    }
                }
            }
        }
    }
    for def_up in Config::default().cammut_upstreams {
        known.insert(known_addr(&def_up));
    }

    let mut old_auth: HashMap<String, String> = HashMap::new();
    if let Some(existing_auth) = cm.get("auth").and_then(|v| v.as_object()) {
        for (k, v) in existing_auth {
            if let Some(s) = v.as_str() {
                old_auth.insert(known_addr(k), s.trim().to_string());
            }
        }
    }

    let mut new_auth: HashMap<String, String> = HashMap::new();
    let has_patch_auth = patch_obj.contains_key("auth");
    let auth_src = if let Some(a_val) = patch_obj.get("auth") {
        let Some(a_obj) = a_val.as_object() else {
            return Err((400, "cammut.auth must be an object".to_string()));
        };
        Some(a_obj)
    } else {
        cm.get("auth").and_then(|v| v.as_object())
    };

    if let Some(src) = auth_src {
        for (k, v) in src {
            let Some(name_raw) = v.as_str() else {
                if has_patch_auth {
                    return Err((400, "a key name must be text".to_string()));
                }
                continue;
            };
            let name = name_raw.trim();
            let Ok(n) = norm_upstream(k) else {
                if has_patch_auth {
                    return Err((
                        400,
                        format!("cammut.auth names a server that is not in the list: {}", plain_addr(k)),
                    ));
                }
                continue;
            };
            if !seen.contains(&n) {
                if has_patch_auth {
                    return Err((
                        400,
                        format!("cammut.auth names a server that is not in the list: {}", plain_addr(k)),
                    ));
                }
                continue;
            }
            if !name.is_empty() && !valid_cammut_key_ref(name) {
                return Err((
                    400,
                    "a key name holds only letters, digits and underscores".to_string(),
                ));
            }
            new_auth.insert(n, name.to_string());
        }
    }

    for n in &ups {
        if new_auth.contains_key(n) {
            continue;
        }
        if let Some(prev) = old_auth.get(n) {
            new_auth.insert(n.clone(), prev.clone());
        } else if !known.contains(n) {
            new_auth.insert(n.clone(), String::new());
        }
    }

    for (n, name) in &new_auth {
        if name.is_empty() {
            continue;
        }
        if let Ok((is_https, host, _, _)) = parse_http_target(n) {
            if !is_https && !is_loopback_host(&host) {
                return Err((
                    400,
                    format!("a server with a key must use https unless it is on this computer: {n}"),
                ));
            }
        }
    }

    let out_ups: Vec<Value> = ups
        .iter()
        .map(|n| Value::String(stored_as.get(n).cloned().unwrap_or_else(|| n.clone())))
        .collect();
    cm.insert("upstreams".to_string(), Value::Array(out_ups));

    if new_auth.is_empty() {
        cm.remove("auth");
    } else {
        let mut sorted_keys: Vec<_> = new_auth.into_iter().collect();
        sorted_keys.sort_by(|a, b| a.0.cmp(&b.0));
        let mut auth_map = Map::new();
        for (k, v) in sorted_keys {
            auth_map.insert(k, Value::String(v));
        }
        cm.insert("auth".to_string(), Value::Object(auth_map));
    }

    raw_map.insert("cammut".to_string(), Value::Object(cm));
    Ok(())
}

/// Patches `KEY: "value"` entries inside the top-level `refs:` block of `.credentials.yaml`
/// while preserving `version: 1`, `records:` (OAuth grants), comments, and all other sections.
fn patch_credentials_yaml(existing: Option<&str>, updates: &[(String, String)]) -> String {
    let mut lines: Vec<String> = match existing {
        Some(raw) if !raw.trim().is_empty() => raw
            .lines()
            .map(|l| l.trim_end_matches('\r').to_string())
            .collect(),
        _ => vec![
            "version: 1".to_string(),
            "records: {}".to_string(),
            "refs:".to_string(),
        ],
    };

    let mut refs_idx: Option<usize> = None;
    for (idx, line) in lines.iter().enumerate() {
        let trimmed_start = line.trim_start_matches([' ', '\t']);
        if trimmed_start.is_empty() || trimmed_start.starts_with('#') {
            continue;
        }
        let indent = line.len() - trimmed_start.len();
        if indent == 0 {
            let head = trimmed_start.split('#').next().unwrap_or("").trim();
            if head == "refs:" || head == "refs: {}" || head.starts_with("refs: {}") {
                refs_idx = Some(idx);
                break;
            }
        }
    }

    let refs_header_idx = match refs_idx {
        Some(idx) => {
            lines[idx] = "refs:".to_string();
            idx
        }
        None => {
            if !lines.last().map(|l| l.is_empty()).unwrap_or(true) {
                // Append directly as a new top-level block
            }
            lines.push("refs:".to_string());
            lines.len() - 1
        }
    };

    let mut block_end = lines.len();
    for (idx, line) in lines.iter().enumerate().skip(refs_header_idx + 1) {
        let trimmed_start = line.trim_start_matches([' ', '\t']);
        if trimmed_start.is_empty() || trimmed_start.starts_with('#') {
            continue;
        }
        let indent = line.len() - trimmed_start.len();
        if indent == 0 {
            block_end = idx;
            break;
        }
    }

    let mut child_indent = "  ".to_string();
    for line in &lines[refs_header_idx + 1..block_end] {
        let trimmed_start = line.trim_start_matches([' ', '\t']);
        if trimmed_start.is_empty() || trimmed_start.starts_with('#') {
            continue;
        }
        let indent_len = line.len() - trimmed_start.len();
        if indent_len > 0 {
            child_indent = line[..indent_len].to_string();
            break;
        }
    }

    let mut insert_at = block_end;
    while insert_at > refs_header_idx + 1 && lines[insert_at - 1].trim().is_empty() {
        insert_at -= 1;
    }

    for (key_name, secret) in updates {
        let escaped = secret.replace('\\', "\\\\").replace('"', "\\\"");
        let formatted = format!("{child_indent}{key_name}: \"{escaped}\"");
        let mut replaced = false;
        for line in &mut lines[refs_header_idx + 1..block_end] {
            let trimmed_start = line.trim_start_matches([' ', '\t']);
            if trimmed_start.is_empty() || trimmed_start.starts_with('#') {
                continue;
            }
            if let Some((k, _)) = trimmed_start.split_once(':') {
                let candidate = k.trim().trim_matches('"').trim_matches('\'').trim();
                if candidate == key_name {
                    *line = formatted.clone();
                    replaced = true;
                    break;
                }
            }
        }
        if !replaced {
            lines.insert(insert_at, formatted);
            insert_at += 1;
            block_end += 1;
        }
    }

    let mut out = lines.join("\n");
    out.push('\n');
    out
}

fn default_gateway_map(cfg: &Config) -> Map<String, Value> {
    let routes_json: Vec<Value> = cfg
        .routes
        .iter()
        .map(|r| {
            json!({
                "prefix": r.prefix,
                "target": r.target,
                "keyRef": r.key_ref,
                "auth": r.auth,
                "anthropic": r.anthropic,
                "normalizeModels": r.normalize_models,
            })
        })
        .collect();

    let mut cammut_obj = Map::new();
    cammut_obj.insert("upstreams".to_string(), json!(cfg.cammut_upstreams));
    if !cfg.cammut_auth_file.is_empty() {
        cammut_obj.insert("authFile".to_string(), json!(cfg.cammut_auth_file));
    }
    if !cfg.cammut_auth.is_empty() {
        cammut_obj.insert("auth".to_string(), json!(cfg.cammut_auth));
    }

    let doc = json!({
        "port": cfg.port,
        "defaultReasoningEffort": cfg.default_reasoning_effort,
        "forceReasoningEffort": cfg.force_reasoning_effort,
        "temperature": cfg.temperature,
        "maxTokens": cfg.max_tokens,
        "autoFallbackNoReasoning": cfg.auto_fallback_no_reasoning,
        "promptCaching": {
            "enabled": cfg.prompt_caching_enabled,
            "ttl": cfg.prompt_caching_ttl,
        },
        "cammut": Value::Object(cammut_obj),
        "routes": routes_json,
    });
    doc.as_object().cloned().unwrap_or_default()
}

fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), String> {
    static TMP_SEQ: AtomicU64 = AtomicU64::new(0);
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|e| format!("failed to create dir: {e}"))?;
        }
    }
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let base = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("config");
    let tmp = path.with_file_name(format!(".{base}.{}.{seq}.tmp", std::process::id()));
    fs::write(&tmp, bytes).map_err(|e| format!("failed writing temp file: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    if let Err(e) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("failed replacing file: {e}"));
    }
    Ok(())
}

pub fn save_config_update(home: &Path, base_cfg: &Config, body: &[u8]) -> Result<Config, (u16, String)> {
    if body.len() > 1_048_576 {
        return Err((413, "config update payload too large".to_string()));
    }
    let parsed: Value = serde_json::from_slice(body)
        .map_err(|_| (400, "invalid JSON payload".to_string()))?;
    let Some(obj) = parsed.as_object() else {
        return Err((400, "JSON payload must be an object".to_string()));
    };

    let cfg_path = home.join("gateway.json");
    let mut raw_map: Map<String, Value> = if cfg_path.exists() {
        let raw_text = fs::read_to_string(&cfg_path)
            .map_err(|e| (500, format!("failed reading gateway.json: {e}")))?;
        let raw_val: Value = serde_json::from_str(&raw_text).map_err(|e| {
            (
                500,
                format!("gateway.json does not parse, fix it by hand first: {e}"),
            )
        })?;
        raw_val.as_object().cloned().ok_or_else(|| {
            (
                500,
                "gateway.json root must be a JSON object".to_string(),
            )
        })?
    } else {
        default_gateway_map(base_cfg)
    };

    if let Some(val) = obj.get("defaultReasoningEffort") {
        let s = val
            .as_str()
            .ok_or_else(|| (400, "defaultReasoningEffort must be a string".to_string()))?
            .trim();
        if !valid_effort(s) {
            return Err((400, "invalid defaultReasoningEffort".to_string()));
        }
        if !s.is_empty() {
            raw_map.insert(
                "defaultReasoningEffort".to_string(),
                Value::String(s.to_string()),
            );
        }
    }

    if let Some(val) = obj.get("forceReasoningEffort") {
        let s = val
            .as_str()
            .ok_or_else(|| (400, "forceReasoningEffort must be a string".to_string()))?
            .trim();
        if !valid_effort(s) {
            return Err((400, "invalid forceReasoningEffort".to_string()));
        }
        raw_map.insert(
            "forceReasoningEffort".to_string(),
            Value::String(s.to_string()),
        );
    }

    if let Some(val) = obj.get("temperature") {
        if val.is_null() {
            raw_map.insert("temperature".to_string(), Value::Null);
        } else {
            let t = val
                .as_f64()
                .filter(|n| n.is_finite() && (0.0..=2.0).contains(n))
                .ok_or_else(|| (400, "temperature must be between 0.0 and 2.0".to_string()))?;
            raw_map.insert("temperature".to_string(), json!(t));
        }
    }

    if let Some(val) = obj.get("maxTokens") {
        if val.is_null() {
            raw_map.insert("maxTokens".to_string(), Value::Null);
        } else {
            let n = val
                .as_u64()
                .filter(|n| *n > 0 && *n <= u32::MAX as u64)
                .ok_or_else(|| (400, "maxTokens must be a positive integer".to_string()))?;
            raw_map.insert("maxTokens".to_string(), json!(n));
        }
    }

    if let Some(cammut_val) = obj.get("cammut") {
        merge_cammut_patch(&mut raw_map, cammut_val)?;
    }

    let mut key_updates: Vec<(String, String)> = Vec::new();
    if let Some(keys_val) = obj.get("keys") {
        let keys_obj = keys_val
            .as_object()
            .ok_or_else(|| (400, "keys must be an object".to_string()))?;
        let mut sorted_entries: Vec<_> = keys_obj.iter().collect();
        sorted_entries.sort_by(|a, b| a.0.cmp(b.0));
        for (k, v) in sorted_entries {
            let key_name = k.trim();
            if !valid_key_ref_name(key_name) {
                return Err((400, format!("invalid key reference name '{key_name}'")));
            }
            let secret = v
                .as_str()
                .ok_or_else(|| (400, format!("key value for '{key_name}' must be a string")))?
                .trim();
            if secret.is_empty() || secret.contains("***") {
                continue;
            }
            if secret.bytes().any(|b| b < 0x20 || b == 0x7f) {
                return Err((
                    400,
                    format!("key value for '{key_name}' contains control characters"),
                ));
            }
            key_updates.push((key_name.to_string(), secret.to_string()));
        }
    }

    if !key_updates.is_empty() {
        let cred_path = home.join(".credentials.yaml");
        let existing_creds = fs::read_to_string(&cred_path).ok();
        let patched_yaml = patch_credentials_yaml(existing_creds.as_deref(), &key_updates);
        atomic_write(&cred_path, patched_yaml.as_bytes()).map_err(|e| (500, e))?;
    }

    let serialized = serde_json::to_vec_pretty(&Value::Object(raw_map))
        .map_err(|e| (500, format!("failed encoding config: {e}")))?;
    atomic_write(&cfg_path, &serialized).map_err(|e| (500, e))?;

    let mut reloaded = crate::config::load_config(home);
    reloaded.port = base_cfg.port;
    if reloaded.routes.is_empty() && !base_cfg.routes.is_empty() {
        reloaded.routes = base_cfg.routes.clone();
    }
    Ok(reloaded)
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
        let dir = { let p = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../build/test-tmp"); let _ = std::fs::create_dir_all(&p); p }.join(format!(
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

    #[test]
    fn save_config_update_preserves_oauth_records_and_rich_gateway_fields() {
        let home = temp_home("preserve_oauth_and_cammut");
        let existing_creds = concat!(
            "version: 1\n",
            "records:\n",
            "  oauth:pi-ai:google-ai-ultra:\n",
            "    refreshToken: \"keep-ultra-refresh-token\"\n",
            "  oauth:pi-ai:meta:\n",
            "    accessToken: \"keep-muse-access-token\"\n",
            "refs:\n",
            "  OLD_KEY: \"old-secret\"\n",
        );
        fs::write(home.join(".credentials.yaml"), existing_creds).unwrap();

        let existing_gw = r#"{
  "port": 7424,
  "defaultReasoningEffort": "high",
  "forceReasoningEffort": "",
  "autoFallbackNoReasoning": true,
  "promptCaching": {
    "enabled": true,
    "ttl": "5m",
    "autoFallbackNoCache": true
  },
  "cammut": {
    "upstreams": ["https://cammut.example.org"],
    "authFile": "~/.arc/cammut-mcp.json",
    "governor": {
      "recallBudgetChars": 8000,
      "swapRate": 0.05
    }
  },
  "routes": [
    {
      "prefix": "/vertex/v1",
      "target": "",
      "auth": "vertex",
      "vertexProject": "vertex-test-project",
      "vertexLocation": "global",
      "maxConcurrent": 4
    },
    {
      "prefix": "/gc/v1",
      "target": "https://api.example.org/v1",
      "keyRef": "GC_API_KEY",
      "auth": "bearer"
    }
  ]
}"#;
        fs::write(home.join("gateway.json"), existing_gw).unwrap();

        let base_cfg = crate::config::load_config(&home);
        let patch = serde_json::to_vec(&json!({
            "defaultReasoningEffort": "xhigh",
            "keys": {
                "GC_API_KEY": "new-gc-secret-123",
                "MASKED_KEY": "***"
            },
            "cammut": {
                "upstreams": ["https://cammut.example.org", "https://peer.cammut.example/mcp"],
                "auth": {
                    "https://peer.cammut.example/mcp": "PEER_CAMMUT_KEY"
                }
            }
        }))
        .unwrap();

        let updated = save_config_update(&home, &base_cfg, &patch).expect("save_config_update");
        assert_eq!(updated.default_reasoning_effort, "xhigh");

        // 1. .credentials.yaml MUST retain version: 1 and records: OAuth grants untouched
        let saved_creds = fs::read_to_string(home.join(".credentials.yaml")).unwrap();
        assert!(saved_creds.contains("version: 1"), "lost version: 1 in .credentials.yaml");
        assert!(
            saved_creds.contains("oauth:pi-ai:google-ai-ultra:")
                && saved_creds.contains("keep-ultra-refresh-token"),
            "lost Ultra OAuth grant in records:"
        );
        assert!(
            saved_creds.contains("oauth:pi-ai:meta:")
                && saved_creds.contains("keep-muse-access-token"),
            "lost Muse OAuth grant in records:"
        );
        assert_eq!(
            crate::config::resolve_key(&home, "OLD_KEY").as_deref(),
            Some("old-secret")
        );
        assert_eq!(
            crate::config::resolve_key(&home, "GC_API_KEY").as_deref(),
            Some("new-gc-secret-123")
        );
        assert_eq!(crate::config::resolve_key(&home, "MASKED_KEY"), None);

        // 2. gateway.json MUST retain cammut.authFile, cammut.governor, promptCaching.autoFallbackNoCache, and Vertex route fields
        let saved_gw_raw = fs::read_to_string(home.join("gateway.json")).unwrap();
        let saved_gw: Value = serde_json::from_str(&saved_gw_raw).unwrap();
        assert_eq!(saved_gw["cammut"]["authFile"], "~/.arc/cammut-mcp.json");
        assert_eq!(saved_gw["cammut"]["governor"]["recallBudgetChars"], 8000);
        assert_eq!(saved_gw["promptCaching"]["autoFallbackNoCache"], true);
        assert_eq!(saved_gw["routes"][0]["vertexProject"], "vertex-test-project");
        assert_eq!(saved_gw["routes"][0]["maxConcurrent"], 4);
        assert_eq!(
            saved_gw["cammut"]["upstreams"],
            json!(["https://cammut.example.org", "https://peer.cammut.example/mcp"])
        );
        assert_eq!(
            saved_gw["cammut"]["auth"]["https://peer.cammut.example/mcp"],
            "PEER_CAMMUT_KEY"
        );

        // 3. config_json MUST emit cammut summary for Settings -> Memory & Settings -> Connections
        let refs = sorted_key_refs(&updated);
        let summary = config_json(&updated, &refs, &home);
        assert_eq!(
            summary["cammut"]["upstreams"],
            json!(["https://cammut.example.org", "https://peer.cammut.example/mcp"])
        );
        assert_eq!(summary["cammut"]["authFile"], true);
        assert_eq!(
            summary["cammut"]["auth"]["https://peer.cammut.example/mcp"],
            "PEER_CAMMUT_KEY"
        );
        assert_eq!(
            summary["cammut"]["keyPresent"]["https://peer.cammut.example/mcp"],
            false
        );

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn save_config_update_handles_inline_refs_before_records_and_enforces_cammut_security_rules() {
        let home = temp_home("inline_refs_and_cammut_rules");
        let existing_creds = concat!(
            "version: 1\n",
            "refs: {}\n",
            "records:\n",
            "  oauth:pi-ai:meta:\n",
            "    accessToken: \"muse-token-999\"\n",
        );
        fs::write(home.join(".credentials.yaml"), existing_creds).unwrap();
        fs::write(
            home.join("gateway.json"),
            r#"{"port":7424,"cammut":{"upstreams":["http://127.0.0.1:7421"],"authFile":"~/.arc/cammut.json"}}"#,
        )
        .unwrap();

        let base_cfg = crate::config::load_config(&home);

        // 1. Keyed remote plain-HTTP Cammut server MUST be rejected (400)
        let bad_http_key = serde_json::to_vec(&json!({
            "cammut": {
                "upstreams": ["http://remote.cammut.example/mcp"],
                "auth": { "http://remote.cammut.example/mcp": "REMOTE_KEY" }
            }
        }))
        .unwrap();
        let err = save_config_update(&home, &base_cfg, &bad_http_key).unwrap_err();
        assert_eq!(err.0, 400);
        assert!(err.1.contains("must use https"));

        // 2. Adding a new remote server without explicit auth map entry isolates it with "" so owner authFile never leaks
        let isolate_patch = serde_json::to_vec(&json!({
            "keys": { "PEER_KEY": "peer-val-777" },
            "cammut": {
                "upstreams": ["http://127.0.0.1:7421", "https://new-peer.cammut.example"]
            }
        }))
        .unwrap();
        let updated = save_config_update(&home, &base_cfg, &isolate_patch).unwrap();
        assert_eq!(
            crate::config::cammut_auth_for(&updated, &home, "https://new-peer.cammut.example"),
            (None, true),
            "newly added server must be isolated with own=true empty auth"
        );
        assert_eq!(
            crate::config::resolve_key(&home, "PEER_KEY").as_deref(),
            Some("peer-val-777")
        );
        let saved_creds = fs::read_to_string(home.join(".credentials.yaml")).unwrap();
        assert!(saved_creds.contains("\nrecords:\n  oauth:pi-ai:meta:\n    accessToken: \"muse-token-999\"\n"));

        // 3. Broken gateway.json on disk must refuse overwrite instead of clobbering routes
        fs::write(home.join("gateway.json"), "{broken json").unwrap();
        let broken_err = save_config_update(&home, &base_cfg, b"{}").unwrap_err();
        assert_eq!(broken_err.0, 500);
        assert_eq!(fs::read_to_string(home.join("gateway.json")).unwrap(), "{broken json");

        let _ = fs::remove_dir_all(&home);
    }
}
