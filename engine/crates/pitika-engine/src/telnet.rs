//! Telnet (RFC 854) with option negotiation for BINARY (RFC 856), ECHO (RFC 857),
//! SUPPRESS-GO-AHEAD (RFC 858), TERMINAL-TYPE (RFC 1091) and NAWS (RFC 1073).
//!
//! The remote side's bytes go to the browser's terminal (xterm.js) as `TERM_OUTPUT`; keys and
//! pastes come back as `TERM_INPUT`. Optional automatic sign-in types the saved user name and
//! password when the matching prompt appears, like the Classic engine does.
//!
//! Threads: one reads the socket (parses Telnet, answers negotiation, forwards output, watches
//! for sign-in prompts); the session thread handles browser input. They share the option state
//! and the socket writer behind one mutex.

use crate::config::StartConfig;
use crate::output::Output;
use crate::session::{Inbox, Outcome, SessionError};
use pitika_protocol::Message;
use regex::Regex;
use std::io::{self, Read, Write};
use std::net::{Shutdown, TcpStream, ToSocketAddrs};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::RecvTimeoutError;
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};

// Telnet commands (RFC 854).
pub const IAC: u8 = 255;
pub const DONT: u8 = 254;
pub const DO: u8 = 253;
pub const WONT: u8 = 252;
pub const WILL: u8 = 251;
pub const SB: u8 = 250;
pub const SE: u8 = 240;

// Options.
pub const OPT_BINARY: u8 = 0;
pub const OPT_ECHO: u8 = 1;
pub const OPT_SGA: u8 = 3;
pub const OPT_TTYPE: u8 = 24;
pub const OPT_NAWS: u8 = 31;

const TTYPE_IS: u8 = 0;
const TTYPE_SEND: u8 = 1;

/// Default prompts for automatic sign-in (case-insensitive, at the end of the screen output).
pub const DEFAULT_USERNAME_PROMPT: &str = r"(?i)(login|user ?name)\s*:\s*$";
pub const DEFAULT_PASSWORD_PROMPT: &str = r"(?i)password\s*:\s*$";
/// Automatic sign-in only watches the start of the session.
const AUTO_LOGIN_WINDOW: Duration = Duration::from_secs(60);
/// How much recent text the prompt patterns look at.
const PROMPT_TAIL: usize = 512;
const SUBNEGOTIATION_MAX: usize = 1024;

/// One side of an option (simplified Q method, RFC 1143): off, on, or asked for and awaiting the
/// answer. Tracking "asked" stops negotiation loops.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Side {
    #[default]
    No,
    Yes,
    WantYes,
}

#[derive(Debug, Clone, Copy, Default)]
struct OptionState {
    /// Whether we perform the option (WILL/WONT from us, DO/DONT from them).
    us: Side,
    /// Whether they perform it (WILL/WONT from them, DO/DONT from us).
    him: Side,
}

/// Options we agree to perform ourselves.
fn we_support(option: u8) -> bool {
    matches!(option, OPT_BINARY | OPT_SGA | OPT_TTYPE | OPT_NAWS)
}

/// Options we let the remote side perform.
fn they_may(option: u8) -> bool {
    matches!(option, OPT_BINARY | OPT_ECHO | OPT_SGA)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ParseState {
    Data,
    /// The previous data byte was CR (a following NUL is dropped).
    DataAfterCr,
    Iac,
    Negotiate(u8),
    Sub,
    SubIac,
}

/// What one chunk of network bytes turned into.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Parsed {
    /// Bytes for the terminal.
    pub output: Vec<u8>,
    /// Bytes to send back to the remote side (negotiation answers).
    pub reply: Vec<u8>,
}

/// Telnet protocol state, independent of sockets (unit-tested directly).
pub struct Telnet {
    state: ParseState,
    options: [OptionState; 256],
    sub: Vec<u8>,
    terminal_type: String,
    cols: u16,
    rows: u16,
}

fn push_escaped(out: &mut Vec<u8>, byte: u8) {
    out.push(byte);
    if byte == IAC {
        out.push(IAC);
    }
}

