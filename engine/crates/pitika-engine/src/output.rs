//! Thread-safe writer for messages going to the PitikaConsole server (stdout).

use flate2::write::ZlibEncoder;
use flate2::Compression;
use pitika_protocol::{write_frame, Message, RECT_ZLIB_RGB_SUB};
use std::io::{self, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

/// Rectangles smaller than this many pixels go out raw (compressing them saves next to nothing).
const MIN_COMPRESS_PIXELS: usize = 64;

/// Cloneable handle; every clone writes whole frames to the same sink.
#[derive(Clone)]
pub struct Output {
    sink: Arc<Mutex<Box<dyn Write + Send>>>,
    /// E4: send RECT_RAW pixels as RECT_ZLIB (lossless) when that is smaller.
    compress: Arc<AtomicBool>,
}

impl Output {
    pub fn new(sink: Box<dyn Write + Send>) -> Self {
        Output {
            sink: Arc::new(Mutex::new(sink)),
            compress: Arc::new(AtomicBool::new(false)),
        }
    }

    /// Turn lossless display compression on or off (START `compress`).
    pub fn set_compress(&self, on: bool) {
        self.compress.store(on, Ordering::Relaxed);
    }

    pub fn stdout() -> Self {
        Output::new(Box::new(io::BufWriter::with_capacity(
            256 * 1024,
            io::stdout(),
        )))
    }

    pub fn send(&self, message: &Message) -> io::Result<()> {
        if self.compress.load(Ordering::Relaxed) {
            if let Message::RectRaw {
                x,
                y,
                width,
                height,
                rgba,
            } = message
            {
                if let Some(zlib) = compress_rect(*x, *y, *width, *height, rgba) {
                    return self.write(&zlib);
                }
            }
        }
        self.write(message)
    }

    fn write(&self, message: &Message) -> io::Result<()> {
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

/// The `RECT_ZLIB` form of a raw rectangle (codec [`RECT_ZLIB_RGB_SUB`]), or None when it would
/// not be smaller. Alpha is dropped: desktop pixels are always opaque.
pub fn compress_rect(x: u16, y: u16, width: u16, height: u16, rgba: &[u8]) -> Option<Message> {
    let (w, h) = (usize::from(width), usize::from(height));
    if w * h < MIN_COMPRESS_PIXELS || rgba.len() != w * h * 4 {
        return None;
    }
    let mut filtered = Vec::with_capacity(w * h * 3);
    for row in rgba.chunks_exact(w * 4) {
        let mut prev = [0u8; 3];
        for px in row.as_chunks::<4>().0 {
            filtered.push(px[0].wrapping_sub(prev[0]));
            filtered.push(px[1].wrapping_sub(prev[1]));
            filtered.push(px[2].wrapping_sub(prev[2]));
            prev = [px[0], px[1], px[2]];
        }
    }
    let mut encoder = ZlibEncoder::new(Vec::with_capacity(filtered.len() / 4), Compression::fast());
    encoder.write_all(&filtered).ok()?;
    let data = encoder.finish().ok()?;
    if data.len() + 9 >= rgba.len() {
        return None;
    }
    Some(Message::RectZlib {
        x,
        y,
        width,
        height,
        codec: RECT_ZLIB_RGB_SUB,
        data,
    })
}

#[cfg(test)]
mod compress_tests {
    use super::*;
    use flate2::read::ZlibDecoder;
    use std::io::Read;

    #[test]
    fn compresses_losslessly() {
        let (w, h) = (40u16, 20u16);
        let mut rgba = Vec::new();
        for i in 0..(w as usize * h as usize) {
            rgba.extend_from_slice(&[(i % 7) as u8 * 30, 200, (i / 40) as u8, 255]);
        }
        let Some(Message::RectZlib {
            codec, data, width, ..
        }) = compress_rect(5, 6, w, h, &rgba)
        else {
            panic!("expected RECT_ZLIB");
        };
        assert_eq!((codec, width), (RECT_ZLIB_RGB_SUB, w));
        let mut plain = Vec::new();
        ZlibDecoder::new(&data[..]).read_to_end(&mut plain).unwrap();
        // Undo the filter and compare with the original pixels.
        let mut back = Vec::new();
        for row in plain.chunks_exact(w as usize * 3) {
            let mut prev = [0u8; 3];
            for px in row.as_chunks::<3>().0 {
                let p = [
                    px[0].wrapping_add(prev[0]),
                    px[1].wrapping_add(prev[1]),
                    px[2].wrapping_add(prev[2]),
                ];
                back.extend_from_slice(&[p[0], p[1], p[2], 255]);
                prev = p;
            }
        }
        assert_eq!(back, rgba);
    }

    #[test]
    fn tiny_rects_stay_raw() {
        assert!(compress_rect(0, 0, 2, 2, &[0; 16]).is_none());
    }

    #[test]
    fn output_switches_on_request() {
        let capture = testing::Capture::default();
        let out = capture.output();
        let raw = Message::RectRaw {
            x: 0,
            y: 0,
            width: 32,
            height: 32,
            rgba: vec![9; 32 * 32 * 4],
        };
        out.send(&raw).unwrap();
        out.set_compress(true);
        out.send(&raw).unwrap();
        let got = capture.messages();
        assert_eq!(got[0], raw);
        assert!(matches!(got[1], Message::RectZlib { .. }));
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
