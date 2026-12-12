//! VNC (the RFB protocol, RFC 6143), written for PitikaEngine.
//!
//! - Protocol versions 3.3, 3.7 and 3.8.
//! - Security: None, VNC Authentication, and VeNCrypt with TLS (X509None, X509Vnc, X509Plain).
//!   Passwords are never sent without encryption (VeNCrypt "Plain" without TLS is refused).
//! - Encodings: Raw, CopyRect, RRE, Hextile, ZRLE, Tight (incl. JPEG when a quality is set),
//!   plus Cursor, DesktopSize, ExtendedDesktopSize, LastRect and Extended Clipboard.
//! - Input: X11 keysyms straight from the browser, mouse buttons and wheel; clipboard both ways;
//!   view-only; optional remote resize (SetDesktopSize) when the server supports it.
//!
//! Threads: the reader thread owns the decoder and turns server messages into display messages;
//! the session thread handles browser input. Both write to the connection through one mutex.
//! The socket has a short read timeout so the reader never holds that mutex for long (TLS
//! connections cannot be split into separate read and write halves).

mod clipboard;
mod decode;
mod des;
mod pixel;
pub(crate) mod tls;

use crate::config::StartConfig;
use crate::output::Output;
use crate::session::{Inbox, Outcome, SessionError};
use clipboard::{ext, TextEncoding};
use decode::{encoding, Decoded, Decoder, Rect, Screen};
use pitika_protocol::{buttons, Message, CLIPBOARD_TEXT};
use pixel::{PixelFormat, WireRead};
use std::io::{self, BufReader, Read, Write};
use std::net::{Shutdown, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::RecvTimeoutError;
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread;
use std::time::Duration;

/// Security types (RFC 6143 §7.1.2 and the IANA registry).
mod security {
    pub const INVALID: u8 = 0;
    pub const NONE: u8 = 1;
    pub const VNC_AUTH: u8 = 2;
    pub const VENCRYPT: u8 = 19;
    // VeNCrypt subtypes.
    pub const PLAIN: u32 = 256;
    pub const TLS_NONE: u32 = 257;
    pub const TLS_VNC: u32 = 258;
    pub const TLS_PLAIN: u32 = 259;
    pub const X509_NONE: u32 = 260;
    pub const X509_VNC: u32 = 261;
    pub const X509_PLAIN: u32 = 262;
}

/// How many frames may be waiting for the browser's FRAME_ACK before we stop asking the
/// server for more updates (keeps latency low on slow links).
const FRAME_WINDOW: u32 = 3;
/// Socket read timeout while the session runs (bounds how long the reader holds the lock).
const POLL: Duration = Duration::from_millis(10);
const MAX_NAME: usize = 64 * 1024;
const MAX_REASON: usize = 64 * 1024;

/// The connection: plain TCP, or TLS after VeNCrypt.
enum Transport {
    Plain(TcpStream),
    Tls(Box<rustls::StreamOwned<rustls::ClientConnection, TcpStream>>),
}

impl Transport {
    fn tcp(&self) -> &TcpStream {
        match self {
            Transport::Plain(s) => s,
            Transport::Tls(s) => &s.sock,
        }
    }
}

impl Read for Transport {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        match self {
            Transport::Plain(s) => s.read(buf),
            Transport::Tls(s) => s.read(buf),
        }
    }
}

impl Write for Transport {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        match self {
            Transport::Plain(s) => s.write(buf),
            Transport::Tls(s) => s.write(buf),
        }
    }
    fn flush(&mut self) -> io::Result<()> {
        match self {
            Transport::Plain(s) => s.flush(),
            Transport::Tls(s) => s.flush(),
        }
    }
}

/// Settings from the connection (START `options`).
#[derive(Debug, Clone)]
struct VncOptions {
    pixel_format: PixelFormat,
    read_only: bool,
    local_cursor: bool,
    clipboard_encoding: TextEncoding,
    jpeg_quality: Option<u8>,
    remote_resize: bool,
    shared: bool,
    /// Highest RFB version to use ("3.3", "3.7", "3.8"); for odd servers and tests.
    max_minor: u8,
    /// Only these drawing encodings, in this order (hidden option `encodings`, e.g.
    /// "zrle,hextile"); for odd servers and tests. Raw is always allowed.
    only: Option<Vec<i32>>,
    /// Advertise the Extended Clipboard (UTF-8); hidden option `extendedClipboard`, default on.
    extended_clipboard: bool,
}

fn encoding_by_name(name: &str) -> Option<i32> {
    Some(match name.trim().to_ascii_lowercase().as_str() {
        "raw" => encoding::RAW,
        "copyrect" => encoding::COPY_RECT,
        "rre" => encoding::RRE,
        "hextile" => encoding::HEXTILE,
        "zrle" => encoding::ZRLE,
        "tight" => encoding::TIGHT,
        _ => return None,
    })
}

