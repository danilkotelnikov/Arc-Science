use serde_json::Value;
use std::collections::{BTreeMap, HashMap};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};

pub const DEFAULT_PORT: u16 = 7424;

#[derive(Debug, Clone, PartialEq)]
pub struct Route {
    pub prefix: String,
    pub target: String,
    pub key_ref: String,
    pub auth: String,
    pub anthropic: bool,
    pub normalize_models: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Config {
    pub port: u16,
    pub routes: Vec<Route>,
    pub default_reasoning_effort: String,
    pub force_reasoning_effort: String,
    pub temperature: Option<f64>,
    pub max_tokens: Option<u64>,
    pub prompt_caching_enabled: bool,
    pub prompt_caching_ttl: String,
    pub auto_fallback_no_reasoning: bool,
    pub cammut_upstreams: Vec<String>,
    pub cammut_auth_file: String,
    pub cammut_auth: BTreeMap<String, String>,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            port: DEFAULT_PORT,
            routes: Vec::new(),
            default_reasoning_effort: "high".to_string(),
            force_reasoning_effort: String::new(),
            temperature: None,
            max_tokens: None,
            prompt_caching_enabled: true,
            prompt_caching_ttl: String::new(),
            auto_fallback_no_reasoning: true,
            cammut_upstreams: vec!["http://127.0.0.1:7421".to_string()],
            cammut_auth_file: String::new(),
            cammut_auth: BTreeMap::new(),
        }
    }
}

pub fn home() -> Result<PathBuf, String> {
    if let Ok(arc_home) = env::var("ARC_HOME") {
        let trimmed = arc_home.trim();
        if !trimmed.is_empty() {
            return Ok(PathBuf::from(trimmed));
        }
    }
    #[cfg(windows)]
    let base = env::var("USERPROFILE").ok();
    #[cfg(not(windows))]
    let base = env::var("HOME").ok();
    base.filter(|s| !s.trim().is_empty())
        .map(|s| PathBuf::from(s.trim()).join(".arc"))
        .ok_or_else(|| "cannot resolve home directory; set ARC_HOME or HOME/USERPROFILE".to_string())
}

pub fn load_config(home: &Path) -> Config {
    let env_port = env::var("ARC_GATEWAY_PORT").ok();
    load_config_with_env_port(home, env_port.as_deref())
}

