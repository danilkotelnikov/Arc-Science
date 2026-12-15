mod cache;
mod cammut;
mod config;
mod guard;
mod retry;
mod server;
mod settings;
mod sigs;
mod tls;
mod vertex;

use std::env;
use std::process;

fn print_usage() {
    eprintln!("Usage: arc-gateway-rs <version|serve>");
}

fn main() {
    let mut args = env::args().skip(1);
    let Some(cmd) = args.next() else {
        print_usage();
        process::exit(2);
    };

    match cmd.as_str() {
        "version" => {
            println!("arc-gateway-rs 0.7.0");
        }
        "serve" => {
            let home_dir = match config::home() {
                Ok(home) => home,
                Err(err) => {
                    eprintln!("arc-gateway-rs error: {}", err);
                    process::exit(2);
                }
            };
            let cfg = config::load_config(&home_dir);
            if let Err(err) = server::serve(cfg, home_dir) {
                eprintln!("arc-gateway-rs error: {}", err);
                process::exit(1);
            }
        }
        _ => {
            print_usage();
            process::exit(2);
        }
    }
}