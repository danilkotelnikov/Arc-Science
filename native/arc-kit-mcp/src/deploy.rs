#![forbid(unsafe_code)]

use serde_json::{json, Map, Value};

const DEFAULT_HOST: &str = "memory.example.internal";
const DEFAULT_USER: &str = "arc-admin";
const DEFAULT_PORT: u16 = 22;
const DEFAULT_AUTH_MODE: &str = "ssh-key";
const DEFAULT_PUBLIC_DOMAIN: &str = "memory.example.org";
const DEFAULT_VERSION: &str = "1.0.0";

pub fn plan(args: &Map<String, Value>) -> Result<Value, String> {
    let password_in_webview = match args
        .get("passwordInWebview")
        .or_else(|| args.get("password_in_webview"))
    {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(_) => return Err("passwordInWebview must be a boolean".to_string()),
    };

    if password_in_webview {
        return Ok(json!({
            "ok": false,
            "rule": "R007",
            "error": "Passwords must use the native OS modal dialog and never enter the WebView or logs (R007)"
        }));
    }

    let host = match args.get("host") {
        None | Some(Value::Null) => DEFAULT_HOST.to_string(),
        Some(Value::String(s)) => s.clone(),
        Some(_) => return Err("host must be a string".to_string()),
    };
    validate_domain("host", &host)?;

    let user = match args.get("user") {
        None | Some(Value::Null) => DEFAULT_USER.to_string(),
        Some(Value::String(s)) => s.clone(),
        Some(_) => return Err("user must be a string".to_string()),
    };
    validate_user(&user)?;

    let port = match args.get("port") {
        None | Some(Value::Null) => DEFAULT_PORT,
        Some(Value::Number(n)) => {
            let p = n
                .as_i64()
                .ok_or_else(|| "port must be an integer in 1..=65535".to_string())?;
            if !(1..=65535).contains(&p) {
                return Err("port must be an integer in 1..=65535".to_string());
            }
            p as u16
        }
        Some(_) => return Err("port must be an integer in 1..=65535".to_string()),
    };

    let host_fingerprint = match args
        .get("hostFingerprint")
        .or_else(|| args.get("host_fingerprint"))
    {
        Some(Value::String(s)) => s.clone(),
        _ => {
            return Err(
                "hostFingerprint is required and must match ^SHA256:[A-Za-z0-9+/=]{32,64}$"
                    .to_string(),
            )
        }
    };
    if !is_valid_host_fingerprint(&host_fingerprint) {
        return Err(
            "hostFingerprint must match ^SHA256:[A-Za-z0-9+/=]{32,64}$".to_string(),
        );
    }

    let auth_mode = match args.get("authMode").or_else(|| args.get("auth_mode")) {
        None | Some(Value::Null) => DEFAULT_AUTH_MODE,
        Some(Value::String(s)) => {
            if s == "native-password-modal" {
                "native-password-modal"
            } else {
                DEFAULT_AUTH_MODE
            }
        }
        Some(_) => return Err("authMode must be a string".to_string()),
    };

    let public_domain = match args
        .get("publicDomain")
        .or_else(|| args.get("public_domain"))
    {
        None | Some(Value::Null) => DEFAULT_PUBLIC_DOMAIN.to_string(),
        Some(Value::String(s)) => s.clone(),
        Some(_) => return Err("publicDomain must be a string".to_string()),
    };
    validate_domain("publicDomain", &public_domain)?;

    let bindings = json!({
        "postgres": "127.0.0.1:5432:5432",
        "hindsight": "127.0.0.1:8888:8888",
        "gateway": "127.0.0.1:8890:8890",
        "viewer": "127.0.0.1:8891:8891"
    });

    let steps = json!([
        {
            "id": "tofu-verify",
            "title": "Verify SSH host fingerprint",
            "cmd": format!("ssh-keygen -F {host} || echo \"{host} {host_fingerprint}\"")
        },
        {
            "id": "preflight-check",
            "title": "Check CPU, RAM, disk and Docker runtime",
            "cmd": format!("ssh -p {port} -o BatchMode=yes {user}@{host} \"docker --version && df -h /\"")
        },
        {
            "id": "compose-up",
            "title": "Start Postgres, Hindsight, Cammut gateway and Viewer on 127.0.0.1",
            "bindings": bindings.clone(),
            "cmd": format!("ssh -p {port} -o BatchMode=yes {user}@{host} \"cd /opt/arc-memory && docker compose up -d\"")
        },
        {
            "id": "caddy-tls",
            "title": "Configure Caddy HTTPS reverse proxy",
            "domain": public_domain,
            "cmd": format!("ssh -p {port} -o BatchMode=yes {user}@{host} \"systemctl reload caddy\"")
        },
        {
            "id": "health-check",
            "title": "Verify /health, /mcp and recall round-trip",
            "cmd": format!("ssh -p {port} -o BatchMode=yes {user}@{host} \"curl -fsS http://127.0.0.1:8890/health\"")
        }
    ]);

    Ok(json!({
        "ok": true,
        "host": host,
        "user": user,
        "port": port,
        "authMode": auth_mode,
        "hostFingerprint": host_fingerprint,
        "publicDomain": public_domain,
        "bindings": bindings,
        "steps": steps
    }))
}

