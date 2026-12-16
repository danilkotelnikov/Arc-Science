use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};

use crate::mermaid;
use crate::views;

const MAX_REQUEST_BYTES: usize = 16 * 1024;

pub fn percent_decode(input: &str) -> Result<String, String> {
    let bytes = input.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' => {
                if i + 2 >= bytes.len() {
                    return Err("incomplete percent-encoding escape".to_string());
                }
                let hex_str = std::str::from_utf8(&bytes[i + 1..i + 3])
                    .map_err(|_| "invalid utf-8 in percent escape".to_string())?;
                let val = u8::from_str_radix(hex_str, 16)
                    .map_err(|_| format!("invalid hex escape: %{}", hex_str))?;
                out.push(val);
                i += 3;
            }
            other => {
                out.push(other);
                i += 1;
            }
        }
    }
    String::from_utf8(out).map_err(|e| e.to_string())
}

fn extract_query_param<'a>(query: &'a str, key: &str) -> Option<&'a str> {
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        if let Some((k, v)) = pair.split_once('=') {
            if k == key {
                return Some(v);
            }
        } else if pair == key {
            return Some("");
        }
    }
    None
}

fn write_response(stream: &mut TcpStream, status: &str, content_type: &str, body: &[u8]) {
    let header = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {len}\r\nConnection: close\r\n\r\n",
        status = status,
        content_type = content_type,
        len = body.len()
    );
    let _ = stream.write_all(header.as_bytes());
    let _ = stream.write_all(body);
    let _ = stream.flush();
}

pub fn handle_connection(stream: &mut TcpStream, _port: u16) {
    let mut buf = [0u8; MAX_REQUEST_BYTES];
    let mut total = 0usize;
    while total < buf.len() {
        match stream.read(&mut buf[total..]) {
            Ok(0) => break,
            Ok(n) => {
                total += n;
                if buf[..total].windows(4).any(|w| w == b"\r\n\r\n") {
                    break;
                }
            }
            Err(_) => return,
        }
    }

    if total == 0 {
        return;
    }

    let req_text = String::from_utf8_lossy(&buf[..total]);
    let first_line = req_text.lines().next().unwrap_or("");
    let mut parts = first_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let raw_target = parts.next().unwrap_or("/");

    if method != "GET" {
        write_response(
            stream,
            "404 Not Found",
            "text/plain; charset=utf-8",
            b"Not Found",
        );
        return;
    }

    let (path, query) = match raw_target.split_once('?') {
        Some((p, q)) => (p, Some(q)),
        None => (raw_target, None),
    };

    match path {
        "/" => {
            let html = views::render_shell();
            write_response(
                stream,
                "200 OK",
                "text/html; charset=utf-8",
                html.as_bytes(),
            );
        }
        "/api/status" => {
            let payload = serde_json::json!({
                "ok": true,
                "name": "arc-ui",
                "version": env!("CARGO_PKG_VERSION"),
                "views": 6,
                "introMs": 7400
            });
            let body = payload.to_string();
            write_response(
                stream,
                "200 OK",
                "application/json; charset=utf-8",
                body.as_bytes(),
            );
        }
        "/api/mermaid" => {
            let encoded_src = query.and_then(|q| extract_query_param(q, "src"));
            let Some(raw_src) = encoded_src else {
                write_response(
                    stream,
                    "400 Bad Request",
                    "text/plain; charset=utf-8",
                    b"Missing src query parameter",
                );
                return;
            };
            let decoded = match percent_decode(raw_src) {
                Ok(s) => s,
                Err(err) => {
                    write_response(
                        stream,
                        "400 Bad Request",
                        "text/plain; charset=utf-8",
                        err.as_bytes(),
                    );
                    return;
                }
            };
            match mermaid::render_svg(&decoded) {
                Ok(svg) => {
                    write_response(
                        stream,
                        "200 OK",
                        "image/svg+xml; charset=utf-8",
                        svg.as_bytes(),
                    );
                }
                Err(err) => {
                    write_response(
                        stream,
                        "400 Bad Request",
                        "text/plain; charset=utf-8",
                        err.as_bytes(),
                    );
                }
            }
        }
        _ => {
            write_response(
                stream,
                "404 Not Found",
                "text/plain; charset=utf-8",
                b"Not Found",
            );
        }
    }
}

pub fn serve_on(listener: TcpListener) -> Result<(), String> {
    let local_port = listener.local_addr().map(|a| a.port()).unwrap_or(0);
    for conn in listener.incoming() {
        match conn {
            Ok(mut stream) => handle_connection(&mut stream, local_port),
            Err(err) => return Err(format!("accept error: {}", err)),
        }
    }
    Ok(())
}

pub fn serve(port: u16) -> Result<(), String> {
    let addr = format!("127.0.0.1:{}", port);
    let listener = TcpListener::bind(&addr)
        .map_err(|e| format!("failed to bind {}: {}", addr, e))?;
    let bound = listener
        .local_addr()
        .map_err(|e| format!("failed to read local_addr: {}", e))?;
    if port == 0 {
        println!("arc-ui listening on http://{}", bound);
    }
    serve_on(listener)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::thread;

    fn send_raw_http(port: u16, raw_req: &str) -> String {
        let mut stream = TcpStream::connect(format!("127.0.0.1:{}", port))
            .expect("connect to test server");
        stream
            .write_all(raw_req.as_bytes())
            .expect("write raw request");
        let mut resp = String::new();
        stream.read_to_string(&mut resp).expect("read response");
        resp
    }

    #[test]
    fn serves_shell_status_and_mermaid_endpoints() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind ephemeral port");
        let port = listener.local_addr().expect("local addr").port();
        thread::spawn(move || {
            let _ = serve_on(listener);
        });

        let root_resp = send_raw_http(port, "GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
        assert!(root_resp.starts_with("HTTP/1.1 200 OK"));
        assert!(root_resp.contains("<!doctype html>"));

        let status_resp = send_raw_http(port, "GET /api/status HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
        assert!(status_resp.starts_with("HTTP/1.1 200 OK"));
        assert!(status_resp.contains("\"ok\":true"));
        assert!(status_resp.contains("\"name\":\"arc-ui\""));
        assert!(status_resp.contains(&format!("\"version\":\"{}\"", env!("CARGO_PKG_VERSION"))));
        assert!(status_resp.contains("\"views\":6"));
        assert!(status_resp.contains("\"introMs\":7400"));

        let mermaid_resp = send_raw_http(
            port,
            "GET /api/mermaid?src=A%5BStart%5D%20--%3E%20B%5BCheck%5D HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
        );
        assert!(mermaid_resp.starts_with("HTTP/1.1 200 OK"));
        assert!(mermaid_resp.contains("<svg"));
        assert!(mermaid_resp.contains("Start"));
        assert!(mermaid_resp.contains("Check"));

        let bad_resp = send_raw_http(port, "GET /api/mermaid?src=bad%20syntax HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
        assert!(bad_resp.starts_with("HTTP/1.1 400 Bad Request"));
    }
}