pub fn load_config_with_env_port(home: &Path, env_port: Option<&str>) -> Config {
    let mut cfg = Config::default();
    let cfg_path = home.join("gateway.json");

    if let Ok(raw) = fs::read_to_string(&cfg_path) {
        if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(&raw) {
            if let Some(p) = map.get("port").and_then(|v| v.as_u64()) {
                if p > 0 && p <= u16::MAX as u64 {
                    cfg.port = p as u16;
                } else {
                    cfg.port = DEFAULT_PORT;
                }
            }

            if let Some(v) = map
                .get("defaultReasoningEffort")
                .or_else(|| map.get("default_reasoning_effort"))
                .and_then(|v| v.as_str())
            {
                cfg.default_reasoning_effort = v.to_string();
            }
            if let Some(v) = map
                .get("forceReasoningEffort")
                .or_else(|| map.get("force_reasoning_effort"))
                .and_then(|v| v.as_str())
            {
                cfg.force_reasoning_effort = v.to_string();
            }
            if let Some(v) = map
                .get("temperature")
                .and_then(|v| v.as_f64())
                .filter(|t| t.is_finite() && (0.0..=2.0).contains(t))
            {
                cfg.temperature = Some(v);
            }
            if let Some(v) = map
                .get("maxTokens")
                .or_else(|| map.get("max_tokens"))
                .and_then(|v| v.as_u64())
                .filter(|n| *n > 0 && *n <= u32::MAX as u64)
            {
                cfg.max_tokens = Some(v);
            }
            if let Some(v) = map
                .get("autoFallbackNoReasoning")
                .or_else(|| map.get("auto_fallback_no_reasoning"))
                .and_then(|v| v.as_bool())
            {
                cfg.auto_fallback_no_reasoning = v;
            }

            if let Some(pc) = map
                .get("promptCaching")
                .or_else(|| map.get("prompt_caching"))
                .and_then(|v| v.as_object())
            {
                if let Some(enabled) = pc.get("enabled").and_then(|v| v.as_bool()) {
                    cfg.prompt_caching_enabled = enabled;
                }
                if let Some(ttl) = pc
                    .get("ttl")
                    .and_then(|v| v.as_str())
                    .filter(|ttl| matches!(*ttl, "" | "5m" | "1h"))
                {
                    cfg.prompt_caching_ttl = ttl.to_string();
                }
            }

            if let Some(cammut) = map.get("cammut").and_then(|v| v.as_object()) {
                if let Some(arr) = cammut.get("upstreams").and_then(|v| v.as_array()) {
                    let upstreams: Vec<String> = arr
                        .iter()
                        .filter_map(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .filter(|s| crate::cammut::parse_http_target(s).is_ok())
                        .map(str::to_string)
                        .collect();
                    if !upstreams.is_empty() {
                        cfg.cammut_upstreams = upstreams;
                    }
                }
                if let Some(af) = cammut
                    .get("authFile")
                    .or_else(|| cammut.get("auth_file"))
                    .and_then(|v| v.as_str())
                {
                    let trimmed = af.trim();
                    if !trimmed.is_empty() && !has_control(trimmed) {
                        cfg.cammut_auth_file = trimmed.to_string();
                    }
                }
                if let Some(auth_obj) = cammut.get("auth").and_then(|v| v.as_object()) {
                    for (k, v) in auth_obj {
                        let Some(val_str) = v.as_str() else {
                            continue;
                        };
                        let key_clean = known_addr(k);
                        let val_clean = val_str.trim();
                        if !key_clean.is_empty() && !has_control(&key_clean) && !has_control(val_clean) {
                            cfg.cammut_auth.insert(key_clean, val_clean.to_string());
                        }
                    }
                }
            }

            if let Some(routes_arr) = map.get("routes").and_then(|v| v.as_array()) {
                for item in routes_arr {
                    let Some(obj) = item.as_object() else {
                        continue;
                    };
                    let prefix_raw = obj
                        .get("prefix")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim();
                    let prefix = if prefix_raw == "/" {
                        "/".to_string()
                    } else {
                        prefix_raw.trim_end_matches('/').to_string()
                    };
                    let target = obj
                        .get("target")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    if prefix.is_empty()
                        || !prefix.starts_with('/')
                        || target.is_empty()
                        || !(target.starts_with("http://") || target.starts_with("https://"))
                        || target
                            .bytes()
                            .any(|b| b <= 0x20 || b == 0x7f)
                    {
                        continue;
                    }

                    let key_ref = obj
                        .get("keyRef")
                        .or_else(|| obj.get("key_ref"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim()
                        .to_string();

                    let auth_raw = obj
                        .get("auth")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim()
                        .to_ascii_lowercase();
                    let auth = match auth_raw.as_str() {
                        "" | "bearer" => "bearer".to_string(),
                        "x-api-key" => "x-api-key".to_string(),
                        "vertex" => "vertex".to_string(),
                        "none" => "none".to_string(),
                        _ => continue,
                    };

                    let anthropic = obj
                        .get("anthropic")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false);

                    let normalize_models = obj
                        .get("normalizeModels")
                        .or_else(|| obj.get("normalize_models"))
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false);

                    cfg.routes.push(Route {
                        prefix,
                        target,
                        key_ref,
                        auth,
                        anthropic,
                        normalize_models,
                    });
                }
            }
        }
    }

    if cfg.port == 0 {
        cfg.port = DEFAULT_PORT;
    }

    if let Some(port_str) = env_port {
        if let Ok(parsed) = port_str.trim().parse::<u16>() {
            if parsed > 0 {
                cfg.port = parsed;
            }
        }
    }

    cfg
}

fn has_control(value: &str) -> bool {
    value.bytes().any(|b| b < 0x20 || b == 0x7f)
}

fn strip_yaml_comment(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut quote: Option<char> = None;
    let mut escaped = false;
    for ch in raw.chars() {
        if escaped {
            out.push(ch);
            escaped = false;
            continue;
        }
        if quote == Some('"') && ch == '\\' {
            out.push(ch);
            escaped = true;
            continue;
        }
        if let Some(q) = quote {
            if ch == q {
                quote = None;
            }
            out.push(ch);
            continue;
        }
        if ch == '"' || ch == '\'' {
            quote = Some(ch);
            out.push(ch);
            continue;
        }
        if ch == '#' {
            break;
        }
        out.push(ch);
    }
    out
}

fn parse_hex_u32(slice: &str) -> Option<u32> {
    if slice.is_empty() || !slice.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    u32::from_str_radix(slice, 16).ok()
}

pub fn unquote_scalar(raw: &str) -> String {
    let s = raw.trim();
    if s.len() >= 2 {
        if s.starts_with('"') && s.ends_with('"') {
            let inner = &s[1..s.len() - 1];
            let bytes = inner.as_bytes();
            let mut out = String::with_capacity(inner.len());
            let mut i = 0usize;
            while i < bytes.len() {
                if bytes[i] == b'\\' && i + 1 < bytes.len() {
                    match bytes[i + 1] {
                        b'"' => {
                            out.push('"');
                            i += 2;
                        }
                        b'\\' => {
                            out.push('\\');
                            i += 2;
                        }
                        b'/' => {
                            out.push('/');
                            i += 2;
                        }
                        b'b' => {
                            out.push('\u{0008}');
                            i += 2;
                        }
                        b'f' => {
                            out.push('\u{000C}');
                            i += 2;
                        }
                        b'n' => {
                            out.push('\n');
                            i += 2;
                        }
                        b'r' => {
                            out.push('\r');
                            i += 2;
                        }
                        b't' => {
                            out.push('\t');
                            i += 2;
                        }
                        b'u' if i + 6 <= bytes.len() => {
                            if let Some(u1) = std::str::from_utf8(&bytes[i + 2..i + 6])
                                .ok()
                                .and_then(parse_hex_u32)
                            {
                                if (0xD800..=0xDBFF).contains(&u1)
                                    && i + 12 <= bytes.len()
                                    && bytes[i + 6] == b'\\'
                                    && bytes[i + 7] == b'u'
                                {
                                    if let Some(u2) = std::str::from_utf8(&bytes[i + 8..i + 12])
                                        .ok()
                                        .and_then(parse_hex_u32)
                                    {
                                        if (0xDC00..=0xDFFF).contains(&u2) {
                                            let cp = 0x1_0000 + (((u1 - 0xD800) << 10) | (u2 - 0xDC00));
                                            out.push(char::from_u32(cp).unwrap_or(char::REPLACEMENT_CHARACTER));
                                            i += 12;
                                            continue;
                                        }
                                    }
                                }
                                out.push(char::from_u32(u1).unwrap_or(char::REPLACEMENT_CHARACTER));
                                i += 6;
                            } else {
                                out.push('u');
                                i += 2;
                            }
                        }
                        b'U' if i + 10 <= bytes.len() => {
                            if let Some(cp) = std::str::from_utf8(&bytes[i + 2..i + 10])
                                .ok()
                                .and_then(parse_hex_u32)
                            {
                                out.push(char::from_u32(cp).unwrap_or(char::REPLACEMENT_CHARACTER));
                                i += 10;
                            } else {
                                out.push('U');
                                i += 2;
                            }
                        }
                        _ => {
                            if let Some(ch) = inner[i + 1..].chars().next() {
                                out.push(ch);
                                i += 1 + ch.len_utf8();
                            } else {
                                i += 1;
                            }
                        }
                    }
                } else if let Some(ch) = inner[i..].chars().next() {
                    out.push(ch);
                    i += ch.len_utf8();
                } else {
                    break;
                }
            }
            return out;
        }
        if s.starts_with('\'') && s.ends_with('\'') {
            return s[1..s.len() - 1].to_string();
        }
    }
    s.to_string()
}

pub fn load_credentials(home: &Path) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let cred_path = home.join(".credentials.yaml");
    let Ok(content) = fs::read_to_string(&cred_path) else {
        return map;
    };

    let mut in_refs = false;
    let mut refs_indent: Option<usize> = None;
    for raw_line in content.lines() {
        let line = raw_line.trim_end_matches('\r');
        let trimmed_start = line.trim_start_matches([' ', '\t']);
        if trimmed_start.is_empty() || trimmed_start.starts_with('#') {
            continue;
        }
        let indent = line.len() - trimmed_start.len();
        let no_comment = strip_yaml_comment(trimmed_start);
        let cleaned = no_comment.trim();
        if cleaned.is_empty() {
            continue;
        }
        if indent == 0 {
            let key = cleaned.trim_end_matches(':').trim();
            in_refs = key == "refs";
            refs_indent = None;
            continue;
        }
        if !in_refs {
            continue;
        }
        let allowed_indent = *refs_indent.get_or_insert(indent);
        if indent != allowed_indent {
            continue;
        }
        if let Some((k, v)) = cleaned.split_once(':') {
            let key = k.trim().trim_matches('"').trim_matches('\'').trim();
            if key.is_empty() || has_control(key) {
                continue;
            }
            let val = unquote_scalar(v);
            if has_control(&val) {
                continue;
            }
            map.insert(key.to_string(), val);
        }
    }

    map
}

