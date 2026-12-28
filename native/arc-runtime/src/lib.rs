#![deny(unsafe_code)]

pub mod acp;
pub mod adapters;
pub mod bench;
pub mod crew;
pub mod gates;
pub mod mcp_dispatch;
pub mod roam;
pub mod sandbox;
pub mod session;
pub mod slash;
pub mod updater;

pub const VERSION: &str = "1.0.0";
