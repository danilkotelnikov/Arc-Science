pub mod browser;
pub mod cdp;
pub mod desktop;
pub mod donut_daemon;
pub mod mcp;
pub mod policy;
pub mod research;
pub mod scheduler;
pub mod server;
pub mod skydive;
pub mod toolpacks;
pub mod vision;
pub mod vision_client;

pub const VERSION: &str = env!("CARGO_PKG_VERSION");
