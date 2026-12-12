//! The PitikaEngine display protocol (version 1).
//!
//! Every message is one opcode byte followed by its payload. Integers are big-endian. Between the
//! PitikaConsole server and `pitika-engine` (stdin/stdout) each message is preceded by a 4-byte
//! big-endian length; over the browser WebSocket each binary WebSocket message carries exactly
//! one protocol message. The full specification is `docs/ENGINE_PROTOCOL.md`.
//!
//! Copyright 2026 Bhaskar J Mudoi. Licensed under the Apache License, Version 2.0.

#![forbid(unsafe_code)]

use std::fmt;
use std::io::{self, Read, Write};

/// Protocol version spoken by this crate. Sent in `START` and reported by `--capabilities`.
pub const PROTOCOL_VERSION: u32 = 1;

/// Largest message accepted on the stdio link (opcode + payload).
pub const MAX_FRAME_LEN: usize = 16 * 1024 * 1024;

/// Opcodes. Grouped by range: 0x0_ control, 0x1_ display output, 0x2_ input and shared,
/// 0x3_ terminal and keep-alive, 0x5_ audio. 0x40-0x4F (files) are used only between the server
/// and the browser (the engine never sees them).
pub mod op {
    pub const START: u8 = 0x01;
    pub const READY: u8 = 0x02;
    pub const ERROR: u8 = 0x03;
    pub const BYE: u8 = 0x04;
    pub const LOG: u8 = 0x05;
    pub const STOP: u8 = 0x06;
    pub const STATUS: u8 = 0x07;

    pub const SIZE: u8 = 0x10;
    pub const RECT_RAW: u8 = 0x11;
    pub const RECT_FILL: u8 = 0x12;
    pub const RECT_COPY: u8 = 0x13;
    pub const CURSOR: u8 = 0x14;
    pub const FRAME_END: u8 = 0x15;
    pub const BELL: u8 = 0x16;
    /// E4: a rectangle of pixels, compressed (codec `RECT_ZLIB_RGB_SUB`).
    pub const RECT_ZLIB: u8 = 0x17;

    pub const KEY: u8 = 0x20;
    pub const MOUSE: u8 = 0x21;
    pub const RESIZE: u8 = 0x22;
    pub const FRAME_ACK: u8 = 0x23;
    pub const CLIPBOARD: u8 = 0x24;

    pub const TERM_OUTPUT: u8 = 0x30;
    pub const TERM_INPUT: u8 = 0x31;
    pub const TERM_RESIZE: u8 = 0x32;
    pub const PING: u8 = 0x3e;
    pub const PONG: u8 = 0x3f;

    /// E4: a block of sound (signed 16-bit little-endian PCM).
    pub const AUDIO: u8 = 0x50;
}

/// Clipboard content kinds (`CLIPBOARD` first payload byte).
pub const CLIPBOARD_TEXT: u8 = 0;
/// A whole PNG image (E4). Between server and engine always complete; the browser sends large
/// images to the server in parts (kind 2), which the server joins before the engine sees them.
pub const CLIPBOARD_PNG: u8 = 1;
/// Browser → server only: part of a PNG image, more parts follow (the last part is kind 1).
pub const CLIPBOARD_PNG_PART: u8 = 2;

/// `RECT_ZLIB` codec: opaque pixels as RGB rows, each byte stored as the difference to the same
/// colour byte of the pixel on its left (the first pixel of a row as is), then zlib (RFC 1950).
pub const RECT_ZLIB_RGB_SUB: u8 = 1;

/// Mouse button bits (`MOUSE` buttons byte).
pub mod buttons {
    pub const LEFT: u8 = 1;
    pub const MIDDLE: u8 = 2;
    pub const RIGHT: u8 = 4;
    pub const BACK: u8 = 8;
    pub const FORWARD: u8 = 16;
}

