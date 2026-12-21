#![forbid(unsafe_code)]

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if let Err(err) = archer::donut_daemon::run_donut_cli(&args) {
        eprintln!("donut-browser-daemon error: {err}");
        std::process::exit(1);
    }
}
