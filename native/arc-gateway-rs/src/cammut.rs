use crate::tls::{connect_tls, Stream};
use std::net::{TcpStream, ToSocketAddrs};
use std::time::Duration;

const MAX_HEADER_BYTES: usize = 64 * 1024;
const MAX_BODY_BYTES: usize = 32 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UpstreamResponse {
    pub status: u16,
    pub reason: String,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

/// Normalizes a gateway request path under `/cammut` into an upstream subpath.
/// Rejects path traversal (`..`), backslashes, NUL/control characters, and non-matching prefixes.
pub fn cammut_subpath(path: &str) -> Option<String> {
    if path.bytes().any(|b| b <= 0x1f || b == 0x7f || b == b'\\') {
        return None;
    }

    let suffix = if path == "/cammut" || path == "/cammut/" {
        "/mcp"
    } else if let Some(rest) = path.strip_prefix("/cammut/") {
        if rest.is_empty() {
            "/mcp"
        } else {
            &path["/cammut".len()..]
        }
    } else {
        return None;
    };

    for seg in suffix.split('/') {
        if seg == ".." {
            return None;
        }
    }

    Some(suffix.to_string())
}

/// Parses an upstream base URL (`http://host[:port][/base]` or `https://...`).
/// Returns `(is_https, bare_host, port, base_path)`.
pub fn parse_http_target(target: &str) -> Result<(bool, String, u16, String), String> {
    if target.is_empty()
        || target
            .bytes()
            .any(|b| b <= 0x20 || b == 0x7f || b == b'\\' || b == b'?' || b == b'#')
    {
        return Err("invalid characters in upstream target".to_string());
    }

    let (is_https, rest) = if let Some(r) = target.strip_prefix("http://") {
        (false, r)
    } else if let Some(r) = target.strip_prefix("https://") {
        (true, r)
    } else {
        return Err("upstream target must use http:// or https://".to_string());
    };

    let (authority, base_path) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, ""),
    };

    if authority.is_empty() || authority.contains('@') {
        return Err("invalid authority in upstream target".to_string());
    }

    let default_port = if is_https { 443 } else { 80 };

    let (bare_host, port) = if let Some(after_bracket) = authority.strip_prefix('[') {
        let close_idx = after_bracket
            .find(']')
            .ok_or_else(|| "unclosed IPv6 bracket in upstream target".to_string())?;
        let host = &after_bracket[..close_idx];
        if host.is_empty() || !host.contains(':') {
            return Err("invalid IPv6 host in upstream target".to_string());
        }
        let remainder = &after_bracket[close_idx + 1..];
        let port = if remainder.is_empty() {
            default_port
        } else if let Some(port_str) = remainder.strip_prefix(':') {
            parse_port(port_str)?
        } else {
            return Err("unexpected characters after IPv6 host".to_string());
        };
        (host.to_string(), port)
    } else {
        match authority.find(':') {
            Some(colon_idx) => {
                let host = &authority[..colon_idx];
                let port_str = &authority[colon_idx + 1..];
                if host.is_empty() || port_str.contains(':') {
                    return Err("invalid host:port in upstream target".to_string());
                }
                (host.to_string(), parse_port(port_str)?)
            }
            None => (authority.to_string(), default_port),
        }
    };

    Ok((is_https, bare_host, port, base_path.to_string()))
}

fn parse_port(s: &str) -> Result<u16, String> {
    if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
        return Err("invalid port in upstream target".to_string());
    }
    let port: u16 = s
        .parse()
        .map_err(|_| "port out of range in upstream target".to_string())?;
    if port == 0 {
        return Err("port 0 is not allowed".to_string());
    }
    Ok(port)
}

fn is_hop_by_hop_or_managed_request_header(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "host"
            | "connection"
            | "content-length"
            | "transfer-encoding"
            | "x-arc-gateway-token"
            | "accept-encoding"
            | "keep-alive"
            | "proxy-connection"
            | "te"
            | "trailer"
            | "upgrade"
    )
}

fn is_hop_by_hop_or_managed_response_header(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "connection"
            | "content-length"
            | "content-encoding"
            | "transfer-encoding"
            | "keep-alive"
            | "proxy-connection"
            | "te"
            | "trailer"
            | "upgrade"
    )
}

fn has_unsafe_header_chars(s: &str) -> bool {
    s.bytes().any(|b| b == b'\r' || b == b'\n' || b == 0)
}