pub fn resolve_key(home: &Path, key_ref: &str) -> Option<String> {
    let trimmed_ref = key_ref.trim();
    if trimmed_ref.is_empty() || has_control(trimmed_ref) {
        return None;
    }
    let creds = load_credentials(home);
    creds
        .get(trimmed_ref)
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty() && !has_control(v))
}

pub fn find_route<'a>(cfg: &'a Config, path: &'a str) -> Option<(&'a Route, &'a str)> {
    let path_only = path.split('?').next().unwrap_or(path);
    if path_only.is_empty()
        || !path_only.starts_with('/')
        || path_only.contains('\\')
        || has_control(path_only)
        || path_only.contains("//")
    {
        return None;
    }
    let lower = path_only.to_ascii_lowercase();
    if lower.contains("%2e") || lower.contains("%2f") || lower.contains("%5c") {
        return None;
    }
    if path_only.split('/').any(|segment| segment == ".." || segment == ".") {
        return None;
    }

    let mut best: Option<(&'a Route, &'a str, usize)> = None;

    for route in &cfg.routes {
        let prefix = route.prefix.trim_end_matches('/');
        if route.prefix == "/" {
            let score = 0usize;
            if best.map_or(true, |(_, _, b_score)| score > b_score) {
                best = Some((route, path_only, score));
            }
            continue;
        }
        if prefix.is_empty() {
            continue;
        }

        if path_only == prefix {
            let score = prefix.len();
            if best.map_or(true, |(_, _, b_score)| score > b_score) {
                best = Some((route, "", score));
            }
        } else if let Some(rest) = path_only.strip_prefix(prefix) {
            if rest.starts_with('/') && !rest.starts_with("//") {
                let score = prefix.len();
                if best.map_or(true, |(_, _, b_score)| score > b_score) {
                    best = Some((route, rest, score));
                }
            }
        }
    }

    best.map(|(route, remainder, _)| (route, remainder))
}