/// One protocol message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Message {
    /// Server → engine: session parameters (UTF-8 JSON, may contain secrets; never logged).
    Start(String),
    /// Engine → server: connected. JSON `{"kind":"display"|"terminal", ...}`.
    Ready(String),
    /// Engine → server: the session failed. JSON `{"code":"...","message":"..."}`.
    Error(String),
    /// Engine → server: the session ended normally. JSON `{"reason":"..."}`.
    Bye(String),
    /// Engine → server: diagnostic line. JSON `{"level":"info"|"warn","message":"..."}`.
    Log(String),
    /// Server → engine: end the session now.
    Stop,
    /// Server → browser: session state. JSON (see the spec). Never sent by the engine.
    Status(String),

    Size {
        width: u16,
        height: u16,
    },
    RectRaw {
        x: u16,
        y: u16,
        width: u16,
        height: u16,
        rgba: Vec<u8>,
    },
    RectFill {
        x: u16,
        y: u16,
        width: u16,
        height: u16,
        rgba: [u8; 4],
    },
    RectCopy {
        src_x: u16,
        src_y: u16,
        width: u16,
        height: u16,
        dst_x: u16,
        dst_y: u16,
    },
    /// `width == 0 || height == 0` means "use the default pointer".
    Cursor {
        hot_x: u16,
        hot_y: u16,
        width: u16,
        height: u16,
        rgba: Vec<u8>,
    },
    FrameEnd {
        frame: u32,
    },
    Bell,
    /// `data` is a zlib stream; decoded it is `width * height * 3` bytes for codec 1.
    RectZlib {
        x: u16,
        y: u16,
        width: u16,
        height: u16,
        codec: u8,
        data: Vec<u8>,
    },

    /// `keysym` is an X11 keysym; `code` is the browser's `KeyboardEvent.code` (may be empty).
    Key {
        down: bool,
        keysym: u32,
        code: String,
    },
    Mouse {
        x: u16,
        y: u16,
        buttons: u8,
        wheel_y: i8,
        wheel_x: i8,
    },
    Resize {
        width: u16,
        height: u16,
        dpi: u16,
    },
    FrameAck {
        frame: u32,
    },
    Clipboard {
        kind: u8,
        data: Vec<u8>,
    },

    TermOutput(Vec<u8>),
    TermInput(Vec<u8>),
    TermResize {
        cols: u16,
        rows: u16,
    },
    Ping(Vec<u8>),
    Pong(Vec<u8>),

    /// Signed 16-bit little-endian PCM, channels interleaved.
    Audio {
        rate: u32,
        channels: u8,
        pcm: Vec<u8>,
    },
}

/// Why a message could not be decoded.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DecodeError {
    Empty,
    UnknownOpcode(u8),
    /// The payload is shorter or longer than the opcode requires.
    BadLength {
        opcode: u8,
        len: usize,
    },
    BadUtf8 {
        opcode: u8,
    },
}

impl fmt::Display for DecodeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            DecodeError::Empty => write!(f, "empty message"),
            DecodeError::UnknownOpcode(op) => write!(f, "unknown opcode 0x{op:02x}"),
            DecodeError::BadLength { opcode, len } => {
                write!(f, "bad payload length {len} for opcode 0x{opcode:02x}")
            }
            DecodeError::BadUtf8 { opcode } => write!(f, "invalid UTF-8 for opcode 0x{opcode:02x}"),
        }
    }
}

impl std::error::Error for DecodeError {}

struct Reader<'a> {
    opcode: u8,
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> Reader<'a> {
    fn new(opcode: u8, bytes: &'a [u8]) -> Self {
        Reader {
            opcode,
            bytes,
            pos: 0,
        }
    }
    fn bad(&self) -> DecodeError {
        DecodeError::BadLength {
            opcode: self.opcode,
            len: self.bytes.len(),
        }
    }
    fn take(&mut self, n: usize) -> Result<&'a [u8], DecodeError> {
        if self.bytes.len() - self.pos < n {
            return Err(self.bad());
        }
        let slice = &self.bytes[self.pos..self.pos + n];
        self.pos += n;
        Ok(slice)
    }
    fn u8(&mut self) -> Result<u8, DecodeError> {
        Ok(self.take(1)?[0])
    }
    fn u16(&mut self) -> Result<u16, DecodeError> {
        let b = self.take(2)?;
        Ok(u16::from_be_bytes([b[0], b[1]]))
    }
    fn u32(&mut self) -> Result<u32, DecodeError> {
        let b = self.take(4)?;
        Ok(u32::from_be_bytes([b[0], b[1], b[2], b[3]]))
    }
    fn rest(&mut self) -> &'a [u8] {
        let slice = &self.bytes[self.pos..];
        self.pos = self.bytes.len();
        slice
    }
    fn finish(&self) -> Result<(), DecodeError> {
        if self.pos == self.bytes.len() {
            Ok(())
        } else {
            Err(self.bad())
        }
    }
    fn text(&mut self) -> Result<String, DecodeError> {
        let opcode = self.opcode;
        String::from_utf8(self.rest().to_vec()).map_err(|_| DecodeError::BadUtf8 { opcode })
    }
}

