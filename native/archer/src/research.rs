#![forbid(unsafe_code)]

use serde_json::{json, Value};
use std::collections::HashSet;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResearchRequest {
    pub query: String,
    pub max_results: usize,
    pub urls: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResearchPlan {
    pub queries: Vec<String>,
    pub targets: Vec<String>,
    pub rejected: Vec<String>,
}

pub fn is_private_host(host: &str) -> bool {
    let h = host.trim().to_ascii_lowercase();
    if h == "localhost" || h == "::1" || h == "0.0.0.0" {
        return true;
    }
    if h.starts_with("127.") || h.starts_with("10.") || h.starts_with("192.168.") || h.starts_with("169.254.") || h.starts_with("fc00:") || h.starts_with("fe80:") {
        return true;
    }
    if let Some(rest) = h.strip_prefix("172.") {
        if let Some(octet) = rest.split('.').next().and_then(|s| s.parse::<u8>().ok()) {
            if (16..=31).contains(&octet) { return true; }
        }
    }
    false
}

pub fn normalize_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 {
        return Err("url is empty or too long".to_string());
    }
    let (scheme, rest) = if let Some(r) = trimmed.strip_prefix("https://") {
        ("https", r)
    } else if let Some(r) = trimmed.strip_prefix("http://") {
        ("http", r)
    } else {
        return Err("only http and https URLs are supported".to_string());
    };
    let (authority, path_and_more) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, ""),
    };
    if authority.is_empty() || authority.contains('@') || authority.contains(['\r', '\n', ' ']) {
        return Err("invalid URL authority".to_string());
    }
    let host = authority.split(':').next().unwrap_or(authority).trim_end_matches(']').trim_start_matches('[');
    if host.is_empty() || is_private_host(host) {
        return Err("URL host is private or local".to_string());
    }
    let mut target = path_and_more.to_string();
    if let Some(hash) = target.find('#') {
        target.truncate(hash);
    }
    if target.is_empty() {
        target.push('/');
    }
    Ok(format!("{}://{}{}", scheme, authority.to_ascii_lowercase(), target))
}

pub fn plan_research(request: &ResearchRequest) -> ResearchPlan {
    let query = request.query.trim();
    let mut queries = Vec::new();
    if !query.is_empty() {
        queries.push(query.to_string());
        if request.max_results > 8 {
            queries.push(format!("{} official documentation", query));
            queries.push(format!("{} benchmark comparison", query));
        }
    }
    let mut seen = HashSet::new();
    let mut targets = Vec::new();
    let mut rejected = Vec::new();
    for raw in &request.urls {
        match normalize_url(raw) {
            Ok(url) => {
                if seen.insert(url.clone()) {
                    targets.push(url);
                }
            }
            Err(_) => rejected.push(raw.clone()),
        }
    }
    ResearchPlan { queries, targets, rejected }
}

pub fn crawler_command_payload(command: &str, query: &str, max_results: usize) -> Value {
    match command {
        "web_search" => json!({ "command": "search", "query": query, "max_results": max_results }),
        "web_fetch" => json!({ "command": "fetch", "url": query }),
        "web_crawl" => json!({ "command": "crawl", "url": query, "max_depth": 1, "max_pages": max_results }),
        "web_analyze" => json!({ "command": "analyze", "url": query }),
        other => json!({ "command": other, "query": query, "max_results": max_results }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_and_rejects_local_targets() {
        assert_eq!(normalize_url("https://Example.COM/a#frag").unwrap(), "https://example.com/a");
        assert_eq!(normalize_url("http://example.com").unwrap(), "http://example.com/");
        assert!(normalize_url("file:///etc/passwd").is_err());
        assert!(normalize_url("http://127.0.0.1:8080/").is_err());
        assert!(normalize_url("http://169.254.169.254/latest").is_err());
    }

    #[test]
    fn plan_deduplicates_urls_and_expands_broad_queries() {
        let req = ResearchRequest {
            query: "rust tls".to_string(),
            max_results: 20,
            urls: vec!["https://example.com/a".to_string(), "https://example.com/a#x".to_string(), "http://localhost/".to_string()],
        };
        let plan = plan_research(&req);
        assert_eq!(plan.targets.len(), 1);
        assert_eq!(plan.rejected.len(), 1);
        assert_eq!(plan.queries.len(), 3);
    }

    #[test]
    fn builds_arc_crawler_command_payload() {
        let v = crawler_command_payload("web_search", "test query", 10);
        assert_eq!(v["command"], "search");
        assert_eq!(v["query"], "test query");
    }
}