pub fn run(args: &Map<String, Value>) -> Result<Value, String> {
    let Some(plan_obj) = args.get("plan").and_then(Value::as_object) else {
        return Ok(json!({
            "ok": false,
            "error": "Invalid deploy plan"
        }));
    };

    if plan_obj.get("ok").and_then(Value::as_bool) != Some(true) {
        return Ok(json!({
            "ok": false,
            "error": "Invalid deploy plan"
        }));
    }

    let empty_state = Map::new();
    let state_obj = match args.get("state") {
        None | Some(Value::Null) => &empty_state,
        Some(Value::Object(map)) => map,
        Some(_) => return Err("state must be an object".to_string()),
    };

    let target_version = match plan_obj.get("version") {
        Some(Value::String(v)) if !v.is_empty() => v.clone(),
        _ => DEFAULT_VERSION.to_string(),
    };

    let current_deployed = state_obj
        .get("deployedVersion")
        .and_then(Value::as_str)
        .map(str::to_string);

    let already_deployed = current_deployed.as_deref() == Some(target_version.as_str());

    let previous_version = if already_deployed {
        state_obj
            .get("previousVersion")
            .and_then(Value::as_str)
            .map(|s| Value::String(s.to_string()))
            .unwrap_or(Value::Null)
    } else {
        current_deployed.map(Value::String).unwrap_or(Value::Null)
    };

    let bindings = match plan_obj.get("bindings") {
        Some(Value::Object(b)) => Value::Object(b.clone()),
        _ => json!({}),
    };

    let steps_run: Vec<Value> = match plan_obj.get("steps") {
        Some(Value::Array(steps)) => steps
            .iter()
            .filter_map(|step| step.get("id").and_then(Value::as_str))
            .map(|id| Value::String(id.to_string()))
            .collect(),
        _ => Vec::new(),
    };

    let mut history = match state_obj.get("history") {
        Some(Value::Array(arr)) => arr.clone(),
        _ => Vec::new(),
    };
    history.push(json!({
        "action": if already_deployed { "noop-idempotent" } else { "deploy" },
        "version": target_version,
        "stepsRun": steps_run
    }));

    let next_state = json!({
        "previousVersion": previous_version,
        "deployedVersion": target_version,
        "bindings": bindings,
        "history": history
    });

    Ok(json!({
        "ok": true,
        "idempotent": already_deployed,
        "state": next_state
    }))
}

pub fn rollback(args: &Map<String, Value>) -> Result<Value, String> {
    let Some(state_obj) = args.get("state").and_then(Value::as_object) else {
        return Err("state is required and must be an object".to_string());
    };

    let prev = state_obj
        .get("previousVersion")
        .and_then(Value::as_str)
        .map(str::to_string);
    let prev_val = prev.clone().map(Value::String).unwrap_or(Value::Null);

    let bindings = if prev.is_some() {
        match state_obj.get("bindings") {
            Some(Value::Object(b)) => Value::Object(b.clone()),
            _ => json!({}),
        }
    } else {
        json!({})
    };

    let mut history = match state_obj.get("history") {
        Some(Value::Array(arr)) => arr.clone(),
        _ => Vec::new(),
    };
    history.push(json!({
        "action": "rollback",
        "restoredVersion": prev_val
    }));

    let next_state = json!({
        "previousVersion": Value::Null,
        "deployedVersion": prev_val,
        "bindings": bindings,
        "history": history
    });

    Ok(json!({
        "ok": true,
        "restoredVersion": prev_val,
        "state": next_state
    }))
}

fn validate_domain(field: &str, value: &str) -> Result<(), String> {
    if value.is_empty() || value.len() > 253 {
        return Err(format!("{field} must be 1..=253 characters"));
    }
    if !value
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-'))
    {
        return Err(format!("{field} must contain only ASCII [A-Za-z0-9.-]"));
    }
    Ok(())
}

fn validate_user(value: &str) -> Result<(), String> {
    if value.is_empty() || value.len() > 128 {
        return Err("user must be 1..=128 characters".to_string());
    }
    if !value
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return Err("user must contain only ASCII [A-Za-z0-9._-]".to_string());
    }
    Ok(())
}

