pub mod browser;
pub mod desktop;
pub mod donut_daemon;
pub mod policy;
pub mod research;
pub mod scheduler;
pub mod server;
pub mod toolpacks;
pub mod vision;
pub mod vision_client;

pub const VERSION: &str = env!("CARGO_PKG_VERSION");
