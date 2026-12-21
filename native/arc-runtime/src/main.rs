use std::env;
use std::process;

use arc_runtime::*;
use serde_json::{json, Value};

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();

    match args.as_slice() {
        [cmd] if cmd == "version" || cmd == "--version" => {
            println!("arc-runtime {}", VERSION);
        }
        [cmd, flag] if cmd == "bench" && flag == "--self-test" => {
            let report = bench::self_test_report();
            print_json(&report.to_json_value());
        }
        [cmd] if cmd == "acp" => {
            if let Err(err) = acp::serve_stdio() {
                eprintln!("acp error: {}", err);
                process::exit(1);
            }
        }
        [cmd] if cmd == "slash" => {
            let items: Vec<Value> = slash::slash_command_specs()
                .iter()
                .map(|s| {
                    json!({
                        "name": s.name,
                        "command": format!("/{}", s.name),
                        "description": s.description,
                    })
                })
                .collect();
            print_json(&json!({ "ok": true, "count": items.len(), "commands": items }));
        }
        [cmd, sub] if cmd == "mcp" && sub == "tools" => {
            let dispatcher = mcp_dispatch::McpDispatcher::default();
            match dispatcher.list_tools() {
                Ok(res) => print_json(&res),
                Err(err) => {
                    eprintln!("mcp error: {}", err);
                    process::exit(1);
                }
            }
        }
        [cmd, sub, name, raw_args] if cmd == "mcp" && sub == "call" => {
            let dispatcher = mcp_dispatch::McpDispatcher::default();
            let parsed_args = serde_json::from_str::<Value>(raw_args).unwrap_or_else(|_| json!({}));
            match dispatcher.call_tool(name, parsed_args) {
                Ok(res) => print_json(&res),
                Err(err) => {
                    eprintln!("mcp call error: {}", err);
                    process::exit(1);
                }
            }
        }
        [cmd, sub] if cmd == "session" && sub == "list" => {
            let engine = session::SessionEngine::default();
            print_json(&json!({ "ok": true, "sessions": engine.list_sessions() }));
        }
        [cmd, sub, rest @ ..] if cmd == "session" && sub == "run" && !rest.is_empty() => {
            let engine = session::SessionEngine::default();
            let prompt = rest.join(" ");
            let created = match engine.create_session("muse-wonder-full-1.0", "CLI Session") {
                Ok(c) => c,
                Err(err) => {
                    eprintln!("session create error: {}", err);
                    process::exit(1);
                }
            };
            let sid = created["sessionId"].as_str().unwrap_or("arc-session-1");
            let upstream = env::var("ARC_UPSTREAM_URL").ok();
            let cred = env::var("ARC_UPSTREAM_KEY").ok();
            match engine.execute_prompt(sid, &prompt, upstream.as_deref(), cred.as_deref()) {
                Ok(out) => print_json(&out),
                Err(err) => {
                    eprintln!("session prompt error: {}", err);
                    process::exit(1);
                }
            }
        }
        _ => {
            eprintln!(
                "usage: arc-runtime <version | bench --self-test | acp | slash | mcp tools | mcp call <name> <json> | session list | session run <prompt>>"
            );
            process::exit(2);
        }
    }
}

fn print_json(val: &Value) {
    match serde_json::to_string_pretty(val) {
        Ok(out) => println!("{}", out),
        Err(err) => {
            eprintln!("serialization error: {}", err);
            process::exit(1);
        }
    }
}