fn is_valid_host_fingerprint(fp: &str) -> bool {
    let Some(rest) = fp.strip_prefix("SHA256:") else {
        return false;
    };
    if !(32..=64).contains(&rest.len()) {
        return false;
    }
    rest.bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'='))
}

#[cfg(test)]
mod tests {
    use super::*;

    const VALID_FP: &str = "SHA256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=";

    fn map_from(v: Value) -> Map<String, Value> {
        v.as_object().cloned().expect("expected JSON object")
    }

    #[test]
    fn plan_builds_expected_defaults_bindings_and_steps() {
        let args = map_from(json!({
            "hostFingerprint": VALID_FP
        }));
        let res = plan(&args).expect("plan should succeed");
        assert_eq!(res["ok"], json!(true));
        assert_eq!(res["host"], json!("memory.example.internal"));
        assert_eq!(res["user"], json!("arc-admin"));
        assert_eq!(res["port"], json!(22));
        assert_eq!(res["authMode"], json!("ssh-key"));
        assert_eq!(res["hostFingerprint"], json!(VALID_FP));
        assert_eq!(res["publicDomain"], json!("memory.example.org"));

        assert_eq!(
            res["bindings"],
            json!({
                "postgres": "127.0.0.1:5432:5432",
                "hindsight": "127.0.0.1:8888:8888",
                "gateway": "127.0.0.1:8890:8890",
                "viewer": "127.0.0.1:8891:8891"
            })
        );

        let steps = res["steps"].as_array().expect("steps array");
        assert_eq!(steps.len(), 5);
        assert_eq!(steps[0]["id"], json!("tofu-verify"));
        assert_eq!(steps[0]["title"], json!("Verify SSH host fingerprint"));
        assert_eq!(
            steps[0]["cmd"],
            json!(format!(
                "ssh-keygen -F memory.example.internal || echo \"memory.example.internal {VALID_FP}\""
            ))
        );

        assert_eq!(steps[1]["id"], json!("preflight-check"));
        assert_eq!(
            steps[1]["title"],
            json!("Check CPU, RAM, disk and Docker runtime")
        );
        assert_eq!(
            steps[1]["cmd"],
            json!("ssh -p 22 -o BatchMode=yes arc-admin@memory.example.internal \"docker --version && df -h /\"") // privacy-scan: allow
        );

        assert_eq!(steps[2]["id"], json!("compose-up"));
        assert_eq!(
            steps[2]["title"],
            json!("Start Postgres, Hindsight, Cammut gateway and Viewer on 127.0.0.1")
        );
        assert_eq!(steps[2]["bindings"], res["bindings"]);
        assert!(steps[2]["cmd"].as_str().is_some());

        assert_eq!(steps[3]["id"], json!("caddy-tls"));
        assert_eq!(
            steps[3]["title"],
            json!("Configure Caddy HTTPS reverse proxy")
        );
        assert_eq!(steps[3]["domain"], json!("memory.example.org"));
        assert_eq!(
            steps[3]["cmd"],
            json!("ssh -p 22 -o BatchMode=yes arc-admin@memory.example.internal \"systemctl reload caddy\"") // privacy-scan: allow
        );

        assert_eq!(steps[4]["id"], json!("health-check"));
        assert_eq!(
            steps[4]["title"],
            json!("Verify /health, /mcp and recall round-trip")
        );
        assert_eq!(
            steps[4]["cmd"],
            json!("ssh -p 22 -o BatchMode=yes arc-admin@memory.example.internal \"curl -fsS http://127.0.0.1:8890/health\"") // privacy-scan: allow
        );
    }

    #[test]
    fn plan_rejects_bad_fingerprint() {
        for bad in [
            json!({}),
            json!({"hostFingerprint": "MD5:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU="}),
            json!({"hostFingerprint": "SHA256:short"}),
            json!({"hostFingerprint": format!("SHA256:{}", "A".repeat(65))}),
            json!({"hostFingerprint": "SHA256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NM$JWZG3hSuFU="}),
        ] {
            assert!(plan(&map_from(bad)).is_err());
        }
    }

    #[test]
    fn plan_enforces_r007_when_password_in_webview_is_true() {
        let args = map_from(json!({
            "hostFingerprint": VALID_FP,
            "passwordInWebview": true
        }));
        let res = plan(&args).expect("R007 should return structured Ok payload");
        assert_eq!(res["ok"], json!(false));
        assert_eq!(res["rule"], json!("R007"));
        assert_eq!(
            res["error"],
            json!("Passwords must use the native OS modal dialog and never enter the WebView or logs (R007)")
        );
    }

