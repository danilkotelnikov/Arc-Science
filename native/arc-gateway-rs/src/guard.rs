pub fn is_host_allowed(host: &str, port: u16) -> bool {
    let normalized = host.trim().to_ascii_lowercase();
    let expected_loopback = format!("127.0.0.1:{}", port);
    let expected_localhost = format!("localhost:{}", port);
    normalized == expected_loopback || normalized == expected_localhost
}

pub fn is_origin_allowed(origin: &str, port: u16) -> bool {
    let normalized = origin.trim().to_ascii_lowercase();
    if normalized.is_empty() {
        return true;
    }
    let expected_loopback = format!("http://127.0.0.1:{}", port);
    let expected_localhost = format!("http://localhost:{}", port);
    normalized == expected_loopback || normalized == expected_localhost
}

pub fn safe_subpath(path: &str) -> bool {
    if path.contains('\\') || path.contains('\0') {
        return false;
    }
    for seg in path.split('/') {
        if seg == ".." {
            return false;
        }
        let lower = seg.to_ascii_lowercase();
        if lower == "%2e%2e" || lower == ".%2e" || lower == "%2e." {
            return false;
        }
    }
    true
}

pub fn drop_request_header(name: &str) -> bool {
    matches!(
        name.trim().to_ascii_lowercase().as_str(),
        "host"
            | "connection"
            | "content-length"
            | "x-arc-gateway-token"
            | "accept-encoding"
            | "keep-alive"
            | "proxy-connection"
            | "te"
            | "trailer"
            | "transfer-encoding"
            | "upgrade"
    )
}

pub fn drop_response_header(name: &str) -> bool {
    matches!(
        name.trim().to_ascii_lowercase().as_str(),
        "content-encoding" | "transfer-encoding" | "content-length" | "connection"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_host_and_origin_guards() {
        assert!(is_host_allowed("127.0.0.1:7424", 7424));
        assert!(is_host_allowed("  LOCALHOST:7424 ", 7424));
        assert!(!is_host_allowed("127.0.0.1:7425", 7424));
        assert!(!is_host_allowed("evil.com:7424", 7424));
        assert!(!is_host_allowed("127.0.0.1:7424:80", 7424));

        assert!(is_origin_allowed("", 7424));
        assert!(is_origin_allowed("   ", 7424));
        assert!(is_origin_allowed("http://127.0.0.1:7424", 7424));
        assert!(is_origin_allowed("HTTP://LOCALHOST:7424", 7424));
        assert!(!is_origin_allowed("https://127.0.0.1:7424", 7424));
        assert!(!is_origin_allowed("http://evil.com", 7424));
    }

    #[test]
    fn test_safe_subpath() {
        assert!(safe_subpath(""));
        assert!(safe_subpath("/v1/chat/completions"));
        assert!(safe_subpath("a/b/c.json"));

        assert!(!safe_subpath("/v1/../secret"));
        assert!(!safe_subpath("/v1/%2e%2e/secret"));
        assert!(!safe_subpath("/v1/%2E%2E/secret"));
        assert!(!safe_subpath("/v1/.%2e/secret"));
        assert!(!safe_subpath("/v1/%2e./secret"));
        assert!(!safe_subpath("/v1/..\\secret"));
        assert!(!safe_subpath("/v1/\0secret"));
    }

    #[test]
    fn test_header_drops() {
        assert!(drop_request_header("Host"));
        assert!(drop_request_header("X-Arc-Gateway-Token"));
        assert!(drop_request_header("Transfer-Encoding"));
        assert!(drop_request_header("Upgrade"));
        assert!(!drop_request_header("Authorization"));
        assert!(!drop_request_header("Content-Type"));

        assert!(drop_response_header("Content-Encoding"));
        assert!(drop_response_header("transfer-encoding"));
        assert!(drop_response_header("Content-Length"));
        assert!(drop_response_header("Connection"));
        assert!(!drop_response_header("Content-Type"));
    }
}