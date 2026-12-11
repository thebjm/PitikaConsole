//! The RDP module slot.
//!
//! RDP plugs into PitikaEngine through [`RdpBackend`]. Phase E3 adds an IronRDP-based backend
//! (the Microsoft RDP protocol as a library, MIT/Apache-2.0); phase E6 adds PitikaRDP, written in
//! house from Microsoft's published specifications. Both implement this trait, so the rest of the
//! engine (display protocol, input, clipboard, recording) does not change when the backend does.
//! Until a backend is compiled in, RDP sessions fail with a clear message and PitikaConsole keeps
//! using the Classic engine for RDP.

use crate::config::StartConfig;
use crate::output::Output;
use crate::session::{Inbox, Outcome, SessionError};
use pitika_protocol::Message;

/// What an RDP backend must provide. Screen updates go out as display messages
/// (`SIZE`, `RECT_*`, `CURSOR`, `FRAME_END`); input arrives as `KEY`/`MOUSE`/`RESIZE`/`CLIPBOARD`.
#[allow(dead_code)] // Implemented by the E3/E6 backends.
pub trait RdpBackend: Send {
    /// Short name shown in `--capabilities`, e.g. "ironrdp" or "pitikardp".
    fn name(&self) -> &'static str;

    /// Connect (TLS, NLA, capability exchange) using the credentials in `config`, then report the
    /// desktop size through `out`. Returns when the session is up.
    fn connect(&mut self, config: &StartConfig, out: &Output) -> Result<(), SessionError>;

    /// Handle one browser message (keyboard by scancode, mouse, resize, clipboard).
    fn input(&mut self, message: &Message, out: &Output) -> Result<(), SessionError>;

    /// Pump server traffic until it would block or `budget` updates were sent; returns false when
    /// the server ended the session.
    fn poll(&mut self, out: &Output, budget: usize) -> Result<bool, SessionError>;

    /// Clean disconnect.
    fn disconnect(&mut self);
}

/// The backend compiled into this build, if any.
pub fn backend() -> Option<Box<dyn RdpBackend>> {
    None
}

pub fn backend_name() -> Option<&'static str> {
    backend().map(|b| b.name())
}

pub fn run(config: &StartConfig, out: &Output, inbox: &Inbox) -> Outcome {
    let Some(mut backend) = backend() else {
        return Err(SessionError::new(
            "rdp_unavailable",
            "RDP is not available in PitikaEngine yet. Set the connection's Engine to Classic.",
        ));
    };
    backend.connect(config, out)?;
    loop {
        match inbox.recv_timeout(std::time::Duration::from_millis(5)) {
            Ok(Message::Stop) | Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                backend.disconnect();
                return Ok("closed".into());
            }
            Ok(message) => backend.input(&message, out)?,
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
        }
        if !backend.poll(out, 64)? {
            return Ok("The computer ended the session.".into());
        }
    }
}