fn encoding_name(e: i32) -> &'static str {
    match e {
        encoding::RAW => "Raw",
        encoding::COPY_RECT => "CopyRect",
        encoding::RRE => "RRE",
        encoding::HEXTILE => "Hextile",
        encoding::ZRLE => "ZRLE",
        encoding::TIGHT => "Tight",
        encoding::CURSOR => "Cursor",
        encoding::DESKTOP_SIZE => "DesktopSize",
        encoding::EXTENDED_DESKTOP_SIZE => "ExtendedDesktopSize",
        encoding::LAST_RECT => "LastRect",
        _ => "other",
    }
}

impl VncOptions {
    fn from(config: &StartConfig) -> Self {
        let o = &config.options;
        let flag =
            |key: &str, default: bool| o.get(key).and_then(|v| v.as_bool()).unwrap_or(default);
        VncOptions {
            pixel_format: PixelFormat::for_depth(
                o.get("colorDepth").and_then(|v| v.as_u64()).unwrap_or(24),
            ),
            read_only: flag("readOnly", false),
            local_cursor: config.option_str("cursor") != Some("remote"),
            clipboard_encoding: TextEncoding::from_option(config.option_str("clipboardEncoding")),
            jpeg_quality: o
                .get("jpegQuality")
                .and_then(|v| v.as_u64())
                .map(|q| q.min(9) as u8),
            remote_resize: flag("remoteResize", false),
            shared: flag("shared", true),
            max_minor: match o.get("rfbVersion").map(|v| v.to_string().replace('"', "")) {
                Some(v) if v == "3.3" => 3,
                Some(v) if v == "3.7" => 7,
                _ => 8,
            },
            extended_clipboard: flag("extendedClipboard", true),
            only: config.option_str("encodings").map(|list| {
                let mut v: Vec<i32> = list.split(',').filter_map(encoding_by_name).collect();
                if !v.contains(&encoding::RAW) {
                    v.push(encoding::RAW);
                }
                v
            }),
        }
    }

    fn encodings(&self) -> Vec<i32> {
        let mut list = self.only.clone().unwrap_or_else(|| {
            vec![
                encoding::COPY_RECT,
                encoding::TIGHT,
                encoding::ZRLE,
                encoding::HEXTILE,
                encoding::RRE,
                encoding::RAW,
            ]
        });
        list.push(encoding::COMPRESS_LEVEL_0 + 2);
        if let Some(q) = self.jpeg_quality {
            list.push(encoding::JPEG_QUALITY_0 + i32::from(q));
        }
        if self.local_cursor {
            list.push(encoding::CURSOR);
        }
        list.extend_from_slice(&[
            encoding::EXTENDED_DESKTOP_SIZE,
            encoding::DESKTOP_SIZE,
            encoding::LAST_RECT,
        ]);
        if self.extended_clipboard {
            list.push(encoding::EXTENDED_CLIPBOARD);
        }
        list
    }
}

/// What the server told us after the handshake.
#[derive(Debug)]
struct ServerInit {
    width: u16,
    height: u16,
    minor: u8,
    security: &'static str,
}

fn net(error: io::Error) -> SessionError {
    match error.kind() {
        io::ErrorKind::InvalidData => SessionError::new(
            "protocol",
            format!("The VNC server sent something PitikaEngine did not understand: {error}."),
        ),
        io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock => SessionError::new(
            "timeout",
            "The VNC server stopped answering during sign-in.",
        ),
        _ => SessionError::new(
            "connect_failed",
            "The VNC server closed the connection during sign-in.",
        ),
    }
}

fn read_reason(t: &mut Transport) -> String {
    let len = match t.u32() {
        Ok(n) => n as usize,
        Err(_) => return String::new(),
    };
    if len > MAX_REASON {
        return String::new();
    }
    t.take_vec(len)
        .map(|b| String::from_utf8_lossy(&b).chars().take(300).collect())
        .unwrap_or_default()
}

fn auth_failed(reason: &str) -> SessionError {
    let reason = reason.trim();
    SessionError::new(
        "auth_failed",
        if reason.is_empty() {
            "The VNC server refused the sign-in (wrong password?).".to_owned()
        } else {
            format!("The VNC server refused the sign-in: {reason}")
        },
    )
}

fn need_password() -> SessionError {
    SessionError::new(
        "password_required",
        "The VNC server asks for a password. Pick a credential on this connection.",
    )
}

fn vnc_auth(t: &mut Transport, password: Option<&str>) -> Result<(), SessionError> {
    let password = password.ok_or_else(need_password)?;
    let mut challenge = [0u8; 16];
    t.read_exact(&mut challenge).map_err(net)?;
    let response = des::vnc_auth_response(password, challenge);
    t.write_all(&response).map_err(net)?;
    t.flush().map_err(net)
}