fn validate_method(method: &str) -> Result<(), String> {
    if method.is_empty()
        || !method.bytes().all(|b| {
            b.is_ascii_alphanumeric()
                || matches!(
                    b,
                    b'!' | b'#'
                        | b'$'
                        | b'%'
                        | b'&'
                        | b'\''
                        | b'*'
                        | b'+'
                        | b'-'
                        | b'.'
                        | b'^'
                        | b'_'
                        | b'`'
                        | b'|'
                        | b'~'
                )
        })
    {
        return Err("invalid HTTP method".to_string());
    }
    Ok(())
}

fn connect_upstream(
    is_https: bool,
    host: &str,
    port: u16,
    timeout: Duration,
) -> Result<Box<dyn Stream>, String> {
    if is_https {
        connect_tls(host, port, timeout).map_err(|e| format!("TLS connect failed: {}", e))
    } else {
        let connect_timeout = timeout.min(Duration::from_secs(10));
        let addrs: Vec<_> = (host, port)
            .to_socket_addrs()
            .map_err(|e| format!("DNS resolution failed: {}", e))?
            .collect();
        if addrs.is_empty() {
            return Err("no resolved socket addresses".to_string());
        }
        let allow_local = host
            .parse::<std::net::IpAddr>()
            .map(|ip| ip.is_loopback())
            .unwrap_or(false)
            || host.eq_ignore_ascii_case("localhost");
        let mut last_err = String::from("connection failed");
        for addr in addrs {
            if !allow_local && !crate::tls::ip_allowed(addr.ip()) {
                last_err = format!("upstream resolved to disallowed address {}", addr.ip());
                continue;
            }
            match TcpStream::connect_timeout(&addr, connect_timeout) {
                Ok(tcp) => {
                    let _ = tcp.set_nodelay(true);
                    let _ = tcp.set_read_timeout(Some(timeout));
                    let _ = tcp.set_write_timeout(Some(timeout));
                    return Ok(Box::new(tcp));
                }
                Err(e) => {
                    last_err = format!("TCP connect failed: {}", e);
                }
            }
        }
        Err(last_err)
    }
}

/// Forwards an HTTP request across configured Cammut upstreams with connection-level failover.
/// Stops immediately without failover if an I/O error occurs after a connection is established.
pub fn forward_with_failover(
    upstreams: &[String],
    method: &str,
    subpath: &str,
    query: &str,
    client_headers: &[(String, String)],
    body: &[u8],
    timeout: Duration,
) -> Result<UpstreamResponse, String> {
    forward_with_failover_auth(
        upstreams,
        method,
        subpath,
        query,
        client_headers,
        body,
        timeout,
        |_| (None, false),
    )
}

/// Forwards an HTTP request across configured Cammut upstreams with per-upstream `Authorization`
/// isolation (`auth_for(upstream) -> (Option<auth_header_val>, own_auth_entry)`).
#[allow(clippy::too_many_arguments)]
pub fn forward_with_failover_auth<F>(
    upstreams: &[String],
    method: &str,
    subpath: &str,
    query: &str,
    client_headers: &[(String, String)],
    body: &[u8],
    timeout: Duration,
    mut auth_for: F,
) -> Result<UpstreamResponse, String>
where
    F: FnMut(&str) -> (Option<String>, bool),
{
    if upstreams.is_empty() {
        return Err("no Cammut upstreams configured".to_string());
    }
    validate_method(method)?;
    if has_unsafe_header_chars(subpath) || has_unsafe_header_chars(query) {
        return Err("invalid request target characters".to_string());
    }

    let mut last_connect_err = String::from("all Cammut upstreams unreachable");

    for raw_upstream in upstreams {
        let (is_https, host, port, base_path) = parse_http_target(raw_upstream)?;

        let (resolved_auth, own) = auth_for(raw_upstream);
        let effective_headers: Vec<(String, String)> = match resolved_auth {
            Some(auth_val) if !auth_val.is_empty() && !has_unsafe_header_chars(&auth_val) => {
                let mut h: Vec<(String, String)> = client_headers
                    .iter()
                    .filter(|(k, _)| {
                        let t = k.trim();
                        !t.eq_ignore_ascii_case("authorization")
                            && !t.eq_ignore_ascii_case("x-arc-gateway-token")
                    })
                    .cloned()
                    .collect();
                h.push(("Authorization".to_string(), auth_val));
                h
            }
            _ if own => client_headers
                .iter()
                .filter(|(k, _)| {
                    let t = k.trim();
                    !t.eq_ignore_ascii_case("authorization")
                        && !t.eq_ignore_ascii_case("x-arc-gateway-token")
                })
                .cloned()
                .collect(),
            _ => client_headers
                .iter()
                .filter(|(k, _)| !k.trim().eq_ignore_ascii_case("x-arc-gateway-token"))
                .cloned()
                .collect(),
        };

        let mut stream = match connect_upstream(is_https, &host, port, timeout) {
            Ok(s) => s,
            Err(e) => {
                last_connect_err = e;
                continue;
            }
        };

        // Connection is open: any subsequent I/O failure must abort and never retry on another upstream.
        return send_and_receive(
            &mut *stream,
            is_https,
            &host,
            port,
            &base_path,
            method,
            subpath,
            query,
            &effective_headers,
            body,
        );
    }

    Err(last_connect_err)
}