pub fn auth_header(route: &Route, key: Option<&str>) -> Option<(String, String)> {
    let k = key?.trim();
    if k.is_empty() || has_control(k) {
        return None;
    }
    let auth = route.auth.trim().to_ascii_lowercase();
    match auth.as_str() {
        "x-api-key" => Some(("x-api-key".to_string(), k.to_string())),
        "vertex" => Some(("x-goog-api-key".to_string(), k.to_string())),
        "none" => None,
        "bearer" | "" => Some(("authorization".to_string(), format!("Bearer {}", k))),
        _ => None,
    }
}

/// Returns an upstream address stripped of any embedded `user:password@`, `?query`, or `#fragment`.
/// Preserves `@` when it appears in the URL path of an already valid target (e.g. `https://host/@team/mcp`).
pub fn plain_addr(raw: &str) -> String {
    let trimmed = raw.trim();
    if crate::cammut::parse_http_target(trimmed).is_ok() {
        return trimmed.trim_end_matches('/').to_string();
    }
    let mut s = match trimmed.find(['?', '#']) {
        Some(idx) => &trimmed[..idx],
        None => trimmed,
    }
    .to_string();
    if let Some(scheme_idx) = s.find("://") {
        let rest = &s[scheme_idx + 3..];
        if let Some(at_idx) = rest.rfind('@') {
            let rebuilt = format!("{}{}", &s[..scheme_idx + 3], &rest[at_idx + 1..]);
            s = rebuilt;
        }
    }
    s.trim_end_matches('/').to_string()
}

