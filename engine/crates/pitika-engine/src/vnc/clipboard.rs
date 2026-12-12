//! Clipboard text for VNC: the classic cut-text messages (ISO 8859-1 by the standard, or the
//! encoding chosen on the connection) and the Extended Clipboard pseudo-encoding (UTF-8,
//! zlib-compressed), as described in the community RFB specification.

use flate2::{Compress, Compression, Decompress, FlushCompress, FlushDecompress, Status};

/// Extended clipboard flag bits.
pub mod ext {
    pub const TEXT: u32 = 1;
    pub const CAPS: u32 = 1 << 24;
    pub const REQUEST: u32 = 1 << 25;
    pub const PEEK: u32 = 1 << 26;
    pub const NOTIFY: u32 = 1 << 27;
    pub const PROVIDE: u32 = 1 << 28;
    pub const ACTIONS: u32 = 0xff00_0000;
}

/// Largest clipboard text accepted from or sent to the remote computer.
pub const MAX_TEXT: usize = 1024 * 1024;

/// The connection's "Clipboard encoding" for classic cut text.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TextEncoding {
    Latin1,
    Utf8,
    Utf16,
    Cp1252,
}

impl TextEncoding {
    pub fn from_option(value: Option<&str>) -> Self {
        match value {
            Some("UTF-8") => TextEncoding::Utf8,
            Some("UTF-16") => TextEncoding::Utf16,
            Some("CP1252") => TextEncoding::Cp1252,
            _ => TextEncoding::Latin1,
        }
    }
}

/// Windows-1252 characters for bytes 0x80–0x9F (0 = undefined).
const CP1252_HIGH: [u16; 32] = [
    0x20ac, 0, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6, 0x2030, 0x0160, 0x2039,
    0x0152, 0, 0x017d, 0, 0, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x02dc,
    0x2122, 0x0161, 0x203a, 0x0153, 0, 0x017e, 0x0178,
];

/// Browser text (LF line endings) → classic cut-text bytes.
pub fn encode_text(text: &str, encoding: TextEncoding) -> Vec<u8> {
    match encoding {
        TextEncoding::Utf8 => text.as_bytes().to_vec(),
        TextEncoding::Utf16 => text.encode_utf16().flat_map(u16::to_le_bytes).collect(),
        TextEncoding::Latin1 => text
            .chars()
            .map(|c| u8::try_from(u32::from(c)).unwrap_or(b'?'))
            .collect(),
        TextEncoding::Cp1252 => text
            .chars()
            .map(|c| {
                let code = u32::from(c);
                if code < 0x80 || (0xa0..=0xff).contains(&code) {
                    code as u8
                } else {
                    CP1252_HIGH
                        .iter()
                        .position(|&u| u != 0 && u32::from(u) == code)
                        .map(|i| 0x80 + i as u8)
                        .unwrap_or(b'?')
                }
            })
            .collect(),
    }
}

/// Classic cut-text bytes → text.
pub fn decode_text(bytes: &[u8], encoding: TextEncoding) -> String {
    let text = match encoding {
        TextEncoding::Utf8 => String::from_utf8_lossy(bytes).into_owned(),
        TextEncoding::Utf16 => {
            let units: Vec<u16> = bytes
                .as_chunks::<2>()
                .0
                .iter()
                .map(|p| u16::from_le_bytes(*p))
                .collect();
            String::from_utf16_lossy(&units)
        }
        TextEncoding::Latin1 => bytes.iter().map(|&b| char::from(b)).collect(),
        TextEncoding::Cp1252 => bytes
            .iter()
            .map(|&b| {
                if (0x80..0xa0).contains(&b) {
                    char::from_u32(u32::from(CP1252_HIGH[usize::from(b - 0x80)]))
                        .filter(|c| *c != '\0')
                        .unwrap_or('?')
                } else {
                    char::from(b)
                }
            })
            .collect(),
    };
    text.replace("\r\n", "\n").trim_end_matches('\0').to_owned()
}

