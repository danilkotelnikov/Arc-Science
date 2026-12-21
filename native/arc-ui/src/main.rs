use std::net::TcpListener;
use std::process;

use arc_runtime::session::default_arc_home;
use arc_ui::desktop_shell::launch_desktop_window;
use arc_ui::server;

const DEFAULT_PORT: u16 = 7425;

fn print_usage_and_exit() -> ! {
    eprintln!(
        "Usage:\n  arc-ui version\n  arc-ui serve [--port N]\n  arc-ui desktop [--port N]"
    );
    process::exit(2);
}

fn parse_port(args: &[String]) -> Result<u16, ()> {
    match args.len() {
        0 => Ok(DEFAULT_PORT),
        2 if args[0] == "--port" => args[1].parse::<u16>().map_err(|_| ()),
        1 if args[0].starts_with("--port=") => args[0]["--port=".len()..]
            .parse::<u16>()
            .map_err(|_| ()),
        _ => Err(()),
    }
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.is_empty() {
        print_usage_and_exit();
    }

    match args[0].as_str() {
        "version" | "--version" => {
            if args.len() != 1 {
                print_usage_and_exit();
            }
            println!("arc-ui {}", env!("CARGO_PKG_VERSION"));
        }
        "serve" => {
            let Ok(port) = parse_port(&args[1..]) else {
                print_usage_and_exit();
            };
            if let Err(err) = server::serve(port) {
                eprintln!("arc-ui serve error: {}", err);
                process::exit(1);
            }
        }
        "desktop" => {
            let Ok(port) = parse_port(&args[1..]) else {
                print_usage_and_exit();
            };
            let addr = format!("127.0.0.1:{}", port);
            let listener = match TcpListener::bind(&addr) {
                Ok(l) => l,
                Err(err) => {
                    eprintln!("arc-ui desktop bind error ({addr}): {err}");
                    process::exit(1);
                }
            };
            let bound = match listener.local_addr() {
                Ok(a) => a,
                Err(err) => {
                    eprintln!("arc-ui desktop local_addr error: {err}");
                    process::exit(1);
                }
            };
            let url = format!("http://{}/?skip_intro=1", bound);
            match launch_desktop_window(&url, &default_arc_home()) {
                Ok(pid) => println!("arc-ui desktop window launched (pid {pid}) on {url}"),
                Err(err) => eprintln!("arc-ui desktop window warning ({err}); serving on {url}"),
            }
            if let Err(err) = server::serve_on(listener) {
                eprintln!("arc-ui desktop serve error: {}", err);
                process::exit(1);
            }
        }
        _ => print_usage_and_exit(),
    }
}
