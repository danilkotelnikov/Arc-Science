#![forbid(unsafe_code)]

use archer::{mcp, policy, server, toolpacks, vision, VERSION};
use std::io::{self, BufRead, Write};

fn usage() {
    eprintln!("usage: archer [version|status|tools|models|policy|server|mcp]");
}

fn main() {
    let mut args = std::env::args().skip(1);
    let cmd = args.next().unwrap_or_else(|| "status".to_string());
    match cmd.as_str() {
        "version" => println!("archer {}", VERSION),
        "status" => println!("{}", serde_json::to_string_pretty(&server::status()).unwrap_or_default()),
        "tools" => println!("{}", serde_json::to_string_pretty(&toolpacks::summary()).unwrap_or_default()),
        "models" => println!("{}", serde_json::to_string_pretty(&vision::models_json()).unwrap_or_default()),
        "policy" => println!("{}", serde_json::to_string_pretty(&policy::Permissions::default().to_json()).unwrap_or_default()),
        "server" => {
            let stdin = io::stdin();
            let mut stdout = io::stdout().lock();
            for line in stdin.lock().lines() {
                let Ok(line) = line else { break };
                if line.trim().is_empty() {
                    continue;
                }
                match serde_json::from_str::<serde_json::Value>(&line) {
                    Ok(message) => {
                        let response = server::handle_command(&message);
                        let _ = writeln!(stdout, "{}", response);
                        let _ = stdout.flush();
                    }
                    Err(err) => {
                        let response = serde_json::json!({
                            "jsonrpc": "2.0",
                            "id": null,
                            "error": { "code": -32700, "message": format!("parse error: {err}") }
                        });
                        let _ = writeln!(stdout, "{}", response);
                        let _ = stdout.flush();
                    }
                }
            }
        }
        "mcp" => {
            if let Err(err) = mcp::serve_stdio() {
                eprintln!("archer mcp error: {err}");
                std::process::exit(1);
            }
        }
        _ => {
            usage();
            std::process::exit(2);
        }
    }
}