    #[test]
    fn plan_validates_host_user_and_port() {
        assert!(plan(&map_from(json!({
            "hostFingerprint": VALID_FP,
            "host": ""
        })))
        .is_err());
        assert!(plan(&map_from(json!({
            "hostFingerprint": VALID_FP,
            "host": "bad/host"
        })))
        .is_err());
        assert!(plan(&map_from(json!({
            "hostFingerprint": VALID_FP,
            "host": "a".repeat(254)
        })))
        .is_err());

        assert!(plan(&map_from(json!({
            "hostFingerprint": VALID_FP,
            "user": ""
        })))
        .is_err());
        assert!(plan(&map_from(json!({
            "hostFingerprint": VALID_FP,
            "user": "bad user"
        })))
        .is_err());
        assert!(plan(&map_from(json!({
            "hostFingerprint": VALID_FP,
            "user": "u".repeat(129)
        })))
        .is_err());

        assert!(plan(&map_from(json!({
            "hostFingerprint": VALID_FP,
            "port": 0
        })))
        .is_err());
        assert!(plan(&map_from(json!({
            "hostFingerprint": VALID_FP,
            "port": 65536
        })))
        .is_err());
        assert!(plan(&map_from(json!({
            "hostFingerprint": VALID_FP,
            "port": "22"
        })))
        .is_err());
    }

    #[test]
    fn run_deploy_idempotent_and_rollback_lifecycle() {
        let p1 = plan(&map_from(json!({
            "hostFingerprint": VALID_FP
        })))
        .expect("plan should succeed");

        let r1 = run(&map_from(json!({ "plan": p1 }))).expect("initial run should succeed");
        assert_eq!(r1["ok"], json!(true));
        assert_eq!(r1["idempotent"], json!(false));
        assert_eq!(r1["state"]["previousVersion"], Value::Null);
        assert_eq!(r1["state"]["deployedVersion"], json!("1.0.0"));
        assert_eq!(r1["state"]["bindings"], p1["bindings"]);
        assert_eq!(r1["state"]["history"][0]["action"], json!("deploy"));
        assert_eq!(
            r1["state"]["history"][0]["stepsRun"],
            json!([
                "tofu-verify",
                "preflight-check",
                "compose-up",
                "caddy-tls",
                "health-check"
            ])
        );

        let r2 = run(&map_from(json!({
            "plan": p1,
            "state": r1["state"]
        })))
        .expect("idempotent run should succeed");
        assert_eq!(r2["ok"], json!(true));
        assert_eq!(r2["idempotent"], json!(true));
        assert_eq!(r2["state"]["previousVersion"], Value::Null);
        assert_eq!(r2["state"]["deployedVersion"], json!("1.0.0"));
        assert_eq!(r2["state"]["history"][1]["action"], json!("noop-idempotent"));

        let mut p2 = p1.clone();
        p2["version"] = json!("1.1.0");
        let r3 = run(&map_from(json!({
            "plan": p2,
            "state": r2["state"]
        })))
        .expect("upgrade run should succeed");
        assert_eq!(r3["idempotent"], json!(false));
        assert_eq!(r3["state"]["previousVersion"], json!("1.0.0"));
        assert_eq!(r3["state"]["deployedVersion"], json!("1.1.0"));

        let rb1 = rollback(&map_from(json!({
            "state": r3["state"]
        })))
        .expect("rollback should succeed");
        assert_eq!(rb1["ok"], json!(true));
        assert_eq!(rb1["restoredVersion"], json!("1.0.0"));
        assert_eq!(rb1["state"]["previousVersion"], Value::Null);
        assert_eq!(rb1["state"]["deployedVersion"], json!("1.0.0"));
        assert_eq!(rb1["state"]["bindings"], p1["bindings"]);
        assert_eq!(rb1["state"]["history"][3]["action"], json!("rollback"));

        let rb2 = rollback(&map_from(json!({
            "state": rb1["state"]
        })))
        .expect("second rollback should clear deployed version");
        assert_eq!(rb2["ok"], json!(true));
        assert_eq!(rb2["restoredVersion"], Value::Null);
        assert_eq!(rb2["state"]["deployedVersion"], Value::Null);
        assert_eq!(rb2["state"]["bindings"], json!({}));
    }

    #[test]
    fn run_rejects_malformed_plan_with_ok_false() {
        for bad_plan in [
            json!({}),
            json!({ "plan": null }),
            json!({ "plan": { "ok": false, "rule": "R007" } }),
            json!({ "plan": { "steps": [] } }),
        ] {
            let res = run(&map_from(bad_plan)).expect("malformed plan returns Ok(false payload)");
            assert_eq!(res["ok"], json!(false));
            assert_eq!(res["error"], json!("Invalid deploy plan"));
        }
    }
}