fn pixels(width: u16, height: u16) -> usize {
    usize::from(width) * usize::from(height) * 4
}

impl Message {
    /// The opcode byte of this message.
    pub fn opcode(&self) -> u8 {
        match self {
            Message::Start(_) => op::START,
            Message::Ready(_) => op::READY,
            Message::Error(_) => op::ERROR,
            Message::Bye(_) => op::BYE,
            Message::Log(_) => op::LOG,
            Message::Stop => op::STOP,
            Message::Status(_) => op::STATUS,
            Message::Size { .. } => op::SIZE,
            Message::RectRaw { .. } => op::RECT_RAW,
            Message::RectFill { .. } => op::RECT_FILL,
            Message::RectCopy { .. } => op::RECT_COPY,
            Message::Cursor { .. } => op::CURSOR,
            Message::FrameEnd { .. } => op::FRAME_END,
            Message::Bell => op::BELL,
            Message::RectZlib { .. } => op::RECT_ZLIB,
            Message::Key { .. } => op::KEY,
            Message::Mouse { .. } => op::MOUSE,
            Message::Resize { .. } => op::RESIZE,
            Message::FrameAck { .. } => op::FRAME_ACK,
            Message::Clipboard { .. } => op::CLIPBOARD,
            Message::TermOutput(_) => op::TERM_OUTPUT,
            Message::TermInput(_) => op::TERM_INPUT,
            Message::TermResize { .. } => op::TERM_RESIZE,
            Message::Ping(_) => op::PING,
            Message::Pong(_) => op::PONG,
            Message::Audio { .. } => op::AUDIO,
        }
    }

    /// Opcode byte followed by the payload.
    pub fn encode(&self) -> Vec<u8> {
        let mut out = vec![self.opcode()];
        let put16 = |out: &mut Vec<u8>, v: u16| out.extend_from_slice(&v.to_be_bytes());
        match self {
            Message::Start(s)
            | Message::Ready(s)
            | Message::Error(s)
            | Message::Bye(s)
            | Message::Log(s)
            | Message::Status(s) => out.extend_from_slice(s.as_bytes()),
            Message::Stop | Message::Bell => {}
            Message::Size { width, height } => {
                put16(&mut out, *width);
                put16(&mut out, *height);
            }
            Message::RectRaw {
                x,
                y,
                width,
                height,
                rgba,
            } => {
                for v in [*x, *y, *width, *height] {
                    put16(&mut out, v);
                }
                out.extend_from_slice(rgba);
            }
            Message::RectFill {
                x,
                y,
                width,
                height,
                rgba,
            } => {
                for v in [*x, *y, *width, *height] {
                    put16(&mut out, v);
                }
                out.extend_from_slice(rgba);
            }
            Message::RectCopy {
                src_x,
                src_y,
                width,
                height,
                dst_x,
                dst_y,
            } => {
                for v in [*src_x, *src_y, *width, *height, *dst_x, *dst_y] {
                    put16(&mut out, v);
                }
            }
            Message::Cursor {
                hot_x,
                hot_y,
                width,
                height,
                rgba,
            } => {
                for v in [*hot_x, *hot_y, *width, *height] {
                    put16(&mut out, v);
                }
                out.extend_from_slice(rgba);
            }
            Message::FrameEnd { frame } | Message::FrameAck { frame } => {
                out.extend_from_slice(&frame.to_be_bytes())
            }
            Message::RectZlib {
                x,
                y,
                width,
                height,
                codec,
                data,
            } => {
                for v in [*x, *y, *width, *height] {
                    put16(&mut out, v);
                }
                out.push(*codec);
                out.extend_from_slice(data);
            }
            Message::Audio {
                rate,
                channels,
                pcm,
            } => {
                out.extend_from_slice(&rate.to_be_bytes());
                out.push(*channels);
                out.extend_from_slice(pcm);
            }
            Message::Key { down, keysym, code } => {
                out.push(u8::from(*down));
                out.extend_from_slice(&keysym.to_be_bytes());
                out.extend_from_slice(code.as_bytes());
            }
            Message::Mouse {
                x,
                y,
                buttons,
                wheel_y,
                wheel_x,
            } => {
                put16(&mut out, *x);
                put16(&mut out, *y);
                out.push(*buttons);
                out.extend_from_slice(&wheel_y.to_be_bytes());
                out.extend_from_slice(&wheel_x.to_be_bytes());
            }
            Message::Resize { width, height, dpi } => {
                for v in [*width, *height, *dpi] {
                    put16(&mut out, v);
                }
            }
            Message::Clipboard { kind, data } => {
                out.push(*kind);
                out.extend_from_slice(data);
            }
            Message::TermOutput(b)
            | Message::TermInput(b)
            | Message::Ping(b)
            | Message::Pong(b) => out.extend_from_slice(b),
            Message::TermResize { cols, rows } => {
                put16(&mut out, *cols);
                put16(&mut out, *rows);
            }
        }
        out
    }