/// Validates and normalizes a Cammut upstream address (`http://` or `https://`, lowercase scheme/host,
/// zero userinfo/query/fragment, no trailing slash).
pub fn norm_upstream(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("a Cammut address must be http or https with a host".to_string());
    }
    let Some(scheme_idx) = trimmed.find("://") else {
        return Err(format!(
            "a Cammut address must be http or https with a host: \"{}\"",
            plain_addr(raw)
        ));
    };
    let scheme_lower = trimmed[..scheme_idx].to_ascii_lowercase();
    if scheme_lower != "http" && scheme_lower != "https" {
        return Err(format!(
            "a Cammut address must be http or https with a host: \"{}\"",
            plain_addr(raw)
        ));
    }
    let after_scheme = &trimmed[scheme_idx + 3..];
    if after_scheme.contains('?') || after_scheme.contains('#') {
        return Err(format!(
            "a Cammut address holds no user name, password, query or fragment: \"{}\"",
            plain_addr(raw)
        ));
    }
    let (authority, base_path) = match after_scheme.find('/') {
        Some(idx) => (&after_scheme[..idx], &after_scheme[idx..]),
        None => (after_scheme, ""),
    };
    if authority.is_empty() || authority.contains('@') {
        return Err(format!(
            "a Cammut address holds no user name, password, query or fragment: \"{}\"",
            plain_addr(raw)
        ));
    }
    let candidate = format!(
        "{}://{}{}",
        scheme_lower,
        authority.to_ascii_lowercase(),
        base_path
    )
    .trim_end_matches('/')
    .to_string();
    crate::cammut::parse_http_target(&candidate).map_err(|_| {
        format!(
            "a Cammut address must be http or https with a host: \"{}\"",
            plain_addr(raw)
        )
    })?;
    Ok(candidate)
}

pub fn known_addr(raw: &str) -> String {
    norm_upstream(&plain_addr(raw)).unwrap_or_else(|_| raw.trim().trim_end_matches('/').to_string())
}

pub fn cammut_ref(cfg: &Config, base: &str) -> Option<String> {
    let trimmed = base.trim().trim_end_matches('/');
    if let Some(r) = cfg.cammut_auth.get(trimmed) {
        return Some(r.clone());
    }
    let want = known_addr(base);
    for (k, r) in &cfg.cammut_auth {
        if known_addr(k) == want {
            return Some(r.clone());
        }
    }
    None
}

fn expand_tilde_path(raw: &str) -> PathBuf {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix("~/").or_else(|| trimmed.strip_prefix("~\\")) {
        #[cfg(windows)]
        let base = env::var("USERPROFILE").or_else(|_| env::var("HOME")).ok();
        #[cfg(not(windows))]
        let base = env::var("HOME").ok();
        if let Some(b) = base.filter(|s| !s.trim().is_empty()) {
            return PathBuf::from(b.trim()).join(rest);
        }
    } else if trimmed == "~" {
        #[cfg(windows)]
        let base = env::var("USERPROFILE").or_else(|_| env::var("HOME")).ok();
        #[cfg(not(windows))]
        let base = env::var("HOME").ok();
        if let Some(b) = base.filter(|s| !s.trim().is_empty()) {
            return PathBuf::from(b.trim());
        }
    }
    PathBuf::from(trimmed)
}