impl Telnet {
    pub fn new(terminal_type: &str, cols: u16, rows: u16) -> Self {
        Telnet {
            state: ParseState::Data,
            options: [OptionState::default(); 256],
            sub: Vec::new(),
            terminal_type: terminal_type.to_owned(),
            cols,
            rows,
        }
    }

    /// What we announce right after connecting: we will send our terminal type and window size,
    /// and we would like the remote side to suppress go-ahead.
    pub fn greeting(&mut self) -> Vec<u8> {
        let mut out = Vec::new();
        for option in [OPT_TTYPE, OPT_NAWS] {
            self.options[option as usize].us = Side::WantYes;
            out.extend_from_slice(&[IAC, WILL, option]);
        }
        self.options[OPT_SGA as usize].him = Side::WantYes;
        out.extend_from_slice(&[IAC, DO, OPT_SGA]);
        out
    }

    pub fn us(&self, option: u8) -> bool {
        self.options[option as usize].us == Side::Yes
    }

    pub fn him(&self, option: u8) -> bool {
        self.options[option as usize].him == Side::Yes
    }

    /// The window size subnegotiation for the current size.
    fn naws(&self) -> Vec<u8> {
        let mut out = vec![IAC, SB, OPT_NAWS];
        for byte in self
            .cols
            .to_be_bytes()
            .into_iter()
            .chain(self.rows.to_be_bytes())
        {
            push_escaped(&mut out, byte);
        }
        out.extend_from_slice(&[IAC, SE]);
        out
    }

    /// The browser's terminal changed size. Returns bytes to send if NAWS is on.
    pub fn resize(&mut self, cols: u16, rows: u16) -> Vec<u8> {
        self.cols = cols.max(1);
        self.rows = rows.max(1);
        if self.us(OPT_NAWS) {
            self.naws()
        } else {
            Vec::new()
        }
    }

    /// Encode typed or pasted bytes for the wire: IAC doubled; outside binary mode a lone CR
    /// becomes CR NUL (RFC 854's "carriage return" form; CR LF stays as it is).
    pub fn encode_input(&self, input: &[u8]) -> Vec<u8> {
        let binary = self.us(OPT_BINARY);
        let mut out = Vec::with_capacity(input.len() + 8);
        for (i, &byte) in input.iter().enumerate() {
            push_escaped(&mut out, byte);
            if byte == b'\r' && !binary && input.get(i + 1) != Some(&b'\n') {
                out.push(0);
            }
        }
        out
    }

    /// Parse bytes from the network.
    pub fn receive(&mut self, data: &[u8]) -> Parsed {
        let mut parsed = Parsed::default();
        for &byte in data {
            self.state = match self.state {
                ParseState::Data | ParseState::DataAfterCr => {
                    let after_cr = self.state == ParseState::DataAfterCr;
                    if byte == IAC {
                        ParseState::Iac
                    } else if byte == 0 && after_cr && !self.him(OPT_BINARY) {
                        ParseState::Data
                    } else {
                        parsed.output.push(byte);
                        if byte == b'\r' {
                            ParseState::DataAfterCr
                        } else {
                            ParseState::Data
                        }
                    }
                }
                ParseState::Iac => match byte {
                    IAC => {
                        parsed.output.push(IAC);
                        ParseState::Data
                    }
                    WILL | WONT | DO | DONT => ParseState::Negotiate(byte),
                    SB => {
                        self.sub.clear();
                        ParseState::Sub
                    }
                    // NOP, GA, data mark, break and the other one-byte commands are ignored.
                    _ => ParseState::Data,
                },
                ParseState::Negotiate(command) => {
                    self.negotiate(command, byte, &mut parsed.reply);
                    ParseState::Data
                }
                ParseState::Sub => {
                    if byte == IAC {
                        ParseState::SubIac
                    } else {
                        if self.sub.len() < SUBNEGOTIATION_MAX {
                            self.sub.push(byte);
                        }
                        ParseState::Sub
                    }
                }
                ParseState::SubIac => match byte {
                    SE => {
                        self.subnegotiation(&mut parsed.reply);
                        ParseState::Data
                    }
                    IAC => {
                        if self.sub.len() < SUBNEGOTIATION_MAX {
                            self.sub.push(IAC);
                        }
                        ParseState::Sub
                    }
                    // Malformed; drop the subnegotiation.
                    _ => ParseState::Data,
                },
            };
        }
        parsed
    }