#[allow(clippy::too_many_arguments)]
fn send_and_receive(
    stream: &mut dyn Stream,
    is_https: bool,
    host: &str,
    port: u16,
    base_path: &str,
    method: &str,
    subpath: &str,
    query: &str,
    client_headers: &[(String, String)],
    body: &[u8],
) -> Result<UpstreamResponse, String> {
    let trimmed_base = base_path.trim_end_matches('/');
    let mut full_path = String::with_capacity(trimmed_base.len() + subpath.len() + query.len() + 1);
    full_path.push_str(trimmed_base);
    if !subpath.starts_with('/') {
        full_path.push('/');
    }
    full_path.push_str(subpath);
    full_path.push_str(query);

    let formatted_host = if host.contains(':') {
        format!("[{}]", host)
    } else {
        host.to_string()
    };
    let default_port = if is_https { 443 } else { 80 };
    let host_header = if port == default_port {
        formatted_host
    } else {
        format!("{}:{}", formatted_host, port)
    };

    let send_body = !method.eq_ignore_ascii_case("GET") && !method.eq_ignore_ascii_case("HEAD");
    let effective_body: &[u8] = if send_body { body } else { &[] };

    let mut req = Vec::with_capacity(512 + effective_body.len());
    req.extend_from_slice(method.as_bytes());
    req.extend_from_slice(b" ");
    req.extend_from_slice(full_path.as_bytes());
    req.extend_from_slice(b" HTTP/1.1\r\nHost: ");
    req.extend_from_slice(host_header.as_bytes());
    req.extend_from_slice(b"\r\n");

    for (name, val) in client_headers {
        let trimmed_name = name.trim();
        if trimmed_name.is_empty()
            || is_hop_by_hop_or_managed_request_header(trimmed_name)
            || has_unsafe_header_chars(trimmed_name)
            || has_unsafe_header_chars(val)
        {
            continue;
        }
        req.extend_from_slice(trimmed_name.as_bytes());
        req.extend_from_slice(b": ");
        req.extend_from_slice(val.trim().as_bytes());
        req.extend_from_slice(b"\r\n");
    }

    req.extend_from_slice(format!("Content-Length: {}\r\n", effective_body.len()).as_bytes());
    req.extend_from_slice(b"Connection: close\r\n\r\n");
    if !effective_body.is_empty() {
        req.extend_from_slice(effective_body);
    }

    stream
        .write_all(&req)
        .map_err(|e| format!("upstream request write failed: {}", e))?;
    stream
        .flush()
        .map_err(|e| format!("upstream request flush failed: {}", e))?;

    read_response(stream, method)
}

