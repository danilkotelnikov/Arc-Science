use std::env;
use std::process;

use arc_runtime::*;

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();

    match args.as_slice() {
        [cmd] if cmd == "version" => {
            println!("arc-runtime {}", VERSION);
        }
        [cmd, flag] if cmd == "bench" && flag == "--self-test" => {
            let report = bench::self_test_report();
            match serde_json::to_string_pretty(&report.to_json_value()) {
                Ok(out) => println!("{}", out),
                Err(err) => {
                    eprintln!("serialization error: {}", err);
                    process::exit(1);
                }
            }
        }
        [cmd] if cmd == "acp" => {
            if let Err(err) = acp::serve_stdio() {
                eprintln!("acp error: {}", err);
                process::exit(1);
            }
        }
        _ => {
            eprintln!("usage: arc-runtime <version | bench --self-test | acp>");
            process::exit(2);
        }
    }
}