    /// Decode one message (opcode byte + payload).
    pub fn decode(bytes: &[u8]) -> Result<Message, DecodeError> {
        let (&opcode, payload) = bytes.split_first().ok_or(DecodeError::Empty)?;
        let mut r = Reader::new(opcode, payload);
        let message = match opcode {
            op::START => Message::Start(r.text()?),
            op::READY => Message::Ready(r.text()?),
            op::ERROR => Message::Error(r.text()?),
            op::BYE => Message::Bye(r.text()?),
            op::LOG => Message::Log(r.text()?),
            op::STATUS => Message::Status(r.text()?),
            op::STOP => Message::Stop,
            op::BELL => Message::Bell,
            op::SIZE => Message::Size {
                width: r.u16()?,
                height: r.u16()?,
            },
            op::RECT_RAW => {
                let (x, y, width, height) = (r.u16()?, r.u16()?, r.u16()?, r.u16()?);
                let rgba = r.take(pixels(width, height))?.to_vec();
                Message::RectRaw {
                    x,
                    y,
                    width,
                    height,
                    rgba,
                }
            }
            op::RECT_FILL => {
                let (x, y, width, height) = (r.u16()?, r.u16()?, r.u16()?, r.u16()?);
                let c = r.take(4)?;
                Message::RectFill {
                    x,
                    y,
                    width,
                    height,
                    rgba: [c[0], c[1], c[2], c[3]],
                }
            }
            op::RECT_COPY => Message::RectCopy {
                src_x: r.u16()?,
                src_y: r.u16()?,
                width: r.u16()?,
                height: r.u16()?,
                dst_x: r.u16()?,
                dst_y: r.u16()?,
            },
            op::CURSOR => {
                let (hot_x, hot_y, width, height) = (r.u16()?, r.u16()?, r.u16()?, r.u16()?);
                let rgba = r.take(pixels(width, height))?.to_vec();
                Message::Cursor {
                    hot_x,
                    hot_y,
                    width,
                    height,
                    rgba,
                }
            }
            op::FRAME_END => Message::FrameEnd { frame: r.u32()? },
            op::RECT_ZLIB => Message::RectZlib {
                x: r.u16()?,
                y: r.u16()?,
                width: r.u16()?,
                height: r.u16()?,
                codec: r.u8()?,
                data: r.rest().to_vec(),
            },
            op::AUDIO => Message::Audio {
                rate: r.u32()?,
                channels: r.u8()?,
                pcm: r.rest().to_vec(),
            },
            op::FRAME_ACK => Message::FrameAck { frame: r.u32()? },
            op::KEY => {
                let down = r.u8()? != 0;
                let keysym = r.u32()?;
                Message::Key {
                    down,
                    keysym,
                    code: r.text()?,
                }
            }
            op::MOUSE => Message::Mouse {
                x: r.u16()?,
                y: r.u16()?,
                buttons: r.u8()?,
                wheel_y: i8::from_be_bytes([r.u8()?]),
                wheel_x: i8::from_be_bytes([r.u8()?]),
            },
            op::RESIZE => Message::Resize {
                width: r.u16()?,
                height: r.u16()?,
                dpi: r.u16()?,
            },
            op::CLIPBOARD => Message::Clipboard {
                kind: r.u8()?,
                data: r.rest().to_vec(),
            },
            op::TERM_OUTPUT => Message::TermOutput(r.rest().to_vec()),
            op::TERM_INPUT => Message::TermInput(r.rest().to_vec()),
            op::TERM_RESIZE => Message::TermResize {
                cols: r.u16()?,
                rows: r.u16()?,
            },
            op::PING => Message::Ping(r.rest().to_vec()),
            op::PONG => Message::Pong(r.rest().to_vec()),
            other => return Err(DecodeError::UnknownOpcode(other)),
        };
        r.finish()?;
        Ok(message)
    }
}