fn plain_auth(t: &mut Transport, config: &StartConfig) -> Result<(), SessionError> {
    let user = config.username.as_deref().unwrap_or("");
    let password = config.password.as_deref().ok_or_else(need_password)?;
    let mut msg = Vec::with_capacity(8 + user.len() + password.len());
    msg.extend_from_slice(&(user.len() as u32).to_be_bytes());
    msg.extend_from_slice(&(password.len() as u32).to_be_bytes());
    msg.extend_from_slice(user.as_bytes());
    msg.extend_from_slice(password.as_bytes());
    t.write_all(&msg).map_err(net)?;
    t.flush().map_err(net)
}

fn security_result(t: &mut Transport, minor: u8) -> Result<(), SessionError> {
    let result = t.u32().map_err(net)?;
    if result == 0 {
        return Ok(());
    }
    let reason = if minor >= 8 {
        read_reason(t)
    } else {
        String::new()
    };
    Err(auth_failed(&reason))
}

fn upgrade_tls(t: Transport, host: &str) -> Result<Transport, SessionError> {
    let tcp = match t {
        Transport::Plain(s) => s,
        Transport::Tls(_) => {
            return Err(SessionError::new("protocol", "TLS was started twice."));
        }
    };
    let conn = tls::client(host)
        .map_err(|e| SessionError::new("tls_failed", format!("Could not set up TLS: {e}")))?;
    let mut stream = rustls::StreamOwned::new(conn, tcp);
    while stream.conn.is_handshaking() {
        stream.conn.complete_io(&mut stream.sock).map_err(|e| {
            SessionError::new(
                "tls_failed",
                format!("The TLS handshake with the VNC server failed: {e}"),
            )
        })?;
    }
    Ok(Transport::Tls(Box::new(stream)))
}

/// VeNCrypt (security type 19). Returns the TLS transport and the subtype's name.
fn vencrypt(
    mut t: Transport,
    config: &StartConfig,
    minor: u8,
) -> Result<(Transport, &'static str), SessionError> {
    let major_v = t.u8().map_err(net)?;
    let minor_v = t.u8().map_err(net)?;
    if (major_v, minor_v) < (0, 2) {
        return Err(SessionError::new(
            "unsupported_security",
            "The VNC server uses an old VeNCrypt version that PitikaEngine does not support.",
        ));
    }
    t.write_all(&[0, 2]).map_err(net)?;
    t.flush().map_err(net)?;
    if t.u8().map_err(net)? != 0 {
        return Err(SessionError::new(
            "unsupported_security",
            "The VNC server refused VeNCrypt version 0.2.",
        ));
    }
    let count = t.u8().map_err(net)?;
    let mut offered = Vec::with_capacity(usize::from(count));
    for _ in 0..count {
        offered.push(t.u32().map_err(net)?);
    }
    let has_password = config.password.is_some();
    let preference: &[u32] = if has_password {
        &[
            security::X509_VNC,
            security::X509_PLAIN,
            security::X509_NONE,
        ]
    } else {
        &[
            security::X509_NONE,
            security::X509_VNC,
            security::X509_PLAIN,
        ]
    };
    let chosen = preference.iter().copied().find(|p| offered.contains(p));
    // No certificate-based subtype: VeNCrypt may also list the classic types as subtypes
    // (TigerVNC does when VNC Authentication is allowed next to TLS); use those without TLS.
    let classic = [u32::from(security::VNC_AUTH), u32::from(security::NONE)];
    if chosen.is_none() {
        let fallback = if has_password {
            classic.iter().copied().find(|p| offered.contains(p))
        } else {
            classic.iter().rev().copied().find(|p| offered.contains(p))
        };
        if let Some(sub) = fallback {
            t.write_all(&sub.to_be_bytes()).map_err(net)?;
            t.flush().map_err(net)?;
            let name = if sub == u32::from(security::VNC_AUTH) {
                vnc_auth(&mut t, config.password.as_deref())?;
                "VNC Authentication (via VeNCrypt)"
            } else {
                "None (via VeNCrypt)"
            };
            if sub == u32::from(security::VNC_AUTH) || minor >= 8 {
                security_result(&mut t, minor)?;
            }
            return Ok((t, name));
        }
    }
    let Some(chosen) = chosen else {
        let anonymous = offered.iter().any(|s| {
            matches!(
                *s,
                security::TLS_NONE | security::TLS_VNC | security::TLS_PLAIN
            )
        });
        let only_plain = offered.contains(&security::PLAIN);
        return Err(SessionError::new(
            "unsupported_security",
            if anonymous {
                "The VNC server only offers anonymous TLS (VeNCrypt TLSNone/TLSVnc/TLSPlain), which PitikaEngine does not support. Give the server a certificate (X509 security types) or allow VNC Authentication, or use the Classic engine."
            } else if only_plain {
                "The VNC server would send the password without encryption (VeNCrypt Plain); PitikaEngine refuses that. Turn on TLS on the server or use the Classic engine."
            } else {
                "The VNC server offers no VeNCrypt option PitikaEngine supports."
            },
        ));
    };
    t.write_all(&chosen.to_be_bytes()).map_err(net)?;
    t.flush().map_err(net)?;
    if t.u8().map_err(net)? != 1 {
        return Err(SessionError::new(
            "tls_failed",
            "The VNC server could not start TLS.",
        ));
    }
    let mut t = upgrade_tls(t, &config.host)?;
    let name = match chosen {
        security::X509_VNC => {
            vnc_auth(&mut t, config.password.as_deref())?;
            "VeNCrypt X509Vnc"
        }
        security::X509_PLAIN => {
            plain_auth(&mut t, config)?;
            "VeNCrypt X509Plain"
        }
        _ => "VeNCrypt X509None",
    };
    security_result(&mut t, minor)?;
    Ok((t, name))
}

