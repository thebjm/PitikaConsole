//! Text clipboard over the RDP clipboard channel (CLIPRDR, [MS-RDPECLIP]).
//!
//! IronRDP's `Cliprdr` channel calls a backend when the remote computer copies something, asks
//! for our clipboard, or delivers the text we asked for. This backend only queues those events;
//! the session loop answers them (it owns the connection). Text (UTF-16 "Unicode text", or plain
//! "Text" from very old servers) and, since E4, images (Windows DIB, carried to the browser as
//! PNG) are supported; files are not.

use ironrdp_cliprdr::backend::CliprdrBackend;
use ironrdp_cliprdr::pdu::{
    ClipboardFormat, ClipboardFormatId, ClipboardGeneralCapabilityFlags, FileContentsRequest,
    FileContentsResponse, FormatDataRequest, FormatDataResponse, LockDataId,
};
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

/// Largest clipboard text passed either way (characters beyond it are dropped).
pub const MAX_TEXT: usize = 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClipEvent {
    /// The channel wants our format list (start-up): announce what we have.
    AnnounceLocal,
    /// The remote computer copied something; these formats are on offer.
    RemoteCopy(Vec<ClipboardFormatId>),
    /// The remote computer pastes and wants our clipboard in this format.
    DataRequest(ClipboardFormatId),
    /// The text we asked for (already decoded); `None` when the remote could not provide it.
    RemoteText(Option<String>),
    /// The image we asked for, as PNG; `None` when it could not be read or is too large.
    RemoteImage(Option<Vec<u8>>),
}

/// Events shared between the backend (inside IronRDP) and the session loop.
pub type ClipQueue = Arc<Mutex<VecDeque<ClipEvent>>>;

#[derive(Debug)]
pub struct QueueBackend {
    queue: ClipQueue,
    /// The format of the paste we asked for, to decode the answer.
    pub requested: Option<ClipboardFormatId>,
}

impl QueueBackend {
    pub fn new(queue: ClipQueue) -> Self {
        QueueBackend {
            queue,
            requested: None,
        }
    }

    fn push(&self, event: ClipEvent) {
        if let Ok(mut q) = self.queue.lock() {
            // A stuck loop must not grow this without bound.
            if q.len() < 64 {
                q.push_back(event);
            }
        }
    }
}

ironrdp_core::impl_as_any!(QueueBackend);

/// Browser text with Windows (CRLF) line endings, as CF_UNICODETEXT/CF_TEXT expect.
/// Browsers hand us LF only, and Windows apps (cmd, PowerShell, older Notepad) paste
/// LF-only text as one line, so multi-line commands collapse together.
pub fn windows_line_endings(text: &str) -> String {
    text.replace("\r\n", "\n").replace('\n', "\r\n")
}

/// Decode a format data answer. Unicode text is UTF-16LE with a trailing NUL; plain text is
/// treated as Latin-1 (the Windows ANSI code page differs per locale; this is the safe subset).
pub fn decode_text(format: ClipboardFormatId, data: &[u8]) -> String {
    let mut text = if format == ClipboardFormatId::CF_UNICODETEXT {
        let units: Vec<u16> = data
            .as_chunks::<2>()
            .0
            .iter()
            .map(|c| u16::from_le_bytes(*c))
            .take_while(|u| *u != 0)
            .collect();
        String::from_utf16_lossy(&units)
    } else {
        data.iter()
            .take_while(|b| **b != 0)
            .map(|b| char::from(*b))
            .collect()
    };
    // The browser side works in LF; Windows clipboard text arrives as CRLF.
    let mut text = text.replace("\r\n", "\n");
    if text.len() > MAX_TEXT {
        let mut cut = MAX_TEXT;
        while !text.is_char_boundary(cut) {
            cut -= 1;
        }
        text.truncate(cut);
    }
    text
}

/// Pick what to fetch when the remote copies: text when offered, otherwise an image.
pub fn pick_format(formats: &[ClipboardFormatId]) -> Option<ClipboardFormatId> {
    pick_text(formats).or_else(|| {
        [ClipboardFormatId::CF_DIB, ClipboardFormatId::CF_DIBV5]
            .into_iter()
            .find(|f| formats.contains(f))
    })
}

/// True for the image formats [`pick_format`] may choose.
pub fn is_image(format: ClipboardFormatId) -> bool {
    format == ClipboardFormatId::CF_DIB || format == ClipboardFormatId::CF_DIBV5
}

/// A Windows DIB from the clipboard as PNG (None when unreadable or over the size limits).
pub fn dib_to_png(dib: &[u8]) -> Option<Vec<u8>> {
    let (w, h, rgba) = crate::image::dib_to_rgba(dib)?;
    crate::image::encode_png(w, h, &rgba).filter(|png| png.len() <= crate::image::MAX_PNG_BYTES)
}

/// Pick the best text format the remote offers.
pub fn pick_text(formats: &[ClipboardFormatId]) -> Option<ClipboardFormatId> {
    if formats.contains(&ClipboardFormatId::CF_UNICODETEXT) {
        Some(ClipboardFormatId::CF_UNICODETEXT)
    } else if formats.contains(&ClipboardFormatId::CF_TEXT) {
        Some(ClipboardFormatId::CF_TEXT)
    } else {
        None
    }
}