    fn negotiate(&mut self, command: u8, option: u8, reply: &mut Vec<u8>) {
        let state = &mut self.options[option as usize];
        match command {
            DO => match state.us {
                Side::Yes => {}
                Side::WantYes => {
                    state.us = Side::Yes;
                    if option == OPT_NAWS {
                        reply.extend(self.naws());
                    }
                }
                Side::No => {
                    if we_support(option) {
                        state.us = Side::Yes;
                        reply.extend_from_slice(&[IAC, WILL, option]);
                        if option == OPT_NAWS {
                            reply.extend(self.naws());
                        }
                    } else {
                        reply.extend_from_slice(&[IAC, WONT, option]);
                    }
                }
            },
            DONT => match state.us {
                Side::No => {}
                Side::WantYes => state.us = Side::No,
                Side::Yes => {
                    state.us = Side::No;
                    reply.extend_from_slice(&[IAC, WONT, option]);
                }
            },
            WILL => match state.him {
                Side::Yes => {}
                Side::WantYes => state.him = Side::Yes,
                Side::No => {
                    if they_may(option) {
                        state.him = Side::Yes;
                        reply.extend_from_slice(&[IAC, DO, option]);
                    } else {
                        reply.extend_from_slice(&[IAC, DONT, option]);
                    }
                }
            },
            WONT => match state.him {
                Side::No => {}
                Side::WantYes => state.him = Side::No,
                Side::Yes => {
                    state.him = Side::No;
                    reply.extend_from_slice(&[IAC, DONT, option]);
                }
            },
            _ => {}
        }
    }

    fn subnegotiation(&mut self, reply: &mut Vec<u8>) {
        if self.sub.first() == Some(&OPT_TTYPE)
            && self.sub.get(1) == Some(&TTYPE_SEND)
            && self.us(OPT_TTYPE)
        {
            reply.extend_from_slice(&[IAC, SB, OPT_TTYPE, TTYPE_IS]);
            for byte in self.terminal_type.to_ascii_uppercase().bytes() {
                push_escaped(reply, byte);
            }
            reply.extend_from_slice(&[IAC, SE]);
        }
    }
}

/// Removes terminal escape sequences and keeps the last `PROMPT_TAIL` characters of text, so the
/// sign-in prompt patterns see roughly what is on screen.
struct PromptWatcher {
    username: Option<(Regex, String)>,
    password: Option<(Regex, String)>,
    tail: String,
    escape: bool,
    csi: bool,
    until: Instant,
}

/// What the watcher wants typed.
#[derive(Debug, PartialEq, Eq)]
enum Typed {
    Username,
    Password,
}

impl PromptWatcher {
    fn new(config: &StartConfig) -> Result<Self, SessionError> {
        let pattern = |key: &str, default: &str| -> Result<Regex, SessionError> {
            let source = config.option_str(key).unwrap_or(default);
            Regex::new(source).map_err(|_| {
                SessionError::new(
                    "bad_option",
                    format!("The {key} setting is not a valid regular expression."),
                )
            })
        };
        let username = match &config.username {
            Some(name) => Some((
                pattern("usernameRegex", DEFAULT_USERNAME_PROMPT)?,
                name.clone(),
            )),
            None => None,
        };
        let password = match &config.password {
            Some(secret) => Some((
                pattern("passwordRegex", DEFAULT_PASSWORD_PROMPT)?,
                secret.clone(),
            )),
            None => None,
        };
        Ok(PromptWatcher {
            username,
            password,
            tail: String::new(),
            escape: false,
            csi: false,
            until: Instant::now() + AUTO_LOGIN_WINDOW,
        })
    }

    fn done(&self) -> bool {
        (self.username.is_none() && self.password.is_none()) || Instant::now() > self.until
    }