/// Version exchange, security and initialisation (RFC 6143 §7.1 and §7.3).
fn handshake(
    mut t: Transport,
    config: &StartConfig,
    opts: &VncOptions,
) -> Result<(Transport, ServerInit, PixelFormat, String), SessionError> {
    let mut greeting = [0u8; 12];
    t.read_exact(&mut greeting).map_err(net)?;
    let parsed = std::str::from_utf8(&greeting)
        .ok()
        .filter(|s| s.starts_with("RFB ") && s.ends_with('\n'))
        .and_then(|s| {
            let major: u32 = s.get(4..7)?.parse().ok()?;
            let minor: u32 = s.get(8..11)?.parse().ok()?;
            Some((major, minor))
        });
    let Some((major, server_minor)) = parsed else {
        return Err(SessionError::new(
            "protocol",
            "This is not a VNC server (it did not answer with the RFB greeting).",
        ));
    };
    if major != 3 {
        return Err(SessionError::new(
            "protocol",
            format!("The VNC server speaks RFB {major}.x, which PitikaEngine does not support."),
        ));
    }
    // 3.5 behaves like 3.3; anything newer than 3.8 (e.g. Apple's 3.889) uses 3.8.
    let minor = if server_minor >= 8 {
        8
    } else if server_minor == 7 {
        7
    } else {
        3
    }
    .min(opts.max_minor);
    t.write_all(format!("RFB 003.00{minor}\n").as_bytes())
        .map_err(net)?;
    t.flush().map_err(net)?;

    let has_password = config.password.is_some();
    let security_name;
    if minor == 3 {
        let kind = t.u32().map_err(net)?;
        match kind {
            0 => return Err(auth_failed(&read_reason(&mut t))),
            1 => security_name = "None",
            2 => {
                vnc_auth(&mut t, config.password.as_deref())?;
                security_result(&mut t, minor)?;
                security_name = "VNC Authentication";
            }
            other => {
                return Err(SessionError::new(
                    "unsupported_security",
                    format!("The VNC server uses security type {other}, which PitikaEngine does not support."),
                ))
            }
        }
    } else {
        let count = t.u8().map_err(net)?;
        if count == 0 {
            return Err(auth_failed(&read_reason(&mut t)));
        }
        let offered = t.take_vec(usize::from(count)).map_err(net)?;
        let preference: &[u8] = if has_password {
            &[security::VENCRYPT, security::VNC_AUTH, security::NONE]
        } else {
            &[security::NONE, security::VENCRYPT, security::VNC_AUTH]
        };
        let Some(&chosen) = preference.iter().find(|p| offered.contains(p)) else {
            let list: Vec<String> = offered
                .iter()
                .filter(|&&s| s != security::INVALID)
                .map(u8::to_string)
                .collect();
            return Err(SessionError::new(
                "unsupported_security",
                format!(
                    "The VNC server only offers security types PitikaEngine does not support yet ({}). Allow VNC Authentication or VeNCrypt on the server, or use the Classic engine.",
                    list.join(", ")
                ),
            ));
        };
        t.write_all(&[chosen]).map_err(net)?;
        t.flush().map_err(net)?;
        match chosen {
            security::NONE => {
                if minor >= 8 {
                    security_result(&mut t, minor)?;
                }
                security_name = "None";
            }
            security::VNC_AUTH => {
                vnc_auth(&mut t, config.password.as_deref())?;
                security_result(&mut t, minor)?;
                security_name = "VNC Authentication";
            }
            _ => {
                let (upgraded, name) = vencrypt(t, config, minor)?;
                t = upgraded;
                security_name = name;
            }
        }
    }

    // ClientInit / ServerInit.
    t.write_all(&[u8::from(opts.shared)]).map_err(net)?;
    t.flush().map_err(net)?;
    let width = t.u16().map_err(net)?;
    let height = t.u16().map_err(net)?;
    let mut pf = [0u8; 16];
    t.read_exact(&mut pf).map_err(net)?;
    let server_pf = PixelFormat::parse(&pf);
    let name_len = t.u32().map_err(net)? as usize;
    if name_len > MAX_NAME {
        return Err(SessionError::new(
            "protocol",
            "The VNC server sent an oversized desktop name.",
        ));
    }
    let name = String::from_utf8_lossy(&t.take_vec(name_len).map_err(net)?).into_owned();
    Ok((
        t,
        ServerInit {
            width,
            height,
            minor,
            security: security_name,
        },
        server_pf,
        name,
    ))
}