/// Write one length-prefixed message (stdio link).
pub fn write_frame<W: Write>(out: &mut W, message: &Message) -> io::Result<()> {
    let body = message.encode();
    let len = u32::try_from(body.len()).map_err(|_| io::Error::other("message too large"))?;
    out.write_all(&len.to_be_bytes())?;
    out.write_all(&body)?;
    out.flush()
}

/// Read one length-prefixed message. `Ok(None)` at a clean end of stream.
pub fn read_frame<R: Read>(input: &mut R) -> io::Result<Option<Message>> {
    let mut len = [0u8; 4];
    let mut filled = 0;
    while filled < 4 {
        let n = input.read(&mut len[filled..])?;
        if n == 0 {
            return if filled == 0 {
                Ok(None)
            } else {
                Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "truncated frame header",
                ))
            };
        }
        filled += n;
    }
    let len = u32::from_be_bytes(len) as usize;
    if len == 0 || len > MAX_FRAME_LEN {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("bad frame length {len}"),
        ));
    }
    let mut body = vec![0u8; len];
    input.read_exact(&mut body)?;
    Message::decode(&body)
        .map(Some)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))
}

/// Opcodes a browser may send (the server drops everything else before it reaches the engine).
pub fn browser_may_send(opcode: u8) -> bool {
    matches!(
        opcode,
        op::KEY
            | op::MOUSE
            | op::RESIZE
            | op::FRAME_ACK
            | op::CLIPBOARD
            | op::TERM_INPUT
            | op::TERM_RESIZE
            | op::PING
    )
}

