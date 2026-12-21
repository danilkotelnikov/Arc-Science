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

pub fn server_name_for_host(host: &str) -> Result<ServerName<'static>, String> {
    parse_server_name(host)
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

pub(crate) fn ip_allowed(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            let is_zero_net = o[0] == 0;
            let is_cgnat = o[0] == 100 && (o[1] & 0xc0) == 64;
            let is_benchmark = o[0] == 198 && (o[1] & 0xfe) == 18;
            let is_doc = (o[0] == 192 && o[1] == 0 && o[2] == 2)
                || (o[0] == 198 && o[1] == 51 && o[2] == 100)
                || (o[0] == 203 && o[1] == 113);
            let is_reserved = o[0] >= 240;
            !(v4.is_loopback()
                || v4.is_unspecified()
                || v4.is_link_local()
                || v4.is_multicast()
                || v4.is_private()
                || is_zero_net
                || is_cgnat
                || is_benchmark
                || is_doc
                || is_reserved)
        }
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return ip_allowed(IpAddr::V4(v4));
            }
            let segs = v6.segments();
            // IPv4-compatible ::w.x.y.z or NAT64 64:ff9b::/96 or 64:ff9b:1::/48
            if segs[..6] == [0; 6]
                || segs[..6] == [0x0064, 0xff9b, 0, 0, 0, 0]
                || segs[..3] == [0x0064, 0xff9b, 0x0001]
            {
                let v4 = std::net::Ipv4Addr::new(
                    (segs[6] >> 8) as u8,
                    (segs[6] & 0xff) as u8,
                    (segs[7] >> 8) as u8,
                    (segs[7] & 0xff) as u8,
                );
                return ip_allowed(IpAddr::V4(v4));
            }
            // 6to4 2002::/16 embeds IPv4 in segments 1..=2
            if segs[0] == 0x2002 {
                let v4 = std::net::Ipv4Addr::new(
                    (segs[1] >> 8) as u8,
                    (segs[1] & 0xff) as u8,
                    (segs[2] >> 8) as u8,
                    (segs[2] & 0xff) as u8,
                );
                return ip_allowed(IpAddr::V4(v4));
            }
            // Teredo 2001:0000::/32 and documentation 2001:db8::/32
            if segs[0] == 0x2001 && (segs[1] == 0x0000 || segs[1] == 0x0db8) {
                return false;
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

    let allow_local = host.parse::<IpAddr>().is_ok() || host.eq_ignore_ascii_case("localhost");
    let mut connected_tcp: Option<TcpStream> = None;
    let mut last_err: Option<String> = None;

    for addr in addrs {
        if !allow_local && !ip_allowed(addr.ip()) {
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
    use std::net::Ipv4Addr;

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

        // DNS-rebinding SSRF ranges (0.0.0.0/8, CGNAT, NAT64, 6to4, Teredo) must be rejected
        for blocked in [
            IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)),
            IpAddr::V4(Ipv4Addr::new(0, 1, 2, 3)),
            IpAddr::V4(Ipv4Addr::new(100, 64, 0, 1)),
            IpAddr::V4(Ipv4Addr::new(169, 254, 169, 254)),
            IpAddr::V4(Ipv4Addr::new(198, 18, 0, 1)),
            "::1".parse().unwrap(),
            "::ffff:127.0.0.1".parse().unwrap(),
            "64:ff9b::7f00:1".parse().unwrap(),
            "2002:7f00:1::1".parse().unwrap(),
            "2001:0::1".parse().unwrap(),
        ] {
            assert!(!ip_allowed(blocked), "expected ip_allowed to block {blocked}");
        }
        assert!(ip_allowed(IpAddr::V4(Ipv4Addr::new(1, 1, 1, 1))));
    }
}