// ─────────────────────────────── client messages ───────────────────────────────

fn set_pixel_format(pf: &PixelFormat) -> Vec<u8> {
    let mut m = vec![0, 0, 0, 0];
    m.extend_from_slice(&pf.encode());
    m
}

fn set_encodings(list: &[i32]) -> Vec<u8> {
    let mut m = vec![2, 0];
    m.extend_from_slice(&(list.len() as u16).to_be_bytes());
    for e in list {
        m.extend_from_slice(&e.to_be_bytes());
    }
    m
}

fn update_request(incremental: bool, width: u16, height: u16) -> Vec<u8> {
    let mut m = vec![3, u8::from(incremental), 0, 0, 0, 0];
    m.extend_from_slice(&width.to_be_bytes());
    m.extend_from_slice(&height.to_be_bytes());
    m
}

fn key_event(down: bool, keysym: u32) -> Vec<u8> {
    let mut m = vec![4, u8::from(down), 0, 0];
    m.extend_from_slice(&keysym.to_be_bytes());
    m
}

fn pointer_event(mask: u8, x: u16, y: u16) -> Vec<u8> {
    let mut m = vec![5, mask];
    m.extend_from_slice(&x.to_be_bytes());
    m.extend_from_slice(&y.to_be_bytes());
    m
}

fn set_desktop_size(width: u16, height: u16, screens: &[Screen]) -> Vec<u8> {
    let mut m = vec![251, 0];
    m.extend_from_slice(&width.to_be_bytes());
    m.extend_from_slice(&height.to_be_bytes());
    // One screen covering the whole desktop, keeping the server's screen id.
    let id = screens.first().map(|s| s.id).unwrap_or(0);
    let flags = screens.first().map(|s| s.flags).unwrap_or(0);
    m.extend_from_slice(&[1, 0]);
    m.extend_from_slice(&id.to_be_bytes());
    m.extend_from_slice(&[0, 0, 0, 0]);
    m.extend_from_slice(&width.to_be_bytes());
    m.extend_from_slice(&height.to_be_bytes());
    m.extend_from_slice(&flags.to_be_bytes());
    m
}

/// PitikaEngine mouse buttons → RFB button mask (left 1, middle 2, right 4).
fn button_mask(pressed: u8) -> u8 {
    let mut mask = 0;
    if pressed & buttons::LEFT != 0 {
        mask |= 1;
    }
    if pressed & buttons::MIDDLE != 0 {
        mask |= 2;
    }
    if pressed & buttons::RIGHT != 0 {
        mask |= 4;
    }
    mask
}

// ─────────────────────────────── shared state ───────────────────────────────

struct Flow {
    frame: u32,
    acked: u32,
    /// An update request is due once the browser catches up.
    waiting: bool,
    /// The next request must be a full (non-incremental) one (after a size change).
    full_next: bool,
    width: u16,
    height: u16,
    /// The server's screen layout when it supports ExtendedDesktopSize.
    screens: Option<Vec<Screen>>,
}

#[derive(Default)]
struct Clip {
    extended: bool,
    local: Option<String>,
}

struct Shared {
    conn: Mutex<Transport>,
    flow: Mutex<Flow>,
    clip: Mutex<Clip>,
    stop: AtomicBool,
    ended: Mutex<Option<Outcome>>,
    finished: AtomicBool,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

impl Shared {
    fn send(&self, bytes: &[u8]) -> io::Result<()> {
        let mut conn = lock(&self.conn);
        conn.write_all(bytes)?;
        conn.flush()
    }

    /// Asks for the next update if the browser is keeping up; otherwise remembers to ask once
    /// it acknowledges. Called with the flow lock held.
    fn request_next(&self, flow: &mut Flow) -> io::Result<()> {
        if flow.frame.wrapping_sub(flow.acked) > FRAME_WINDOW {
            flow.waiting = true;
            return Ok(());
        }
        flow.waiting = false;
        let incremental = !flow.full_next;
        flow.full_next = false;
        self.send(&update_request(incremental, flow.width, flow.height))
    }
}

/// Reads from the shared connection without holding its lock while the socket is idle.
struct SharedReader(Arc<Shared>);

impl Read for SharedReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        loop {
            if self.0.stop.load(Ordering::SeqCst) {
                return Err(io::Error::new(io::ErrorKind::ConnectionAborted, "stopped"));
            }
            let result = lock(&self.0.conn).read(buf);
            match result {
                Ok(n) => return Ok(n),
                Err(e)
                    if matches!(
                        e.kind(),
                        io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                    ) =>
                {
                    // Let a waiting writer in before reading again.
                    thread::sleep(Duration::from_millis(1));
                }
                Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
                Err(e) => return Err(e),
            }
        }
    }
}

