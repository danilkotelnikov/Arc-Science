use crate::cammut::parse_http_target;
use crate::config::Config;
use serde_json::{json, Map, Value};

/// Build the unauthenticated `GET /health` JSON payload for `arc-gateway-rs`.
///
/// Security invariants:
/// - Route entries expose path prefixes only (never upstream targets or `keyRef` names).
/// - Every `cammut_upstreams` entry is re-parsed through `parse_http_target`, which rejects
///   embedded `user:password@` authorities, `?query` parameters, `#fragment` tokens, and
///   non-HTTP(S) schemes, emitting only plain normalized `http(s)://host[:port][/base]` keys.
pub fn build_health_json(cfg: &Config) -> Value {
    let route_prefixes: Vec<&str> = cfg.routes.iter().map(|r| r.prefix.as_str()).collect();
    let mut ups = Map::new();
    for u in &cfg.cammut_upstreams {
        if let Ok((is_https, bare_host, port, base_path)) = parse_http_target(u) {
            let scheme = if is_https { "https" } else { "http" };
            let default_port = if is_https { 443 } else { 80 };
            let host_fmt = if bare_host.contains(':') {
                format!("[{bare_host}]")
            } else {
                bare_host
            };
            let plain = if port == default_port {
                format!("{scheme}://{host_fmt}{base_path}")
            } else {
                format!("{scheme}://{host_fmt}:{port}{base_path}")
            };
            ups.insert(
                plain.trim_end_matches('/').to_string(),
                Value::String(String::new()),
            );
        }
    }
    json!({
        "ok": true,
        "status": "ok",
        "name": "arc-gateway-rs",
        "version": env!("CARGO_PKG_VERSION"),
        "routes": route_prefixes,
        "routeCount": cfg.routes.len(),
        "cammut": !ups.is_empty(),
        "cammutUpstreams": ups
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::Route;

    #[test]
    fn health_reports_route_prefixes_and_strips_or_rejects_credentialed_upstreams() {
        let secret_auth = concat!("https://owner:", "hunter2", "@cammut.example.org/mcp");
        let secret_query = concat!("https://cammut.example.org/mcp?token=", "secret_q_123");
        let secret_frag = concat!("https://cammut.example.org/mcp#", "frag_secret_456");

        let cfg = Config {
            port: 7424,
            routes: vec![
                Route {
                    prefix: "/redroom/v1".to_string(),
                    target: "http://127.0.0.1:7425/v1".to_string(),
                    key_ref: "REDROOM_TOKEN".to_string(),
                    auth: "bearer".to_string(),
                    anthropic: false,
                    normalize_models: false,
                },
                Route {
                    prefix: "/gc/v1".to_string(),
                    target: "https://api.generalcompute.com/v1".to_string(),
                    key_ref: "GC_API_KEY".to_string(),
                    auth: "bearer".to_string(),
                    anthropic: false,
                    normalize_models: false,
                },
            ],
            cammut_upstreams: vec![
                "https://cammut.example.org:443/mcp/".to_string(),
                "http://127.0.0.1:7421/".to_string(),
                secret_auth.to_string(),
                secret_query.to_string(),
                secret_frag.to_string(),
                "ftp://files.example.org/mcp".to_string(),
            ],
            ..Config::default()
        };

        let payload = build_health_json(&cfg);
        let serialized = payload.to_string();

        assert_eq!(payload["ok"], json!(true));
        assert_eq!(payload["status"], json!("ok"));
        assert_eq!(payload["version"], json!(env!("CARGO_PKG_VERSION")));
        assert_eq!(payload["routes"], json!(["/redroom/v1", "/gc/v1"]));
        assert_eq!(payload["routeCount"], json!(2));
        assert_eq!(payload["cammut"], json!(true));

        let ups = payload["cammutUpstreams"].as_object().expect("upstreams map");
        assert_eq!(ups.len(), 2);
        assert!(ups.contains_key("https://cammut.example.org/mcp"));
        assert!(ups.contains_key("http://127.0.0.1:7421"));

        for forbidden in [
            "owner",
            "hunter2",
            "secret_q_123",
            "frag_secret_456",
            "REDROOM_TOKEN",
            "GC_API_KEY",
            "ftp://",
        ] {
            assert!(
                !serialized.contains(forbidden),
                "health leaked forbidden string {forbidden}: {serialized}"
            );
        }
    }
}
