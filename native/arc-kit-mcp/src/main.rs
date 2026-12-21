#![forbid(unsafe_code)]

use std::io::{self, BufRead, BufReader, BufWriter, Write};
use std::process::ExitCode;

use arc_kit_mcp::{ArcKitServer, MAX_RPC_LINE_BYTES};

enum Frame {
    Eof,
    Line(Vec<u8>),
    Overflow,
}

fn read_frame<R: BufRead>(reader: &mut R, max: usize) -> io::Result<Frame> {
    let mut out = Vec::new();
    let mut overflow = false;
    loop {
        let buf = reader.fill_buf()?;
        if buf.is_empty() {
            if out.is_empty() && !overflow {
                return Ok(Frame::Eof);
            }
            break;
        }
        if let Some(pos) = buf.iter().position(|&byte| byte == b'\n') {
            if !overflow {
                if out.len() + pos > max {
                    overflow = true;
                    out.clear();
                } else {
                    out.extend_from_slice(&buf[..pos]);
                }
            }
            reader.consume(pos + 1);
            break;
        }
        if !overflow {
            if out.len() + buf.len() > max {
                overflow = true;
                out.clear();
            } else {
                out.extend_from_slice(buf);
            }
        }
        let used = buf.len();
        reader.consume(used);
    }
    if overflow {
        Ok(Frame::Overflow)
    } else {
        Ok(Frame::Line(out))
    }
}

fn parse_error_line(message: &str) -> String {
    serde_json::json!({
        "jsonrpc": "2.0",
        "id": null,
        "error": { "code": -32700, "message": message }
    })
    .to_string()
}

fn write_response<W: Write>(writer: &mut W, response: &str) -> bool {
    writeln!(writer, "{response}").is_ok() && writer.flush().is_ok()
}

fn main() -> ExitCode {
    if let Some(arg) = std::env::args().nth(1) {
        if arg == "version" || arg == "--version" {
            println!("arc-kit-mcp {}", arc_kit_mcp::SERVER_VERSION);
            return ExitCode::SUCCESS;
        }
    }
    let server = ArcKitServer::new();
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut reader = BufReader::new(stdin.lock());
    let mut writer = BufWriter::new(stdout.lock());

    loop {
        match read_frame(&mut reader, MAX_RPC_LINE_BYTES) {
            Ok(Frame::Eof) => break,
            Ok(Frame::Overflow) => {
                let response = parse_error_line("Request line exceeds maximum size");
                if !write_response(&mut writer, &response) {
                    return ExitCode::FAILURE;
                }
            }
            Ok(Frame::Line(mut bytes)) => {
                if bytes.last() == Some(&b'\r') {
                    bytes.pop();
                }
                if bytes.iter().all(|byte| byte.is_ascii_whitespace()) {
                    continue;
                }
                match std::str::from_utf8(&bytes) {
                    Ok(line) => {
                        if let Some(response) = server.handle_line(line) {
                            if !write_response(&mut writer, &response) {
                                return ExitCode::FAILURE;
                            }
                        }
                    }
                    Err(_) => {
                        let response = parse_error_line("Request line is not valid UTF-8");
                        if !write_response(&mut writer, &response) {
                            return ExitCode::FAILURE;
                        }
                    }
                }
            }
            Err(_) => return ExitCode::FAILURE,
        }
    }
    ExitCode::SUCCESS
}