    /// Feed terminal output; returns the text to type, if a prompt just appeared.
    fn feed(&mut self, output: &[u8]) -> Option<(Typed, String)> {
        if self.done() {
            self.username = None;
            self.password = None;
            return None;
        }
        for ch in String::from_utf8_lossy(output).chars() {
            if self.csi {
                // CSI ends with a byte in @..~.
                if ('@'..='~').contains(&ch) {
                    self.csi = false;
                }
                continue;
            }
            if self.escape {
                self.escape = false;
                self.csi = ch == '[';
                continue;
            }
            match ch {
                '\u{1b}' => self.escape = true,
                '\r' | '\n' => self.tail.push('\n'),
                c if c.is_control() => {}
                c => self.tail.push(c),
            }
        }
        if self.tail.len() > PROMPT_TAIL * 2 {
            let mut cut = self.tail.len() - PROMPT_TAIL;
            while !self.tail.is_char_boundary(cut) {
                cut += 1;
            }
            self.tail.drain(..cut);
        }
        // The password prompt is checked first: "Password:" must never be answered with the
        // user name, and "login:" patterns cannot match it.
        if let Some((regex, _)) = &self.password {
            if regex.is_match(&self.tail) {
                let (_, secret) = self.password.take()?;
                self.tail.clear();
                return Some((Typed::Password, secret));
            }
        }
        if let Some((regex, _)) = &self.username {
            if regex.is_match(&self.tail) {
                let (_, name) = self.username.take()?;
                self.tail.clear();
                return Some((Typed::Username, name));
            }
        }
        None
    }
}

struct Shared {
    telnet: Telnet,
    writer: TcpStream,
}

fn lock(shared: &Mutex<Shared>) -> MutexGuard<'_, Shared> {
    shared
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

pub(crate) fn connect(config: &StartConfig) -> Result<TcpStream, SessionError> {
    let target = format!("{}:{}", config.host, config.port);
    if config.host.is_empty() || config.port == 0 {
        return Err(SessionError::new(
            "bad_start",
            "The connection has no host or port.",
        ));
    }
    let addresses: Vec<_> = (config.host.as_str(), config.port)
        .to_socket_addrs()
        .map_err(|_| {
            SessionError::new(
                "host_not_found",
                format!("Could not find {} (DNS lookup failed).", config.host),
            )
        })?
        .collect();
    let mut last = None;
    for address in addresses {
        match TcpStream::connect_timeout(&address, config.connect_timeout) {
            Ok(stream) => {
                let _ = stream.set_nodelay(true);
                return Ok(stream);
            }
            Err(error) => last = Some(error),
        }
    }
    let reason = match last.as_ref().map(io::Error::kind) {
        Some(io::ErrorKind::TimedOut) | Some(io::ErrorKind::WouldBlock) => "timed out",
        Some(io::ErrorKind::ConnectionRefused) => "connection refused",
        _ => "not reachable",
    };
    Err(SessionError::new(
        "connect_failed",
        format!("Could not connect to {target} ({reason})."),
    ))
}

fn output_closed(error: io::Error) -> SessionError {
    SessionError::new(
        "output_closed",
        format!("Could not reach the server: {error}"),
    )
}

