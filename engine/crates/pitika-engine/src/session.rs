//! One session over stdin/stdout: read `START`, run the protocol module, report how it ended.

use crate::config::StartConfig;
use crate::output::Output;
use crate::{demo, rdp, telnet, vnc};
use pitika_protocol::{read_frame, Message};
use std::io;
use std::process::ExitCode;
use std::sync::mpsc::{self, Receiver};
use std::thread;

/// Messages from the server (browser input, already filtered, plus `STOP`).
pub type Inbox = Receiver<Message>;

/// How a session failed. `code` is a stable machine name; `message` is shown to the user and
/// must never contain secrets.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionError {
    pub code: &'static str,
    pub message: String,
}

impl SessionError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        SessionError {
            code,
            message: message.into(),
        }
    }
}

/// What a protocol module returns: the reason it ended normally, or why it failed.
pub type Outcome = Result<String, SessionError>;

/// Run the protocol named in `config` until it ends.
pub fn serve(config: StartConfig, out: Output, inbox: Inbox) -> Outcome {
    match config.protocol.as_str() {
        "demo" => demo::run(&config, &out, &inbox),
        "rdp" => rdp::run(&config, &out, &inbox),
        "telnet" => telnet::run(&config, &out, &inbox),
        "vnc" => vnc::run(&config, &out, &inbox),
        other => Err(SessionError::new(
            "unsupported_protocol",
            format!("PitikaEngine cannot open {other} sessions yet."),
        )),
    }
}

/// Send the final `BYE` or `ERROR`.
pub fn finish(out: &Output, outcome: &Outcome) -> io::Result<()> {
    match outcome {
        Ok(reason) => out.send(&Message::Bye(
            serde_json::json!({ "reason": reason }).to_string(),
        )),
        Err(error) => out.send(&Message::Error(
            serde_json::json!({ "code": error.code, "message": error.message }).to_string(),
        )),
    }
}

pub fn run_stdio() -> ExitCode {
    let out = Output::stdout();
    // The lock is released at the end of this statement, before the reader thread takes it.
    let first = read_frame(&mut io::stdin().lock());
    let start = match first {
        Ok(Some(Message::Start(json))) => json,
        Ok(_) | Err(_) => {
            let _ = finish(
                &out,
                &Err(SessionError::new(
                    "bad_start",
                    "The session did not start with START.",
                )),
            );
            return ExitCode::from(2);
        }
    };
    let config = match StartConfig::parse(&start) {
        Ok(config) => config,
        Err(message) => {
            let _ = finish(&out, &Err(SessionError::new("bad_start", message)));
            return ExitCode::from(2);
        }
    };
    drop(start);
    out.set_compress(config.compress);

    let (tx, rx) = mpsc::channel();
    // Reader: forwards server messages. EOF (the server went away) drops `tx`, which the
    // protocol module treats like STOP.
    thread::Builder::new()
        .name("stdin".into())
        .spawn(move || {
            let mut stdin = io::stdin().lock();
            while let Ok(Some(message)) = read_frame(&mut stdin) {
                let stop = message == Message::Stop;
                if tx.send(message).is_err() || stop {
                    break;
                }
            }
        })
        .expect("spawn stdin reader");

    let outcome = serve(config, out.clone(), rx);
    match finish(&out, &outcome) {
        Ok(()) => ExitCode::SUCCESS,
        Err(_) => ExitCode::from(3),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::output::testing::Capture;

    #[test]
    fn unknown_protocols_fail_cleanly() {
        let config = StartConfig::parse(r#"{"v":1,"protocol":"gopher"}"#).unwrap();
        let (_tx, rx) = mpsc::channel();
        let capture = Capture::default();
        let outcome = serve(config, capture.output(), rx);
        assert_eq!(outcome.unwrap_err().code, "unsupported_protocol");
    }

    #[test]
    fn rdp_runs_the_compiled_in_backend() {
        // The IronRDP backend is compiled in: a bad target fails in the backend, not as
        // "rdp_unavailable".
        let config = StartConfig::parse(r#"{"v":1,"protocol":"rdp","host":"h","port":0}"#).unwrap();
        let (_tx, rx) = mpsc::channel();
        let capture = Capture::default();
        let outcome = serve(config, capture.output(), rx);
        assert_eq!(outcome.unwrap_err().code, "bad_start");
    }

    #[test]
    fn finish_writes_bye_or_error() {
        let capture = Capture::default();
        finish(&capture.output(), &Ok("done".into())).unwrap();
        finish(&capture.output(), &Err(SessionError::new("x", "y"))).unwrap();
        let messages = capture.messages();
        assert!(matches!(&messages[0], Message::Bye(s) if s.contains("done")));
        assert!(matches!(&messages[1], Message::Error(s) if s.contains("\"code\":\"x\"")));
    }
}