fn output_closed(error: io::Error) -> io::Error {
    io::Error::new(io::ErrorKind::BrokenPipe, format!("server output: {error}"))
}

// ─────────────────────────────── reader thread ───────────────────────────────

struct ReaderState {
    shared: Arc<Shared>,
    out: Output,
    decoder: Decoder,
    encoding: TextEncoding,
    seen: Vec<i32>,
}

impl ReaderState {
    fn emit(&self, message: Message) -> io::Result<()> {
        self.out.send(&message).map_err(output_closed)
    }

    fn framebuffer_update<R: Read>(&mut self, r: &mut R) -> io::Result<()> {
        r.skip(1)?;
        let count = r.u16()?;
        let mut decoded = Vec::new();
        for _ in 0..count {
            let rect = Rect {
                x: r.u16()?,
                y: r.u16()?,
                w: r.u16()?,
                h: r.u16()?,
                encoding: r.i32()?,
            };
            let draws = matches!(
                rect.encoding,
                encoding::RAW
                    | encoding::COPY_RECT
                    | encoding::RRE
                    | encoding::HEXTILE
                    | encoding::ZRLE
                    | encoding::TIGHT
            );
            if draws {
                let (fw, fh) = {
                    let f = lock(&self.shared.flow);
                    (u32::from(f.width), u32::from(f.height))
                };
                if u32::from(rect.x) + u32::from(rect.w) > fw
                    || u32::from(rect.y) + u32::from(rect.h) > fh
                {
                    return Err(decode::invalid("a rectangle lies outside the screen"));
                }
            }
            if !self.seen.contains(&rect.encoding) {
                self.seen.push(rect.encoding);
                self.out.log(
                    "info",
                    &format!("VNC encoding in use: {}", encoding_name(rect.encoding)),
                );
            }
            decoded.clear();
            self.decoder.rect(r, rect, &mut decoded)?;
            let mut last = false;
            for item in decoded.drain(..) {
                match item {
                    Decoded::Draw(message) => {
                        if let Message::RectCopy {
                            src_x,
                            src_y,
                            width,
                            height,
                            ..
                        } = &message
                        {
                            let f = lock(&self.shared.flow);
                            if u32::from(*src_x) + u32::from(*width) > u32::from(f.width)
                                || u32::from(*src_y) + u32::from(*height) > u32::from(f.height)
                            {
                                return Err(decode::invalid(
                                    "a copy source lies outside the screen",
                                ));
                            }
                        }
                        self.emit(message)?;
                    }
                    Decoded::Size {
                        width,
                        height,
                        extended,
                    } => self.resized(width, height, extended)?,
                    Decoded::LastRect => last = true,
                }
            }
            if last {
                break;
            }
        }
        let mut flow = lock(&self.shared.flow);
        flow.frame = flow.frame.wrapping_add(1);
        self.emit(Message::FrameEnd { frame: flow.frame })?;
        self.shared.request_next(&mut flow)
    }

    fn resized(
        &mut self,
        width: u16,
        height: u16,
        extended: Option<(u16, u16, Vec<Screen>)>,
    ) -> io::Result<()> {
        let mut flow = lock(&self.shared.flow);
        if let Some((reason, status, screens)) = extended {
            if reason == 1 && status != 0 {
                drop(flow);
                self.out
                    .log("info", "the VNC server did not accept the new size");
                return Ok(());
            }
            flow.screens = Some(screens);
        }
        if width == 0 || height == 0 {
            return Ok(());
        }
        if (width, height) != (flow.width, flow.height) {
            flow.width = width;
            flow.height = height;
            flow.full_next = true;
            drop(flow);
            self.emit(Message::Size { width, height })?;
        }
        Ok(())
    }

    fn cut_text<R: Read>(&mut self, r: &mut R) -> io::Result<()> {
        r.skip(3)?;
        let length = r.i32()?;
        if length >= 0 {
            let length = length as usize;
            if length > clipboard::MAX_TEXT {
                return r.skip(length);
            }
            let bytes = r.take_vec(length)?;
            let text = clipboard::decode_text(&bytes, self.encoding);
            return self.emit(Message::Clipboard {
                kind: CLIPBOARD_TEXT,
                data: text.into_bytes(),
            });
        }
        let length = length.unsigned_abs() as usize;
        if !(4..=clipboard::MAX_TEXT * 2).contains(&length) {
            return r.skip(length);
        }
        let flags = r.u32()?;
        let payload = r.take_vec(length - 4)?;
        let action = flags & ext::ACTIONS;
        if action & ext::CAPS != 0 {
            lock(&self.shared.clip).extended = true;
            self.out.log("info", "VNC extended clipboard (UTF-8) on");
            self.shared.send(&clipboard::caps_message())?;
        } else if action & ext::PROVIDE != 0 {
            if let Some(text) = clipboard::read_provide(flags, &payload) {
                self.emit(Message::Clipboard {
                    kind: CLIPBOARD_TEXT,
                    data: text.into_bytes(),
                })?;
            }
        } else if action & ext::REQUEST != 0 && flags & ext::TEXT != 0 {
            self.out
                .log("info", "VNC server asked for the clipboard text");
            let local = lock(&self.shared.clip).local.clone();
            if let Some(text) = local {
                let payload = clipboard::provide_payload(&text);
                self.shared.send(&clipboard::extended_message(
                    ext::PROVIDE | ext::TEXT,
                    &payload,
                ))?;
            }
        } else if action & ext::PEEK != 0 {
            let has = lock(&self.shared.clip).local.is_some();
            let formats = if has { ext::TEXT } else { 0 };
            self.shared
                .send(&clipboard::extended_message(ext::NOTIFY | formats, &[]))?;
        } else if action & ext::NOTIFY != 0 && flags & ext::TEXT != 0 {
            self.shared
                .send(&clipboard::extended_message(ext::REQUEST | ext::TEXT, &[]))?;
        }
        Ok(())
    }