fn read_response(stream: &mut dyn Stream, method: &str) -> Result<UpstreamResponse, String> {
    let mut buf = Vec::with_capacity(4096);
    let mut chunk = [0u8; 4096];
    let header_end;

    loop {
        if let Some(pos) = find_crlf_crlf(&buf) {
            header_end = pos;
            break;
        }
        if buf.len() >= MAX_HEADER_BYTES {
            return Err("upstream response headers exceeded 64 KiB".to_string());
        }
        let n = stream
            .read(&mut chunk)
            .map_err(|e| format!("upstream response read failed: {}", e))?;
        if n == 0 {
            return Err("upstream closed connection before completing headers".to_string());
        }
        buf.extend_from_slice(&chunk[..n]);
        if buf.len() > MAX_HEADER_BYTES && find_crlf_crlf(&buf[..MAX_HEADER_BYTES]).is_none() {
            return Err("upstream response headers exceeded 64 KiB".to_string());
        }
    }

    let head_bytes = &buf[..header_end];
    let head_str = std::str::from_utf8(head_bytes)
        .map_err(|_| "upstream response headers are not valid UTF-8".to_string())?;

    let mut lines = head_str.split("\r\n");
    let status_line = lines
        .next()
        .ok_or_else(|| "empty upstream status line".to_string())?;

    let (status, reason) = parse_status_line(status_line)?;

    let mut content_length: Option<usize> = None;
    let mut is_chunked = false;
    let mut headers = Vec::new();

    for line in lines {
        if line.is_empty() {
            continue;
        }
        let (raw_name, raw_val) = line
            .split_once(':')
            .ok_or_else(|| "malformed upstream response header".to_string())?;
        let name = raw_name.trim();
        let val = raw_val.trim();

        if name.eq_ignore_ascii_case("content-length") {
            let parsed = val
                .parse::<usize>()
                .map_err(|_| "invalid upstream Content-Length".to_string())?;
            if let Some(prev) = content_length {
                if prev != parsed {
                    return Err("conflicting upstream Content-Length headers".to_string());
                }
            }
            content_length = Some(parsed);
        } else if name.eq_ignore_ascii_case("transfer-encoding") {
            if val
                .split(',')
                .any(|tok| tok.trim().eq_ignore_ascii_case("chunked"))
            {
                is_chunked = true;
            }
        }

        if !is_hop_by_hop_or_managed_response_header(name) {
            headers.push((name.to_string(), val.to_string()));
        }
    }

    let body_initial = &buf[header_end + 4..];

    let no_body = method.eq_ignore_ascii_case("HEAD")
        || (100..200).contains(&status)
        || status == 204
        || status == 304;

    let body = if no_body {
        Vec::new()
    } else if is_chunked {
        let raw_chunked = read_until_eof(stream, body_initial, MAX_BODY_BYTES)?;
        decode_chunked_body(&raw_chunked)?
    } else if let Some(len) = content_length {
        if len > MAX_BODY_BYTES {
            return Err("upstream response body exceeds 32 MiB limit".to_string());
        }
        read_exact_body(stream, body_initial, len)?
    } else {
        read_until_eof(stream, body_initial, MAX_BODY_BYTES)?
    };

    Ok(UpstreamResponse {
        status,
        reason,
        headers,
        body,
    })
}

fn find_crlf_crlf(data: &[u8]) -> Option<usize> {
    data.windows(4).position(|w| w == b"\r\n\r\n")
}

fn parse_status_line(line: &str) -> Result<(u16, String), String> {
    let rest = if let Some(r) = line.strip_prefix("HTTP/1.1 ") {
        r
    } else if let Some(r) = line.strip_prefix("HTTP/1.0 ") {
        r
    } else {
        return Err("unsupported upstream HTTP version".to_string());
    };

    let (code_str, reason) = match rest.find(' ') {
        Some(idx) => (&rest[..idx], rest[idx + 1..].trim()),
        None => (rest.trim(), ""),
    };

    if code_str.len() != 3 || !code_str.bytes().all(|b| b.is_ascii_digit()) {
        return Err("invalid upstream HTTP status code".to_string());
    }

    let status: u16 = code_str
        .parse()
        .map_err(|_| "invalid upstream HTTP status code".to_string())?;
    Ok((status, reason.to_string()))
}

fn read_exact_body(
    stream: &mut dyn Stream,
    initial: &[u8],
    expected_len: usize,
) -> Result<Vec<u8>, String> {
    if initial.len() >= expected_len {
        return Ok(initial[..expected_len].to_vec());
    }
    let mut out = Vec::with_capacity(expected_len);
    out.extend_from_slice(initial);
    let mut buf = [0u8; 8192];
    while out.len() < expected_len {
        let rem = expected_len - out.len();
        let to_read = rem.min(buf.len());
        let n = stream
            .read(&mut buf[..to_read])
            .map_err(|e| format!("upstream body read failed: {}", e))?;
        if n == 0 {
            return Err("unexpected EOF while reading upstream body".to_string());
        }
        out.extend_from_slice(&buf[..n]);
    }
    Ok(out)
}