pub fn load_cammut_auth_file(cfg: &Config, home: &Path) -> Option<String> {
    if cfg.cammut_auth_file.trim().is_empty() {
        return None;
    }
    let expanded = expand_tilde_path(&cfg.cammut_auth_file);
    let path = if expanded.is_absolute() {
        expanded
    } else {
        home.join(expanded)
    };
    let raw = fs::read_to_string(path).ok()?;
    let doc: Value = serde_json::from_str(&raw).ok()?;
    let auth = doc
        .get("mcpServers")?
        .get("cammut")?
        .get("headers")?
        .get("Authorization")?
        .as_str()?
        .trim();
    if auth.is_empty() || has_control(auth) {
        None
    } else {
        Some(auth.to_string())
    }
}

/// Picks the `Authorization` header for a Cammut upstream:
/// - `(Some("Bearer <secret>"), true)` when mapped in `cammut.auth` to a present `.credentials.yaml` key.
/// - `(None, true)` when mapped in `cammut.auth` to `""` (or a missing key), meaning strip client `Authorization` and never leak `authFile`.
/// - `(load_cammut_auth_file(cfg, home), false)` when unmapped (owner default/configured upstream).
pub fn cammut_auth_for(cfg: &Config, home: &Path, base: &str) -> (Option<String>, bool) {
    if let Some(key_ref) = cammut_ref(cfg, base) {
        if key_ref.is_empty() {
            return (None, true);
        }
        if let Some(secret) = resolve_key(home, &key_ref) {
            return (Some(format!("Bearer {secret}")), true);
        }
        return (None, true);
    }
    (load_cammut_auth_file(cfg, home), false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(name: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = { let p = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../build/test-tmp"); let _ = std::fs::create_dir_all(&p); p }.join(format!("arc_gw_test_{}_{}_{}", name, std::process::id(), nanos));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn test_defaults_and_missing_file() {
        let dir = temp_dir("defaults");
        let cfg = load_config_with_env_port(&dir, None);
        assert_eq!(cfg.port, 7424);
        assert!(cfg.routes.is_empty());
        assert_eq!(cfg.default_reasoning_effort, "high");
        assert_eq!(cfg.force_reasoning_effort, "");
        assert_eq!(cfg.temperature, None);
        assert_eq!(cfg.max_tokens, None);
        assert!(cfg.prompt_caching_enabled);
        assert_eq!(cfg.prompt_caching_ttl, "");
        assert!(cfg.auto_fallback_no_reasoning);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_parse_routes_port_ttl_and_env_override() {
        let dir = temp_dir("parse");
        let json = r#"{
            "port": 8080,
            "defaultReasoningEffort": "medium",
            "forceReasoningEffort": "low",
            "temperature": 0.7,
            "maxTokens": 4096,
            "autoFallbackNoReasoning": false,
            "promptCaching": {
                "enabled": true,
                "ttl": "1h"
            },
            "routes": [
                {
                    "prefix": "/v1",
                    "target": "http://127.0.0.1:9000",
                    "keyRef": "OPENAI_KEY",
                    "auth": "bearer",
                    "anthropic": false,
                    "normalizeModels": true
                },
                {
                    "prefix": "",
                    "target": "http://127.0.0.1:9001"
                }
            ]
        }"#;
        fs::write(dir.join("gateway.json"), json).unwrap();

        let cfg = load_config_with_env_port(&dir, None);
        assert_eq!(cfg.port, 8080);
        assert_eq!(cfg.prompt_caching_ttl, "1h");
        assert_eq!(cfg.default_reasoning_effort, "medium");
        assert_eq!(cfg.force_reasoning_effort, "low");
        assert_eq!(cfg.temperature, Some(0.7));
        assert_eq!(cfg.max_tokens, Some(4096));
        assert!(!cfg.auto_fallback_no_reasoning);
        assert_eq!(cfg.routes.len(), 1);
        assert_eq!(cfg.routes[0].prefix, "/v1");
        assert_eq!(cfg.routes[0].key_ref, "OPENAI_KEY");
        assert!(cfg.routes[0].normalize_models);

        let overridden = load_config_with_env_port(&dir, Some("9444"));
        assert_eq!(overridden.port, 9444);

        let invalid_env = load_config_with_env_port(&dir, Some("0"));
        assert_eq!(invalid_env.port, 8080);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_longest_prefix_matching() {
        let cfg = Config {
            routes: vec![
                Route {
                    prefix: "/api".to_string(),
                    target: "http://127.0.0.1:1".to_string(),
                    key_ref: String::new(),
                    auth: "bearer".to_string(),
                    anthropic: false,
                    normalize_models: false,
                },
                Route {
                    prefix: "/api/v1/anthropic".to_string(),
                    target: "http://127.0.0.1:2".to_string(),
                    key_ref: String::new(),
                    auth: "x-api-key".to_string(),
                    anthropic: true,
                    normalize_models: false,
                },
                Route {
                    prefix: "/api/v1".to_string(),
                    target: "http://127.0.0.1:3".to_string(),
                    key_ref: String::new(),
                    auth: "bearer".to_string(),
                    anthropic: false,
                    normalize_models: false,
                },
            ],
            ..Config::default()
        };

        let (r1, rem1) = find_route(&cfg, "/api/v1/anthropic/v1/messages").unwrap();
        assert_eq!(r1.target, "http://127.0.0.1:2");
        assert_eq!(rem1, "/v1/messages");

        let (r2, rem2) = find_route(&cfg, "/api/v1").unwrap();
        assert_eq!(r2.target, "http://127.0.0.1:3");
        assert_eq!(rem2, "");

        assert!(find_route(&cfg, "/api/v10").is_some());
        assert_eq!(find_route(&cfg, "/api/v10").unwrap().0.target, "http://127.0.0.1:1");
        assert!(find_route(&cfg, "/other").is_none());
    }

    #[test]
    fn test_credentials_parsing_and_resolve_key() {
        let dir = temp_dir("creds");
        let yaml = r#"
# top comment
other_section:
  IGNORED: "nope"

refs:
  # comment inside refs
  DOUBLE_KEY: "secret-double"
  SINGLE_KEY: 'secret-single'
  PLAIN_KEY: secret-plain
"#;
        fs::write(dir.join(".credentials.yaml"), yaml).unwrap();

        let map = load_credentials(&dir);
        assert_eq!(map.get("DOUBLE_KEY").map(String::as_str), Some("secret-double"));
        assert_eq!(map.get("SINGLE_KEY").map(String::as_str), Some("secret-single"));
        assert_eq!(map.get("PLAIN_KEY").map(String::as_str), Some("secret-plain"));
        assert!(!map.contains_key("IGNORED"));

        assert_eq!(resolve_key(&dir, "DOUBLE_KEY").as_deref(), Some("secret-double"));
        assert_eq!(resolve_key(&dir, "MISSING_KEY"), None);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_auth_header_modes() {
        let mut route = Route {
            prefix: "/test".to_string(),
            target: "http://127.0.0.1:8000".to_string(),
            key_ref: "K".to_string(),
            auth: "bearer".to_string(),
            anthropic: false,
            normalize_models: false,
        };

        assert_eq!(
            auth_header(&route, Some("tok123")),
            Some(("authorization".to_string(), "Bearer tok123".to_string()))
        );
        assert_eq!(auth_header(&route, Some("")), None);
        assert_eq!(auth_header(&route, None), None);

        route.auth = "x-api-key".to_string();
        assert_eq!(
            auth_header(&route, Some("ant123")),
            Some(("x-api-key".to_string(), "ant123".to_string()))
        );

        route.auth = "vertex".to_string();
        assert_eq!(
            auth_header(&route, Some("goog123")),
            Some(("x-goog-api-key".to_string(), "goog123".to_string()))
        );

        route.auth = "none".to_string();
        assert_eq!(auth_header(&route, Some("tok123")), None);
    }

    #[test]
    fn test_unquote_scalar_handles_astral_utf16_surrogate_pairs_and_lone_surrogates() {
        assert_eq!(
            unquote_scalar("\"key-\\uD83D\\uDD11-dna-\\uD83E\\uDDEC\""),
            "key-🔑-dna-🧬"
        );
        assert_eq!(
            unquote_scalar("\"lone-\\uD800-tail\""),
            "lone-\u{FFFD}-tail"
        );
        assert_eq!(unquote_scalar("\"yaml8-\\U0001F9EC\""), "yaml8-🧬");
    }
}