    fn run(mut self) -> Outcome {
        let mut r = BufReader::with_capacity(256 * 1024, SharedReader(Arc::clone(&self.shared)));
        let result: io::Result<()> = (|| loop {
            match r.u8()? {
                0 => self.framebuffer_update(&mut r)?,
                1 => {
                    // SetColourMapEntries: not used with true colour; skip it.
                    r.skip(3)?;
                    let n = r.u16()?;
                    r.skip(usize::from(n) * 6)?;
                }
                2 => self.emit(Message::Bell)?,
                3 => self.cut_text(&mut r)?,
                other => {
                    return Err(decode::invalid(format!(
                        "unknown server message type {other}"
                    )))
                }
            }
        })();
        match result {
            Ok(()) => Ok("Session ended.".into()),
            Err(e) if self.shared.stop.load(Ordering::SeqCst) => {
                let _ = e;
                Ok("Session ended.".into())
            }
            Err(e) => match e.kind() {
                io::ErrorKind::InvalidData => Err(SessionError::new(
                    "protocol",
                    format!("The VNC server sent something PitikaEngine did not understand: {e}."),
                )),
                io::ErrorKind::BrokenPipe => Err(SessionError::new(
                    "output_closed",
                    "Could not reach the server.",
                )),
                _ => Ok("The VNC server closed the connection.".into()),
            },
        }
    }
}

// ─────────────────────────────── session ───────────────────────────────