/// Extended clipboard: the text payload of a Provide message (zlib: u32 size + UTF-8 text with
/// CRLF line endings and a terminating NUL).
pub fn provide_payload(text: &str) -> Vec<u8> {
    let mut body = text
        .replace("\r\n", "\n")
        .replace('\n', "\r\n")
        .into_bytes();
    body.push(0);
    let mut plain = (body.len() as u32).to_be_bytes().to_vec();
    plain.extend_from_slice(&body);
    let mut z = Compress::new(Compression::default(), true);
    let mut out = Vec::with_capacity(plain.len() / 2 + 64);
    // Sync flush, not finish: libvncserver (x11vnc) rejects a stream that ends (it reports a
    // zlib error), and TigerVNC sends sync-flushed streams itself.
    loop {
        let consumed = z.total_in() as usize;
        if out.capacity() - out.len() < 1024 {
            out.reserve(64 * 1024);
        }
        let before = out.len();
        if z.compress_vec(&plain[consumed..], &mut out, FlushCompress::Sync)
            .is_err()
        {
            return Vec::new();
        }
        if z.total_in() as usize >= plain.len() && out.len() == before {
            break;
        }
        if z.total_in() as usize >= plain.len() && out.capacity() > out.len() {
            break;
        }
    }
    out
}

/// Extended clipboard: reads the text out of a Provide payload with format flags `flags`.
pub fn read_provide(flags: u32, payload: &[u8]) -> Option<String> {
    if flags & ext::TEXT == 0 {
        return None;
    }
    let mut z = Decompress::new(true);
    let mut plain = Vec::with_capacity(4096);
    loop {
        let consumed = z.total_in() as usize;
        if plain.len() > MAX_TEXT + 8 {
            return None;
        }
        if plain.capacity() - plain.len() < 4096 {
            plain.reserve(64 * 1024);
        }
        let before = z.total_out();
        let status = z
            .decompress_vec(&payload[consumed..], &mut plain, FlushDecompress::Sync)
            .ok()?;
        if status == Status::StreamEnd
            || (z.total_in() as usize >= payload.len() && z.total_out() == before)
        {
            break;
        }
    }
    // Text is the first format (lowest bit); its size comes first.
    if plain.len() < 4 {
        return None;
    }
    let size = u32::from_be_bytes([plain[0], plain[1], plain[2], plain[3]]) as usize;
    let body = plain.get(4..4 + size)?;
    let text = String::from_utf8_lossy(body);
    Some(text.replace("\r\n", "\n").trim_end_matches('\0').to_owned())
}

/// Builds a ClientCutText message carrying an extended clipboard payload.
pub fn extended_message(flags: u32, payload: &[u8]) -> Vec<u8> {
    let length = -((4 + payload.len()) as i32);
    let mut out = vec![6, 0, 0, 0];
    out.extend_from_slice(&length.to_be_bytes());
    out.extend_from_slice(&flags.to_be_bytes());
    out.extend_from_slice(payload);
    out
}

/// Our capabilities: text only, every action, up to MAX_TEXT bytes.
pub fn caps_message() -> Vec<u8> {
    let flags = ext::CAPS | ext::REQUEST | ext::PEEK | ext::NOTIFY | ext::PROVIDE | ext::TEXT;
    extended_message(flags, &(MAX_TEXT as u32).to_be_bytes())
}

/// A classic ClientCutText message.
pub fn classic_message(bytes: &[u8]) -> Vec<u8> {
    let mut out = vec![6, 0, 0, 0];
    out.extend_from_slice(&(bytes.len() as u32).to_be_bytes());
    out.extend_from_slice(bytes);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classic_encodings_round_trip() {
        let s = "café €5\nnext";
        assert_eq!(
            decode_text(&encode_text(s, TextEncoding::Utf8), TextEncoding::Utf8),
            s
        );
        assert_eq!(
            decode_text(&encode_text(s, TextEncoding::Utf16), TextEncoding::Utf16),
            s
        );
        assert_eq!(
            decode_text(&encode_text(s, TextEncoding::Cp1252), TextEncoding::Cp1252),
            s
        );
        // Latin-1 has no euro sign.
        assert_eq!(
            decode_text(&encode_text(s, TextEncoding::Latin1), TextEncoding::Latin1),
            "café ?5\nnext"
        );
        assert_eq!(decode_text(b"a\r\nb\0", TextEncoding::Latin1), "a\nb");
    }

    #[test]
    fn provide_round_trip_and_message_shape() {
        let payload = provide_payload("héllo\nworld");
        assert_eq!(
            read_provide(ext::PROVIDE | ext::TEXT, &payload).as_deref(),
            Some("héllo\nworld")
        );
        assert_eq!(read_provide(ext::PROVIDE, &payload), None);
        let m = extended_message(ext::NOTIFY | ext::TEXT, &[]);
        assert_eq!(m[0], 6);
        assert_eq!(i32::from_be_bytes([m[4], m[5], m[6], m[7]]), -4);
        let caps = caps_message();
        assert_eq!(caps.len(), 8 + 4 + 4);
    }
}