/// Opcodes the server relays from the engine to the browser unchanged.
pub fn browser_may_receive(opcode: u8) -> bool {
    matches!(
        opcode,
        op::SIZE
            | op::RECT_RAW
            | op::RECT_FILL
            | op::RECT_COPY
            | op::CURSOR
            | op::FRAME_END
            | op::BELL
            | op::RECT_ZLIB
            | op::CLIPBOARD
            | op::TERM_OUTPUT
            | op::AUDIO
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn all_samples() -> Vec<Message> {
        vec![
            Message::Start("{\"v\":1}".into()),
            Message::Ready("{\"kind\":\"display\"}".into()),
            Message::Error("{\"code\":\"x\",\"message\":\"y\"}".into()),
            Message::Bye("{}".into()),
            Message::Log("{}".into()),
            Message::Stop,
            Message::Status("{\"state\":\"ready\"}".into()),
            Message::Size {
                width: 1920,
                height: 1080,
            },
            Message::RectRaw {
                x: 1,
                y: 2,
                width: 2,
                height: 1,
                rgba: vec![1, 2, 3, 4, 5, 6, 7, 8],
            },
            Message::RectFill {
                x: 0,
                y: 0,
                width: 10,
                height: 10,
                rgba: [255, 0, 0, 255],
            },
            Message::RectCopy {
                src_x: 1,
                src_y: 2,
                width: 3,
                height: 4,
                dst_x: 5,
                dst_y: 6,
            },
            Message::Cursor {
                hot_x: 0,
                hot_y: 0,
                width: 1,
                height: 1,
                rgba: vec![0, 0, 0, 255],
            },
            Message::Cursor {
                hot_x: 0,
                hot_y: 0,
                width: 0,
                height: 0,
                rgba: vec![],
            },
            Message::FrameEnd { frame: 77 },
            Message::Bell,
            Message::Key {
                down: true,
                keysym: 0xff0d,
                code: "Enter".into(),
            },
            Message::Mouse {
                x: 10,
                y: 20,
                buttons: buttons::LEFT,
                wheel_y: -1,
                wheel_x: 2,
            },
            Message::Resize {
                width: 1280,
                height: 720,
                dpi: 96,
            },
            Message::FrameAck { frame: 77 },
            Message::Clipboard {
                kind: CLIPBOARD_TEXT,
                data: "héllo".as_bytes().to_vec(),
            },
            Message::TermOutput(vec![0xff, 0, 1]),
            Message::TermInput(b"ls\r".to_vec()),
            Message::TermResize { cols: 80, rows: 24 },
            Message::Ping(b"1".to_vec()),
            Message::Pong(vec![]),
            Message::RectZlib {
                x: 3,
                y: 4,
                width: 5,
                height: 6,
                codec: RECT_ZLIB_RGB_SUB,
                data: vec![0x78, 0x9c, 1, 2],
            },
            Message::Audio {
                rate: 44_100,
                channels: 2,
                pcm: vec![0, 1, 2, 3],
            },
            Message::Clipboard {
                kind: CLIPBOARD_PNG,
                data: vec![0x89, b'P', b'N', b'G'],
            },
        ]
    }

    #[test]
    fn every_message_round_trips() {
        for message in all_samples() {
            let bytes = message.encode();
            assert_eq!(bytes[0], message.opcode());
            assert_eq!(Message::decode(&bytes), Ok(message));
        }
    }

    #[test]
    fn rejects_bad_input() {
        assert_eq!(Message::decode(&[]), Err(DecodeError::Empty));
        assert_eq!(
            Message::decode(&[0x99]),
            Err(DecodeError::UnknownOpcode(0x99))
        );
        // RECT_RAW claiming 2x2 pixels but carrying only 4 bytes.
        let short = [op::RECT_RAW, 0, 0, 0, 0, 0, 2, 0, 2, 1, 2, 3, 4];
        assert!(matches!(
            Message::decode(&short),
            Err(DecodeError::BadLength { .. })
        ));
        // SIZE with a trailing byte.
        assert!(matches!(
            Message::decode(&[op::SIZE, 0, 1, 0, 1, 9]),
            Err(DecodeError::BadLength { .. })
        ));
        assert_eq!(
            Message::decode(&[op::START, 0xff]),
            Err(DecodeError::BadUtf8 { opcode: op::START })
        );
    }

    #[test]
    fn frames_round_trip_and_end_cleanly() {
        let mut buffer = Vec::new();
        for message in all_samples() {
            write_frame(&mut buffer, &message).unwrap();
        }
        let mut cursor = io::Cursor::new(buffer);
        for message in all_samples() {
            assert_eq!(read_frame(&mut cursor).unwrap(), Some(message));
        }
        assert_eq!(read_frame(&mut cursor).unwrap(), None);
    }

    #[test]
    fn rejects_oversized_and_truncated_frames() {
        let mut huge = io::Cursor::new(((MAX_FRAME_LEN + 1) as u32).to_be_bytes().to_vec());
        assert!(read_frame(&mut huge).is_err());
        let mut truncated = io::Cursor::new(vec![0, 0]);
        assert!(read_frame(&mut truncated).is_err());
    }

    #[test]
    fn browser_filters() {
        assert!(browser_may_send(op::KEY));
        assert!(!browser_may_send(op::START));
        assert!(!browser_may_send(op::RECT_RAW));
        assert!(browser_may_receive(op::RECT_RAW));
        assert!(!browser_may_receive(op::READY));
        assert!(!browser_may_receive(op::LOG));
    }
}