/// Run a VNC session until either side ends it.
pub fn run(config: &StartConfig, out: &Output, inbox: &Inbox) -> Outcome {
    let opts = VncOptions::from(config);
    let tcp = crate::telnet::connect(config)?;
    let _ = tcp.set_read_timeout(Some(config.connect_timeout));
    let (transport, init, server_pf, _name) = handshake(Transport::Plain(tcp), config, &opts)?;
    out.log(
        "info",
        &format!(
            "VNC connected: RFB 3.{}, {}, {}x{}, server pixels {} bpp, using {} bpp",
            init.minor,
            init.security,
            init.width,
            init.height,
            server_pf.bits_per_pixel,
            opts.pixel_format.bits_per_pixel
        ),
    );
    if transport.tcp().set_read_timeout(Some(POLL)).is_err() {
        return Err(SessionError::new(
            "internal",
            "Could not configure the connection.",
        ));
    }
    let pf = opts.pixel_format;
    let shared = Arc::new(Shared {
        conn: Mutex::new(transport),
        flow: Mutex::new(Flow {
            frame: 0,
            acked: 0,
            waiting: false,
            full_next: false,
            width: init.width,
            height: init.height,
            screens: None,
        }),
        clip: Mutex::new(Clip::default()),
        stop: AtomicBool::new(false),
        ended: Mutex::new(None),
        finished: AtomicBool::new(false),
    });
    let send_err =
        |_: io::Error| SessionError::new("connect_failed", "The VNC server closed the connection.");
    shared.send(&set_pixel_format(&pf)).map_err(send_err)?;
    shared
        .send(&set_encodings(&opts.encodings()))
        .map_err(send_err)?;
    shared
        .send(&update_request(false, init.width, init.height))
        .map_err(send_err)?;

    out.send(&Message::Ready(
        serde_json::json!({
            "kind": "display",
            "protocol": "vnc",
            "width": init.width,
            "height": init.height,
            "viewOnly": opts.read_only,
        })
        .to_string(),
    ))
    .map_err(|e| SessionError::new("output_closed", format!("Could not reach the server: {e}")))?;
    out.send(&Message::Size {
        width: init.width,
        height: init.height,
    })
    .map_err(|e| SessionError::new("output_closed", format!("Could not reach the server: {e}")))?;

    let reader = {
        let state = ReaderState {
            shared: Arc::clone(&shared),
            out: out.clone(),
            decoder: Decoder::new(pf),
            encoding: opts.clipboard_encoding,
            seen: Vec::new(),
        };
        let shared = Arc::clone(&shared);
        thread::Builder::new()
            .name("vnc-net".into())
            .spawn(move || {
                let outcome = state.run();
                *lock(&shared.ended) = Some(outcome);
                shared.finished.store(true, Ordering::SeqCst);
            })
            .map_err(|_| SessionError::new("internal", "Could not start the session."))?
    };

    let closed = || Ok("The VNC server closed the connection.".to_owned());
    let outcome = loop {
        if shared.finished.load(Ordering::SeqCst) {
            break lock(&shared.ended).take().unwrap_or_else(closed);
        }
        let message = match inbox.recv_timeout(Duration::from_millis(100)) {
            Ok(m) => m,
            Err(RecvTimeoutError::Timeout) => continue,
            Err(RecvTimeoutError::Disconnected) => break Ok("Session ended.".to_owned()),
        };
        let sent = match message {
            Message::Stop => break Ok("Session ended.".to_owned()),
            Message::FrameAck { frame } => {
                let mut flow = lock(&shared.flow);
                flow.acked = frame;
                if flow.waiting {
                    shared.request_next(&mut flow)
                } else {
                    Ok(())
                }
            }
            Message::Key { down, keysym, .. } if !opts.read_only => {
                shared.send(&key_event(down, keysym))
            }
            Message::Mouse {
                x,
                y,
                buttons: pressed,
                wheel_y,
                wheel_x,
            } if !opts.read_only => {
                let (fw, fh) = {
                    let f = lock(&shared.flow);
                    (f.width, f.height)
                };
                let x = x.min(fw.saturating_sub(1));
                let y = y.min(fh.saturating_sub(1));
                let mask = button_mask(pressed);
                let mut bytes = pointer_event(mask, x, y);
                // Wheel notches: press and release the wheel "buttons" (4 up, 5 down,
                // 6 left, 7 right in X11 numbering).
                let mut notch = |bit: u8, count: i8| {
                    for _ in 0..count.unsigned_abs().min(10) {
                        bytes.extend_from_slice(&pointer_event(mask | bit, x, y));
                        bytes.extend_from_slice(&pointer_event(mask, x, y));
                    }
                };
                if wheel_y < 0 {
                    notch(8, wheel_y);
                } else if wheel_y > 0 {
                    notch(16, wheel_y);
                }
                if wheel_x < 0 {
                    notch(32, wheel_x);
                } else if wheel_x > 0 {
                    notch(64, wheel_x);
                }
                shared.send(&bytes)
            }
            Message::Clipboard {
                kind: CLIPBOARD_TEXT,
                data,
            } if !opts.read_only => {
                let mut text = String::from_utf8_lossy(&data).into_owned();
                if text.len() > clipboard::MAX_TEXT {
                    let mut cut = clipboard::MAX_TEXT;
                    while !text.is_char_boundary(cut) {
                        cut -= 1;
                    }
                    text.truncate(cut);
                }
                let extended = {
                    let mut clip = lock(&shared.clip);
                    clip.local = Some(text.clone());
                    clip.extended
                };
                if extended {
                    // Announce (TigerVNC needs this before it takes the text), then provide
                    // straight away: libvncserver-based servers (x11vnc) never answer a Notify
                    // with a Request. The text is kept to answer a later Request too.
                    // The classic message goes first for servers that enable the extension
                    // but only pass classic text on (x11vnc 0.9.16); the UTF-8 copy follows
                    // and wins on servers that understand it.
                    let mut bytes = clipboard::classic_message(&clipboard::encode_text(
                        &text,
                        opts.clipboard_encoding,
                    ));
                    bytes.extend_from_slice(&clipboard::extended_message(
                        ext::NOTIFY | ext::TEXT,
                        &[],
                    ));
                    bytes.extend_from_slice(&clipboard::extended_message(
                        ext::PROVIDE | ext::TEXT,
                        &clipboard::provide_payload(&text),
                    ));
                    shared.send(&bytes)
                } else {
                    shared.send(&clipboard::classic_message(&clipboard::encode_text(
                        &text,
                        opts.clipboard_encoding,
                    )))
                }
            }
            Message::Resize { width, height, .. } if opts.remote_resize && !opts.read_only => {
                let screens = lock(&shared.flow).screens.clone();
                match screens {
                    Some(screens) => {
                        let w = width.clamp(320, 8192);
                        let h = height.clamp(200, 8192);
                        shared.send(&set_desktop_size(w, h, &screens))
                    }
                    None => Ok(()),
                }
            }
            _ => Ok(()),
        };
        // A failed write means the connection is gone; the reader thread notices it too and
        // reports why on the next loop.
        let _ = sent;
    };
    shared.stop.store(true, Ordering::SeqCst);
    let _ = lock(&shared.conn).tcp().shutdown(Shutdown::Both);
    let _ = reader.join();
    outcome
}

#[cfg(test)]
mod tests;