/// Run a Telnet session until either side ends it.
pub fn run(config: &StartConfig, out: &Output, inbox: &Inbox) -> Outcome {
    let terminal_type = config.option_str("terminalType").unwrap_or("xterm");
    let mut watcher = PromptWatcher::new(config)?;
    let stream = connect(config)?;
    let mut reader = stream
        .try_clone()
        .map_err(|_| SessionError::new("connect_failed", "Could not use the connection."))?;
    let mut telnet = Telnet::new(terminal_type, config.cols, config.rows);
    let greeting = telnet.greeting();
    let shared = Arc::new(Mutex::new(Shared {
        telnet,
        writer: stream,
    }));
    lock(&shared)
        .writer
        .write_all(&greeting)
        .map_err(|_| SessionError::new("connect_failed", "The connection closed at once."))?;

    out.send(&Message::Ready(
        serde_json::json!({ "kind": "terminal", "protocol": "telnet" }).to_string(),
    ))
    .map_err(output_closed)?;

    let remote_closed = Arc::new(AtomicBool::new(false));
    let net_thread = {
        let shared = Arc::clone(&shared);
        let out = out.clone();
        let remote_closed = Arc::clone(&remote_closed);
        thread::Builder::new()
            .name("telnet-net".into())
            .spawn(move || {
                let mut buffer = [0u8; 16 * 1024];
                loop {
                    let n = match reader.read(&mut buffer) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => n,
                    };
                    let mut guard = lock(&shared);
                    let parsed = guard.telnet.receive(&buffer[..n]);
                    if !parsed.reply.is_empty() && guard.writer.write_all(&parsed.reply).is_err() {
                        break;
                    }
                    let typed = if parsed.output.is_empty() {
                        None
                    } else {
                        watcher.feed(&parsed.output)
                    };
                    if let Some((_, text)) = &typed {
                        let mut line = text.clone().into_bytes();
                        line.push(b'\r');
                        let wire = guard.telnet.encode_input(&line);
                        if guard.writer.write_all(&wire).is_err() {
                            break;
                        }
                    }
                    drop(guard);
                    if !parsed.output.is_empty()
                        && out.send(&Message::TermOutput(parsed.output)).is_err()
                    {
                        break;
                    }
                }
                remote_closed.store(true, Ordering::SeqCst);
            })
            .map_err(|_| SessionError::new("internal", "Could not start the session."))?
    };

    let outcome = loop {
        if remote_closed.load(Ordering::SeqCst) {
            break Ok("The remote computer closed the Telnet connection.".to_owned());
        }
        match inbox.recv_timeout(Duration::from_millis(200)) {
            Ok(Message::TermInput(data)) => {
                let mut guard = lock(&shared);
                let wire = guard.telnet.encode_input(&data);
                if guard.writer.write_all(&wire).is_err() {
                    break Ok("The remote computer closed the Telnet connection.".to_owned());
                }
            }
            Ok(Message::TermResize { cols, rows }) => {
                let mut guard = lock(&shared);
                let wire = guard.telnet.resize(cols, rows);
                if !wire.is_empty() && guard.writer.write_all(&wire).is_err() {
                    break Ok("The remote computer closed the Telnet connection.".to_owned());
                }
            }
            Ok(Message::Stop) | Err(RecvTimeoutError::Disconnected) => {
                break Ok("Session ended.".to_owned());
            }
            // Clipboard, display input and frame acks mean nothing to a terminal session; copy and
            // paste happen in the browser's terminal and arrive as TERM_INPUT.
            Ok(_) | Err(RecvTimeoutError::Timeout) => {}
        }
    };
    let _ = lock(&shared).writer.shutdown(Shutdown::Both);
    let _ = net_thread.join();
    outcome
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::output::testing::Capture;
    use std::net::TcpListener;
    use std::sync::mpsc;

    #[test]
    fn answers_negotiation_and_avoids_loops() {
        let mut t = Telnet::new("xterm-256color", 120, 40);
        let greeting = t.greeting();
        assert_eq!(
            greeting,
            vec![IAC, WILL, OPT_TTYPE, IAC, WILL, OPT_NAWS, IAC, DO, OPT_SGA]
        );
        // Server confirms what we offered: no reply for TTYPE/SGA, NAWS sends the size.
        let p = t.receive(&[IAC, DO, OPT_TTYPE, IAC, WILL, OPT_SGA, IAC, DO, OPT_NAWS]);
        assert_eq!(p.reply, vec![IAC, SB, OPT_NAWS, 0, 120, 0, 40, IAC, SE]);
        assert!(t.us(OPT_TTYPE) && t.him(OPT_SGA) && t.us(OPT_NAWS));
        // Repeating an option already on gets no answer.
        assert!(t
            .receive(&[IAC, DO, OPT_TTYPE, IAC, WILL, OPT_SGA])
            .reply
            .is_empty());
        // Remote echo is accepted; we refuse to echo ourselves and refuse unknown options.
        let p = t.receive(&[
            IAC, WILL, OPT_ECHO, IAC, DO, OPT_ECHO, IAC, DO, 39, IAC, WILL, 5,
        ]);
        assert_eq!(
            p.reply,
            vec![IAC, DO, OPT_ECHO, IAC, WONT, OPT_ECHO, IAC, WONT, 39, IAC, DONT, 5]
        );
        // Turning an option off is acknowledged once.
        assert_eq!(
            t.receive(&[IAC, WONT, OPT_ECHO]).reply,
            vec![IAC, DONT, OPT_ECHO]
        );
        assert!(t.receive(&[IAC, WONT, OPT_ECHO]).reply.is_empty());
    }

    #[test]
    fn sends_terminal_type_when_asked() {
        let mut t = Telnet::new("xterm", 80, 24);
        t.greeting();
        t.receive(&[IAC, DO, OPT_TTYPE]);
        let p = t.receive(&[IAC, SB, OPT_TTYPE, TTYPE_SEND, IAC, SE]);
        let mut expected = vec![IAC, SB, OPT_TTYPE, TTYPE_IS];
        expected.extend_from_slice(b"XTERM");
        expected.extend_from_slice(&[IAC, SE]);
        assert_eq!(p.reply, expected);
    }

    #[test]
    fn data_handling() {
        let mut t = Telnet::new("xterm", 80, 24);
        // IAC IAC is a literal 255; CR NUL is CR; commands split across reads still parse.
        let p = t.receive(&[b'a', IAC, IAC, b'\r', 0, b'b', IAC]);
        assert_eq!(p.output, vec![b'a', 255, b'\r', b'b']);
        let p = t.receive(&[WILL, OPT_ECHO, b'c']);
        assert_eq!(p.output, b"c");
        assert_eq!(p.reply, vec![IAC, DO, OPT_ECHO]);
        // GA and NOP are skipped.
        assert_eq!(t.receive(&[IAC, 249, IAC, 241, b'd']).output, b"d");
    }

    #[test]
    fn input_encoding_and_resize() {
        let mut t = Telnet::new("xterm", 80, 24);
        assert_eq!(t.encode_input(b"ls\r"), b"ls\r\0");
        assert_eq!(t.encode_input(b"a\r\nb"), b"a\r\nb");
        assert_eq!(t.encode_input(&[255]), vec![255, 255]);
        // NAWS off: nothing to send. On: the size, with 255 escaped.
        assert!(t.resize(100, 30).is_empty());
        t.greeting();
        t.receive(&[IAC, DO, OPT_NAWS]);
        assert_eq!(
            t.resize(255, 50),
            vec![IAC, SB, OPT_NAWS, 0, 255, 255, 0, 50, IAC, SE]
        );
        // Binary mode sends CR as it is.
        t.receive(&[IAC, DO, OPT_BINARY]);
        assert_eq!(t.encode_input(b"\r"), b"\r");
    }

    fn config(json: &str) -> StartConfig {
        StartConfig::parse(json).unwrap()
    }

    #[test]
    fn prompt_watcher_types_each_value_once() {
        let mut w = PromptWatcher::new(&config(
            r#"{"v":1,"protocol":"telnet","username":"admin","password":"pw"}"#,
        ))
        .unwrap();
        assert_eq!(w.feed(b"Welcome\r\n"), None);
        assert_eq!(
            w.feed(b"\x1b[1mrouter login: \x1b[0m"),
            Some((Typed::Username, "admin".into()))
        );
        assert_eq!(w.feed(b"router login: "), None);
        assert_eq!(w.feed(b"Password: "), Some((Typed::Password, "pw".into())));
        assert_eq!(w.feed(b"Password: "), None);
        assert!(w.done());
    }

    #[test]
    fn custom_prompt_patterns() {
        let mut w = PromptWatcher::new(&config(
            r#"{"v":1,"protocol":"telnet","username":"u","options":{"usernameRegex":"Name>$"}}"#,
        ))
        .unwrap();
        assert_eq!(w.feed(b"login: "), None);
        assert_eq!(w.feed(b"\nName>"), Some((Typed::Username, "u".into())));
        assert!(PromptWatcher::new(&config(
            r#"{"v":1,"protocol":"telnet","username":"u","options":{"usernameRegex":"("}}"#,
        ))
        .is_err());
    }

    /// A scripted Telnet peer on localhost (a FAKE server; the real-server test is in the
    /// PitikaConsole server's integration tests against busybox telnetd).
    #[test]
    fn session_against_a_fake_peer() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let peer = thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            s.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            let mut got = Vec::new();
            let mut buf = [0u8; 256];
            // Greeting from the engine.
            while got.len() < 9 {
                let n = s.read(&mut buf).unwrap();
                got.extend_from_slice(&buf[..n]);
            }
            s.write_all(&[IAC, DO, OPT_NAWS, IAC, WILL, OPT_ECHO])
                .unwrap();
            s.write_all(b"login: ").unwrap();
            let mut rest = Vec::new();
            while !rest.ends_with(b"bob\r\0") {
                let n = s.read(&mut buf).unwrap();
                assert!(n > 0, "engine closed early");
                rest.extend_from_slice(&buf[..n]);
            }
            s.write_all(b"\r\nhello bob\r\n").unwrap();
            // Wait for typed input, then close.
            let mut typed = Vec::new();
            while !typed.ends_with(b"exit\r\0") {
                let n = s.read(&mut buf).unwrap();
                assert!(n > 0, "engine closed early");
                typed.extend_from_slice(&buf[..n]);
            }
            (got, rest, typed)
        });

        let (tx, rx) = mpsc::channel();
        let capture = Capture::default();
        let cfg = config(&format!(
            r#"{{"v":1,"protocol":"telnet","host":"127.0.0.1","port":{port},"username":"bob","cols":90,"rows":20}}"#
        ));
        let out = capture.output();
        let session = thread::spawn(move || run(&cfg, &out, &rx));
        // Wait until the greeting arrives, then type.
        let deadline = Instant::now() + Duration::from_secs(5);
        while !capture.messages().iter().any(
            |m| matches!(m, Message::TermOutput(d) if String::from_utf8_lossy(d).contains("hello bob")),
        ) {
            assert!(Instant::now() < deadline, "no output");
            thread::sleep(Duration::from_millis(20));
        }
        tx.send(Message::TermResize {
            cols: 100,
            rows: 30,
        })
        .unwrap();
        tx.send(Message::TermInput(b"exit\r".to_vec())).unwrap();
        let (greeting, rest, typed) = peer.join().unwrap();
        let outcome = session.join().unwrap();
        assert_eq!(
            &greeting[..9],
            &[IAC, WILL, OPT_TTYPE, IAC, WILL, OPT_NAWS, IAC, DO, OPT_SGA]
        );
        // NAWS answered with the starting size, ECHO accepted, then the user name typed.
        assert!(rest.starts_with(&[IAC, SB, OPT_NAWS, 0, 90, 0, 20, IAC, SE, IAC, DO, OPT_ECHO]));
        assert!(rest.ends_with(b"bob\r\0"));
        // The resize went out before the input.
        assert!(typed.starts_with(&[IAC, SB, OPT_NAWS, 0, 100, 0, 30, IAC, SE]));
        assert_eq!(
            outcome.unwrap(),
            "The remote computer closed the Telnet connection."
        );
        let messages = capture.messages();
        assert!(matches!(&messages[0], Message::Ready(s) if s.contains("\"terminal\"")));
    }

    #[test]
    fn connection_refused_is_a_clear_error() {
        let port = {
            let l = TcpListener::bind("127.0.0.1:0").unwrap();
            l.local_addr().unwrap().port()
        };
        let (_tx, rx) = mpsc::channel();
        let capture = Capture::default();
        let cfg = config(&format!(
            r#"{{"v":1,"protocol":"telnet","host":"127.0.0.1","port":{port}}}"#
        ));
        let error = run(&cfg, &capture.output(), &rx).unwrap_err();
        assert_eq!(error.code, "connect_failed");
        assert!(error.message.contains("refused"));
    }
}