fn read_until_eof(
    stream: &mut dyn Stream,
    initial: &[u8],
    max_bytes: usize,
) -> Result<Vec<u8>, String> {
    if initial.len() > max_bytes {
        return Err("upstream response body exceeds 32 MiB limit".to_string());
    }
    let mut out = Vec::with_capacity(initial.len().max(4096));
    out.extend_from_slice(initial);
    let mut buf = [0u8; 8192];
    loop {
        let n = stream
            .read(&mut buf)
            .map_err(|e| format!("upstream body read failed: {}", e))?;
        if n == 0 {
            break;
        }
        if out.len() + n > max_bytes {
            return Err("upstream response body exceeds 32 MiB limit".to_string());
        }
        out.extend_from_slice(&buf[..n]);
    }
    Ok(out)
}

fn decode_chunked_body(raw: &[u8]) -> Result<Vec<u8>, String> {
    let mut pos = 0;
    let mut decoded = Vec::new();

    loop {
        let line_end = raw[pos..]
            .windows(2)
            .position(|w| w == b"\r\n")
            .ok_or_else(|| "malformed chunked size line".to_string())?;
        let size_line = std::str::from_utf8(&raw[pos..pos + line_end])
            .map_err(|_| "invalid UTF-8 in chunk size".to_string())?;
        let hex_part = size_line.split(';').next().unwrap_or("").trim();
        if hex_part.is_empty() {
            return Err("empty chunk size".to_string());
        }
        let chunk_size = usize::from_str_radix(hex_part, 16)
            .map_err(|_| "invalid hex chunk size".to_string())?;

        pos += line_end + 2;

        if chunk_size == 0 {
            break;
        }

        if decoded.len().saturating_add(chunk_size) > MAX_BODY_BYTES {
            return Err("decoded chunked body exceeds 32 MiB limit".to_string());
        }

        if pos + chunk_size + 2 > raw.len() {
            return Err("truncated chunk payload".to_string());
        }

        decoded.extend_from_slice(&raw[pos..pos + chunk_size]);
        pos += chunk_size;

        if &raw[pos..pos + 2] != b"\r\n" {
            return Err("missing CRLF after chunk payload".to_string());
        }
        pos += 2;
    }

    Ok(decoded)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::mpsc;
    use std::thread;

    #[test]
    fn test_cammut_subpath() {
        assert_eq!(cammut_subpath("/cammut"), Some("/mcp".to_string()));
        assert_eq!(cammut_subpath("/cammut/"), Some("/mcp".to_string()));
        assert_eq!(cammut_subpath("/cammut/mcp"), Some("/mcp".to_string()));
        assert_eq!(
            cammut_subpath("/cammut/v1/tools"),
            Some("/v1/tools".to_string())
        );

        assert_eq!(cammut_subpath("/cammutx"), None);
        assert_eq!(cammut_subpath("/"), None);
        assert_eq!(cammut_subpath("cammut"), None);
        assert_eq!(cammut_subpath("/cammut/../secret"), None);
        assert_eq!(cammut_subpath("/cammut/.."), None);
        assert_eq!(cammut_subpath("/cammut/foo\\bar"), None);
        assert_eq!(cammut_subpath("/cammut/foo\0bar"), None);
        assert_eq!(cammut_subpath("/cammut/foo\nbar"), None);
    }

    #[test]
    fn test_parse_http_target() {
        assert_eq!(
            parse_http_target("http://127.0.0.1:7421").unwrap(),
            (false, "127.0.0.1".to_string(), 7421, "".to_string())
        );
        assert_eq!(
            parse_http_target("http://example.com").unwrap(),
            (false, "example.com".to_string(), 80, "".to_string())
        );
        assert_eq!(
            parse_http_target("https://example.com/api/v1").unwrap(),
            (true, "example.com".to_string(), 443, "/api/v1".to_string())
        );
        assert_eq!(
            parse_http_target("http://[::1]:8080/base").unwrap(),
            (false, "::1".to_string(), 8080, "/base".to_string())
        );
        assert_eq!(
            parse_http_target("https://[2001:db8::1]").unwrap(),
            (true, "2001:db8::1".to_string(), 443, "".to_string())
        );

        assert!(parse_http_target("ftp://example.com").is_err());
        assert!(parse_http_target("http://user:pass@example.com").is_err());
        assert!(parse_http_target("http://example.com?q=1").is_err());
        assert!(parse_http_target("http://example.com#frag").is_err());
        assert!(parse_http_target("http://example.com/bad path").is_err());
        assert!(parse_http_target("http://[::1").is_err());
        assert!(parse_http_target("http://example.com:0").is_err());
    }

    fn read_http_request_from_stream(stream: &mut TcpStream) -> String {
        let mut buf = Vec::new();
        let mut tmp = [0u8; 1024];
        let header_end = loop {
            let n = stream.read(&mut tmp).unwrap();
            assert!(n > 0, "unexpected EOF reading request");
            buf.extend_from_slice(&tmp[..n]);
            if let Some(pos) = find_crlf_crlf(&buf) {
                break pos;
            }
        };
        let head_str = std::str::from_utf8(&buf[..header_end]).unwrap();
        let mut content_len = 0usize;
        for line in head_str.split("\r\n") {
            if let Some((k, v)) = line.split_once(':') {
                if k.trim().eq_ignore_ascii_case("content-length") {
                    content_len = v.trim().parse().unwrap();
                }
            }
        }
        while buf.len() < header_end + 4 + content_len {
            let n = stream.read(&mut tmp).unwrap();
            assert!(n > 0, "unexpected EOF reading request body");
            buf.extend_from_slice(&tmp[..n]);
        }
        String::from_utf8(buf).unwrap()
    }

    #[test]
    fn test_failover_and_forwarding() {
        // Reserve and immediately drop a listener to obtain a guaranteed closed ephemeral port.
        let dead_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let dead_port = dead_listener.local_addr().unwrap().port();
        drop(dead_listener);

        let live_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let live_port = live_listener.local_addr().unwrap().port();
        let (tx, rx) = mpsc::channel();

        let server_handle = thread::spawn(move || {
            // Handle 1st request: GET
            let (mut s1, _) = live_listener.accept().unwrap();
            let req1 = read_http_request_from_stream(&mut s1);
            tx.send(req1).unwrap();
            s1.write_all(
                b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nRetry-After: 5\r\nContent-Length: 2\r\n\r\nok",
            )
            .unwrap();

            // Handle 2nd request: POST
            let (mut s2, _) = live_listener.accept().unwrap();
            let req2 = read_http_request_from_stream(&mut s2);
            tx.send(req2).unwrap();
            s2.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
                .unwrap();
        });

        let upstreams = vec![
            format!("http://127.0.0.1:{}", dead_port),
            format!("http://127.0.0.1:{}", live_port),
        ];

        let client_headers = vec![
            ("Authorization".to_string(), "Bearer secret-tok".to_string()),
            ("Content-Type".to_string(), "application/json".to_string()),
            (
                "X-Arc-Gateway-Token".to_string(),
                "should-be-stripped".to_string(),
            ),
        ];

        // 1. GET request with non-empty body arg (must send empty body)
        let resp_get = forward_with_failover(
            &upstreams,
            "GET",
            "/mcp",
            "?foo=1",
            &client_headers,
            b"ignored-get-body",
            Duration::from_secs(2),
        )
        .unwrap();

        assert_eq!(resp_get.status, 200);
        assert_eq!(resp_get.reason, "OK");
        assert_eq!(resp_get.body, b"ok");
        assert!(resp_get
            .headers
            .iter()
            .any(|(k, v)| k.eq_ignore_ascii_case("content-type") && v == "application/json"));
        assert!(resp_get
            .headers
            .iter()
            .any(|(k, v)| k.eq_ignore_ascii_case("retry-after") && v == "5"));

        let captured_get = rx.recv().unwrap();
        assert!(captured_get.starts_with("GET /mcp?foo=1 HTTP/1.1\r\n"));
        assert!(captured_get.contains("Authorization: Bearer secret-tok\r\n"));
        assert!(!captured_get
            .to_ascii_lowercase()
            .contains("x-arc-gateway-token"));
        assert!(captured_get.ends_with("\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"));

        // 2. POST request forwards body
        let resp_post = forward_with_failover(
            &upstreams,
            "POST",
            "/mcp",
            "",
            &client_headers,
            b"{\"ping\":true}",
            Duration::from_secs(2),
        )
        .unwrap();
        assert_eq!(resp_post.status, 200);
        assert_eq!(resp_post.body, b"ok");

        let captured_post = rx.recv().unwrap();
        assert!(captured_post.starts_with("POST /mcp HTTP/1.1\r\n"));
        assert!(captured_post.ends_with("\r\nContent-Length: 13\r\nConnection: close\r\n\r\n{\"ping\":true}"));

        server_handle.join().unwrap();
    }

    #[test]
    fn test_chunked_response_decoding() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();

        let handle = thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            let _ = read_http_request_from_stream(&mut s);
            s.write_all(
                b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Type: text/plain\r\n\r\n5\r\nhello\r\n0\r\n\r\n",
            )
            .unwrap();
        });

        let upstreams = vec![format!("http://127.0.0.1:{}", port)];
        let resp = forward_with_failover(
            &upstreams,
            "POST",
            "/mcp",
            "",
            &[],
            b"{}",
            Duration::from_secs(2),
        )
        .unwrap();

        assert_eq!(resp.status, 200);
        assert_eq!(resp.body, b"hello");
        assert!(!resp
            .headers
            .iter()
            .any(|(k, _)| k.eq_ignore_ascii_case("transfer-encoding")));

        handle.join().unwrap();
    }

    #[test]
    fn test_per_upstream_auth_isolation() {
        let dead_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let dead_port = dead_listener.local_addr().unwrap().port();
        drop(dead_listener);

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let (tx, rx) = mpsc::channel();

        let handle = thread::spawn(move || {
            for _ in 0..2 {
                let (mut s, _) = listener.accept().unwrap();
                let req = read_http_request_from_stream(&mut s);
                tx.send(req).unwrap();
                s.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
                    .unwrap();
            }
        });

        let dead_url = format!("http://127.0.0.1:{dead_port}");
        let live_url = format!("http://127.0.0.1:{port}");
        let upstreams = vec![dead_url.clone(), live_url.clone()];
        let client_headers = vec![
            (
                "Authorization".to_string(),
                "Bearer leaked-owner-token".to_string(),
            ),
            (
                "X-Arc-Gateway-Token".to_string(),
                "local-gw-token-never-forward".to_string(),
            ),
        ];

        // 1. Failover from dead upstream (credential A) to live isolated upstream (own=true, empty key):
        // must strip both client Authorization and X-Arc-Gateway-Token, and never send credential A!
        let r1 = forward_with_failover_auth(
            &upstreams,
            "POST",
            "/mcp",
            "",
            &client_headers,
            b"{}",
            Duration::from_secs(2),
            |u| {
                if u == dead_url {
                    (Some("Bearer primary-only-secret".to_string()), true)
                } else {
                    (None, true)
                }
            },
        )
        .unwrap();
        assert_eq!(r1.status, 200);
        let req1 = rx.recv().unwrap();
        assert!(
            !req1.to_ascii_lowercase().contains("authorization:"),
            "isolated upstream leaked Authorization header: {req1}"
        );
        assert!(
            !req1.to_ascii_lowercase().contains("x-arc-gateway-token"),
            "upstream leaked X-Arc-Gateway-Token: {req1}"
        );
        assert!(!req1.contains("primary-only-secret"));

        // 2. Failover from dead upstream (credential A) to live keyed upstream (credential B):
        // must send credential B only and strip X-Arc-Gateway-Token
        let r2 = forward_with_failover_auth(
            &upstreams,
            "POST",
            "/mcp",
            "",
            &client_headers,
            b"{}",
            Duration::from_secs(2),
            |u| {
                if u == dead_url {
                    (Some("Bearer primary-only-secret".to_string()), true)
                } else {
                    (Some("Bearer dedicated-peer-secret".to_string()), true)
                }
            },
        )
        .unwrap();
        assert_eq!(r2.status, 200);
        let req2 = rx.recv().unwrap();
        assert!(req2.contains("Authorization: Bearer dedicated-peer-secret\r\n"));
        assert!(!req2.contains("leaked-owner-token"));
        assert!(!req2.contains("primary-only-secret"));
        assert!(!req2.to_ascii_lowercase().contains("x-arc-gateway-token"));

        // 3. Literal cloud metadata link-local IP (169.254.169.254) must be blocked before connect
        let ssrf_err = forward_with_failover(
            &["http://169.254.169.254:80".to_string()],
            "GET",
            "/mcp",
            "",
            &[],
            b"",
            Duration::from_millis(200),
        )
        .unwrap_err();
        assert!(
            ssrf_err.contains("disallowed address"),
            "expected SSRF rejection for 169.254.169.254, got: {ssrf_err}"
        );

        handle.join().unwrap();
    }
}
