//! `pitika-engine`: PitikaConsole's own remote-display engine.
//!
//! One process serves one session. The PitikaConsole server starts it with `session`, sends a
//! `START` message on stdin (length-prefixed frames, see `pitika-protocol`) and relays messages
//! between this process and the browser. Secrets only ever arrive inside `START` on stdin: never
//! on the command line or in the environment, and they are never written to stdout/stderr.
//!
//! Copyright 2026 Bhaskar J Mudoi. Licensed under the Apache License, Version 2.0.

#![forbid(unsafe_code)]

mod config;
mod demo;
mod image;
mod output;
mod rdp;
mod session;
mod telnet;
mod vnc;

use std::process::ExitCode;

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// Session protocols this build can serve. `demo` is the built-in test display.
pub const PROTOCOLS: &[&str] = &["demo", "telnet", "vnc", "rdp"];
/// Optional abilities (E4) the server may use: compressed screen updates, the RDP shared drive,
/// image clipboard and RDP sound.
pub const FEATURES: &[&str] = &["rectZlib", "rdpDrive", "imageClipboard", "rdpAudio"];

fn usage() -> ExitCode {
    eprintln!("usage: pitika-engine session | --version | --capabilities");
    ExitCode::from(2)
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("--version") | Some("-V") => {
            println!(
                "pitika-engine {VERSION} (protocol {})",
                pitika_protocol::PROTOCOL_VERSION
            );
            ExitCode::SUCCESS
        }
        Some("--capabilities") => {
            let caps = serde_json::json!({
                "name": "PitikaEngine",
                "version": VERSION,
                "protocol": pitika_protocol::PROTOCOL_VERSION,
                "protocols": PROTOCOLS,
                "rdpBackend": rdp::backend_name(),
                "features": FEATURES,
            });
            println!("{caps}");
            ExitCode::SUCCESS
        }
        Some("session") if args.len() == 1 => session::run_stdio(),
        _ => usage(),
    }
}