impl CliprdrBackend for QueueBackend {
    fn temporary_directory(&self) -> &str {
        ".pitikaengine-cliprdr"
    }

    fn client_capabilities(&self) -> ClipboardGeneralCapabilityFlags {
        // Long format names are required by modern servers; no file streams (E4).
        ClipboardGeneralCapabilityFlags::USE_LONG_FORMAT_NAMES
    }

    fn on_ready(&mut self) {}

    fn on_request_format_list(&mut self) {
        self.push(ClipEvent::AnnounceLocal);
    }

    fn on_process_negotiated_capabilities(
        &mut self,
        _capabilities: ClipboardGeneralCapabilityFlags,
    ) {
    }

    fn on_remote_copy(&mut self, available_formats: &[ClipboardFormat]) {
        let ids = available_formats.iter().map(ClipboardFormat::id).collect();
        self.push(ClipEvent::RemoteCopy(ids));
    }

    fn on_format_data_request(&mut self, request: FormatDataRequest) {
        self.push(ClipEvent::DataRequest(request.format));
    }

    fn on_format_data_response(&mut self, response: FormatDataResponse<'_>) {
        let format = self.requested.take();
        let event = match format {
            Some(format) if is_image(format) => ClipEvent::RemoteImage(
                (!response.is_error())
                    .then(|| dib_to_png(response.data()))
                    .flatten(),
            ),
            Some(format) if !response.is_error() => {
                ClipEvent::RemoteText(Some(decode_text(format, response.data())))
            }
            _ => ClipEvent::RemoteText(None),
        };
        self.push(event);
    }

    fn on_file_contents_request(&mut self, _request: FileContentsRequest) {}

    fn on_file_contents_response(&mut self, _response: FileContentsResponse<'_>) {}

    fn on_lock(&mut self, _data_id: LockDataId) {}

    fn on_unlock(&mut self, _data_id: LockDataId) {}
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_unicode_and_plain_text() {
        let utf16: Vec<u8> = "héllo €\0junk"
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect();
        assert_eq!(
            decode_text(ClipboardFormatId::CF_UNICODETEXT, &utf16),
            "héllo €"
        );
        assert_eq!(
            decode_text(ClipboardFormatId::CF_TEXT, b"caf\xe9\0x"),
            "café"
        );
    }

    #[test]
    fn line_endings_round_trip() {
        // Browser LF becomes Windows CRLF on the way out (no doubling existing CRLF)…
        assert_eq!(
            windows_line_endings("ipconfig\nping 10.0.0.1\r\nroute print"),
            "ipconfig\r\nping 10.0.0.1\r\nroute print"
        );
        // …and remote CRLF comes back as LF.
        let utf16: Vec<u8> = "one\r\ntwo\0"
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect();
        assert_eq!(
            decode_text(ClipboardFormatId::CF_UNICODETEXT, &utf16),
            "one\ntwo"
        );
    }

    #[test]
    fn prefers_unicode_text() {
        let both = [
            ClipboardFormatId::CF_TEXT,
            ClipboardFormatId::CF_UNICODETEXT,
        ];
        assert_eq!(pick_text(&both), Some(ClipboardFormatId::CF_UNICODETEXT));
        assert_eq!(
            pick_text(&[ClipboardFormatId::CF_TEXT]),
            Some(ClipboardFormatId::CF_TEXT)
        );
        assert_eq!(pick_text(&[ClipboardFormatId::new(49_000)]), None);
    }

    #[test]
    fn picks_images_when_there_is_no_text() {
        let dib = ClipboardFormatId::CF_DIB;
        assert_eq!(
            pick_format(&[dib, ClipboardFormatId::CF_UNICODETEXT]),
            Some(ClipboardFormatId::CF_UNICODETEXT)
        );
        assert_eq!(pick_format(&[ClipboardFormatId::CF_DIBV5, dib]), Some(dib));
        assert_eq!(pick_format(&[ClipboardFormatId::new(49_000)]), None);
    }

    #[test]
    fn image_answers_become_png() {
        let queue = ClipQueue::default();
        let mut backend = QueueBackend::new(Arc::clone(&queue));
        backend.requested = Some(ClipboardFormatId::CF_DIB);
        let dib = crate::image::rgba_to_dib(2, 1, &[1, 2, 3, 255, 4, 5, 6, 255]).unwrap();
        backend.on_format_data_response(FormatDataResponse::new_data(dib));
        let event = queue.lock().unwrap().pop_front().unwrap();
        let ClipEvent::RemoteImage(Some(png)) = event else {
            panic!("expected an image");
        };
        assert_eq!(
            crate::image::decode_png(&png),
            Some((2, 1, vec![1, 2, 3, 255, 4, 5, 6, 255]))
        );
    }

    #[test]
    fn queues_events() {
        let queue = ClipQueue::default();
        let mut backend = QueueBackend::new(Arc::clone(&queue));
        backend.on_request_format_list();
        backend.requested = Some(ClipboardFormatId::CF_UNICODETEXT);
        backend.on_format_data_response(FormatDataResponse::new_data(vec![0x41, 0, 0, 0]));
        let events: Vec<_> = queue.lock().unwrap().drain(..).collect();
        assert_eq!(
            events,
            vec![
                ClipEvent::AnnounceLocal,
                ClipEvent::RemoteText(Some("A".into()))
            ]
        );
    }
}
