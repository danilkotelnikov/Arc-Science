mod cache;
mod cammut;
mod config;
mod guard;
mod health;
mod retry;
#[allow(dead_code)]
mod roam_relay;
mod server;
mod settings;
mod sigs;
mod tls;
mod vertex;

use std::env;
use std::net::TcpListener;
use std::process::{self, Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

const KEEPER_PORT: u16 = 7423;

fn print_usage() {
    eprintln!("Usage: arc-gateway-rs <version|serve|run>");
}

/// Supervise `serve` while holding loopback keeper port `127.0.0.1:7423`
/// so `arc-gateway-watch.ps1` and desktop launchers prevent duplicate keepers.
fn run_keeper() -> ! {
    let keeper_addr = format!("127.0.0.1:{KEEPER_PORT}");
    let Ok(_keeper_lock) = TcpListener::bind(&keeper_addr) else {
        // Another keeper already holds 127.0.0.1:7423.
        process::exit(0);
    };
    let exe = match env::current_exe() {
        Ok(p) => p,
        Err(err) => {
            eprintln!("gateway keeper error resolving current_exe: {err}");
            process::exit(1);
        }
    };
    let mut backoff_ms: u64 = 500;
    loop {
        let started = Instant::now();
        let mut cmd = Command::new(&exe);
        cmd.arg("serve")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        match cmd.status() {
            Ok(_) => {
                if started.elapsed() >= Duration::from_secs(30) {
                    backoff_ms = 500;
                } else {
                    backoff_ms = (backoff_ms * 2).min(15_000);
                }
            }
            Err(_) => {
                backoff_ms = (backoff_ms * 2).min(15_000);
            }
        }
        thread::sleep(Duration::from_millis(backoff_ms));
    }
}

fn main() {
    let mut args = env::args().skip(1);
    let Some(cmd) = args.next() else {
        print_usage();
        process::exit(2);
    };

    match cmd.as_str() {
        "version" | "--version" => {
            println!("arc-gateway-rs 1.0.0");
        }
        "run" => {
            run_keeper();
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