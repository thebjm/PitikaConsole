//! Text clipboard over the RDP clipboard channel (CLIPRDR, [MS-RDPECLIP]).
//!
//! IronRDP's `Cliprdr` channel calls a backend when the remote computer copies something, asks
//! for our clipboard, or delivers the text we asked for. This backend only queues those events;
//! the session loop answers them (it owns the connection). Only text is carried (UTF-16 "Unicode
//! text", or plain "Text" from very old servers); images and files are not (phase E4).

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
    if text.len() > MAX_TEXT {
        let mut cut = MAX_TEXT;
        while !text.is_char_boundary(cut) {
            cut -= 1;
        }
        text.truncate(cut);
    }
    text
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
        let text = match format {
            Some(format) if !response.is_error() => Some(decode_text(format, response.data())),
            _ => None,
        };
        self.push(ClipEvent::RemoteText(text));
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
