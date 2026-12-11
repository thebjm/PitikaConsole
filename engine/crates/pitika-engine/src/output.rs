//! Thread-safe writer for messages going to the PitikaConsole server (stdout).

use pitika_protocol::{write_frame, Message};
use std::io::{self, Write};
use std::sync::{Arc, Mutex};

/// Cloneable handle; every clone writes whole frames to the same sink.
#[derive(Clone)]
pub struct Output {
    sink: Arc<Mutex<Box<dyn Write + Send>>>,
}

impl Output {
    pub fn new(sink: Box<dyn Write + Send>) -> Self {
        Output {
            sink: Arc::new(Mutex::new(sink)),
        }
    }

    pub fn stdout() -> Self {
        Output::new(Box::new(io::BufWriter::with_capacity(
            256 * 1024,
            io::stdout(),
        )))
    }

    pub fn send(&self, message: &Message) -> io::Result<()> {
        let mut sink = self
            .sink
            .lock()
            .map_err(|_| io::Error::other("output lock poisoned"))?;
        write_frame(&mut *sink, message)
    }

    /// Diagnostic line for the server log. Never pass secrets or user input here.
    pub fn log(&self, level: &str, message: &str) {
        let json = serde_json::json!({ "level": level, "message": message }).to_string();
        let _ = self.send(&Message::Log(json));
    }
}

#[cfg(test)]
pub mod testing {
    use super::*;

    /// Collects encoded frames in memory for tests.
    #[derive(Clone, Default)]
    pub struct Capture(pub Arc<Mutex<Vec<u8>>>);

    impl Write for Capture {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(buf);
            Ok(buf.len())
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    impl Capture {
        pub fn output(&self) -> Output {
            Output::new(Box::new(self.clone()))
        }
        pub fn messages(&self) -> Vec<Message> {
            let bytes = self.0.lock().unwrap().clone();
            let mut cursor = io::Cursor::new(bytes);
            let mut out = Vec::new();
            while let Some(m) = pitika_protocol::read_frame(&mut cursor).unwrap() {
                out.push(m);
            }
            out
        }
    }
}
