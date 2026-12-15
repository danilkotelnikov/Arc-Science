#![forbid(unsafe_code)]

use std::io::{Read, Write};
use std::net::{IpAddr, TcpStream, ToSocketAddrs};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use rustls::pki_types::ServerName;
use rustls::{ClientConfig, ClientConnection, RootCertStore, StreamOwned};

pub trait Stream: Read + Write {}

impl<T: Read + Write> Stream for T {}

fn parse_server_name(host: &str) -> Result<ServerName<'static>, String> {
    if host.is_empty() {
        return Err("TLS host must not be empty".to_string());
    }
    if host
        .bytes()
        .any(|b| b.is_ascii_whitespace() || b.is_ascii_control())
        || host.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err("TLS host must not contain whitespace or control characters".to_string());
    }
    if host.contains('[') || host.contains(']') {
        return Err("TLS host must not contain '[' or ']' brackets".to_string());
    }
    ServerName::try_from(host.to_string())
        .map_err(|e| format!("invalid TLS server name '{host}': {e}"))
}

pub fn validate_host(host: &str) -> Result<(), String> {
    parse_server_name(host).map(|_| ())
}

fn shared_config() -> Arc<ClientConfig> {
    static CONFIG: OnceLock<Arc<ClientConfig>> = OnceLock::new();
    CONFIG
        .get_or_init(|| {
            let mut roots = RootCertStore::empty();
            roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
            Arc::new(
                ClientConfig::builder()
                    .with_root_certificates(roots)
                    .with_no_client_auth(),
            )
        })
        .clone()
}

fn ip_allowed(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            !(v4.is_loopback()
                || v4.is_unspecified()
                || v4.is_link_local()
                || v4.is_multicast()
                || v4.is_private())
        }
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return ip_allowed(IpAddr::V4(v4));
            }
            !(v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_unique_local()
                || v6.is_unicast_link_local()
                || v6.is_multicast())
        }
    }
}

pub fn connect_tls(host: &str, port: u16, timeout: Duration) -> Result<Box<dyn Stream>, String> {
    let server_name = parse_server_name(host)?;
    if timeout.is_zero() {
        return Err("TLS connect timeout must be greater than zero".to_string());
    }
    let started = Instant::now();
    let deadline = started + timeout;

    let addrs = (host, port)
        .to_socket_addrs()
        .map_err(|e| format!("DNS resolution failed for {host}:{port}: {e}"))?;

    let literal_ip = host.parse::<IpAddr>().is_ok();
    let mut connected_tcp: Option<TcpStream> = None;
    let mut last_err: Option<String> = None;

    for addr in addrs {
        if !literal_ip && !ip_allowed(addr.ip()) {
            last_err = Some(format!(
                "upstream resolved to disallowed address {}",
                addr.ip()
            ));
            continue;
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(format!("TLS connect timed out for {host}:{port}"));
        }
        match TcpStream::connect_timeout(&addr, remaining) {
            Ok(stream) => {
                connected_tcp = Some(stream);
                break;
            }
            Err(e) => {
                last_err = Some(format!("TCP connect failed for {host}:{port}: {e}"));
            }
        }
    }

    let mut tcp = match connected_tcp {
        Some(stream) => stream,
        None => {
            return Err(last_err.unwrap_or_else(|| {
                format!("no socket addresses resolved for {host}:{port}")
            }));
        }
    };

    tcp.set_read_timeout(Some(timeout))
        .map_err(|e| format!("failed to set TCP read timeout: {e}"))?;
    tcp.set_write_timeout(Some(timeout))
        .map_err(|e| format!("failed to set TCP write timeout: {e}"))?;

    let mut conn = ClientConnection::new(shared_config(), server_name)
        .map_err(|e| format!("TLS client initialization failed for {host}: {e}"))?;

    while conn.is_handshaking() {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(format!("TLS handshake timed out for {host}:{port}"));
        }
        let _ = tcp.set_read_timeout(Some(remaining));
        let _ = tcp.set_write_timeout(Some(remaining));
        conn.complete_io(&mut tcp)
            .map_err(|e| format!("TLS handshake failed for {host}:{port}: {e}"))?;
    }

    let _ = tcp.set_read_timeout(Some(timeout));
    let _ = tcp.set_write_timeout(Some(timeout));

    let stream = StreamOwned::new(conn, tcp);
    Ok(Box::new(stream))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_host_accepts_dns_and_ip_literals() {
        assert!(validate_host("example.com").is_ok());
        assert!(validate_host("127.0.0.1").is_ok());
        assert!(validate_host("::1").is_ok());
    }

    #[test]
    fn connect_tls_rejects_invalid_hosts_before_network() {
        let invalid_hosts = [
            "",
            " ",
            "example .com",
            "example.com\t",
            "example.com\n",
            "example.com\r",
            "example.com\0",
            "[::1]",
            "[example.com]",
            "example.com:443",
            "bad..host",
        ];

        for host in invalid_hosts {
            assert!(
                validate_host(host).is_err(),
                "expected validate_host to reject {host:?}"
            );
            let err = match connect_tls(host, 443, Duration::from_millis(1)) {
                Ok(_) => panic!("expected connect_tls to reject {host:?}"),
                Err(e) => e,
            };
            assert!(
                err.contains("TLS host") || err.contains("invalid TLS server name"),
                "expected pre-network validation error for {host:?}, got: {err}"
            );
        }

        let zero_timeout = match connect_tls("example.com", 443, Duration::ZERO) {
            Ok(_) => panic!("expected zero timeout to fail"),
            Err(err) => err,
        };
        assert!(zero_timeout.contains("timeout"));
    }
}
