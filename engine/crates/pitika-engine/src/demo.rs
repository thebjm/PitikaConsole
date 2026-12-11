//! The built-in test display: proves the PitikaEngine pipeline end to end (engine → server →
//! browser and back) without any remote computer. It draws a test pattern, reacts to the mouse
//! and keyboard, echoes clipboard text and moves a heartbeat marker twice a second.

use crate::config::StartConfig;
use crate::output::Output;
use crate::session::{Inbox, Outcome, SessionError};
use pitika_protocol::{buttons, Message, CLIPBOARD_TEXT};
use std::sync::mpsc::RecvTimeoutError;
use std::time::Duration;

const BARS: [[u8; 4]; 8] = [
    [235, 235, 235, 255],
    [235, 235, 16, 255],
    [16, 235, 235, 255],
    [16, 235, 16, 255],
    [235, 16, 235, 255],
    [235, 16, 16, 255],
    [16, 16, 235, 255],
    [16, 16, 16, 255],
];
const NAVY: [u8; 4] = [15, 32, 72, 255];
const CYAN: [u8; 4] = [0, 188, 212, 255];
const YELLOW: [u8; 4] = [255, 205, 40, 255];
const BLACK: [u8; 4] = [0, 0, 0, 255];
const WHITE: [u8; 4] = [255, 255, 255, 255];
const HEARTBEAT_STRIP: u16 = 12;
const TILE: u16 = 64;
/// Stop drawing optional things (pointer trail, heartbeat) while the browser is this far behind.
const MAX_UNACKED: u32 = 30;

pub struct Demo<'a> {
    out: &'a Output,
    width: u16,
    height: u16,
    frame: u32,
    acked: u32,
    tick: u16,
}

fn io_err(error: std::io::Error) -> SessionError {
    SessionError::new(
        "output_closed",
        format!("Could not reach the server: {error}"),
    )
}

impl<'a> Demo<'a> {
    pub fn new(out: &'a Output, width: u16, height: u16) -> Self {
        Demo {
            out,
            width,
            height,
            frame: 0,
            acked: 0,
            tick: 0,
        }
    }

    fn send(&self, message: Message) -> Result<(), SessionError> {
        self.out.send(&message).map_err(io_err)
    }

    fn fill(&self, x: u16, y: u16, w: u16, h: u16, rgba: [u8; 4]) -> Result<(), SessionError> {
        if x >= self.width || y >= self.height || w == 0 || h == 0 {
            return Ok(());
        }
        let width = w.min(self.width - x);
        let height = h.min(self.height - y);
        self.send(Message::RectFill {
            x,
            y,
            width,
            height,
            rgba,
        })
    }

    fn end_frame(&mut self) -> Result<(), SessionError> {
        self.frame = self.frame.wrapping_add(1);
        self.send(Message::FrameEnd { frame: self.frame })
    }

    fn behind(&self) -> bool {
        self.frame.wrapping_sub(self.acked) > MAX_UNACKED
    }

    /// Full test pattern: colour bars, a grey gradient (raw pixels), the logo squares and the
    /// heartbeat strip.
    pub fn draw_pattern(&mut self) -> Result<(), SessionError> {
        let (w, h) = (self.width, self.height);
        self.send(Message::Size {
            width: w,
            height: h,
        })?;
        let content = h.saturating_sub(HEARTBEAT_STRIP);
        let bars_h = content / 4 * 3;
        let bar_w = w.div_ceil(8);
        for (i, color) in BARS.iter().enumerate() {
            self.fill(i as u16 * bar_w, 0, bar_w, bars_h, *color)?;
        }
        // Gradient: raw RGBA tiles, so the raw path is exercised too.
        let mut y = bars_h;
        while y < content {
            let th = TILE.min(content - y);
            let mut x = 0;
            while x < w {
                let tw = TILE.min(w - x);
                let mut rgba = Vec::with_capacity(usize::from(tw) * usize::from(th) * 4);
                for _ in 0..th {
                    for dx in 0..tw {
                        let v = ((u32::from(x + dx) * 255) / u32::from(w.max(1))) as u8;
                        rgba.extend_from_slice(&[v, v, v, 255]);
                    }
                }
                self.send(Message::RectRaw {
                    x,
                    y,
                    width: tw,
                    height: th,
                    rgba,
                })?;
                x += tw;
            }
            y += th;
        }
        // Centre squares in PitikaConsole's colours.
        let side = (w.min(bars_h)) / 3;
        let (cx, cy) = (w / 2, bars_h / 2);
        self.fill(
            cx.saturating_sub(side / 2),
            cy.saturating_sub(side / 2),
            side,
            side,
            NAVY,
        )?;
        self.fill(
            cx.saturating_sub(side / 3),
            cy.saturating_sub(side / 3),
            side / 3 * 2,
            side / 3 * 2,
            CYAN,
        )?;
        self.fill(
            cx.saturating_sub(side / 6),
            cy.saturating_sub(side / 6),
            side / 3,
            side / 3,
            YELLOW,
        )?;
        self.fill(0, content, w, HEARTBEAT_STRIP, BLACK)?;
        self.end_frame()
    }

    fn heartbeat(&mut self) -> Result<(), SessionError> {
        if self.behind() {
            return Ok(());
        }
        let strip_y = self.height.saturating_sub(HEARTBEAT_STRIP);
        self.fill(0, strip_y, self.width, HEARTBEAT_STRIP, BLACK)?;
        let step = (self.width / 20).max(1);
        self.tick = (self.tick + 1) % 20;
        self.fill(
            self.tick * step,
            strip_y + 2,
            step,
            HEARTBEAT_STRIP - 4,
            CYAN,
        )?;
        self.end_frame()
    }

    /// React to one browser message. Returns false when the session should end.
    pub fn handle(&mut self, message: Message) -> Result<bool, SessionError> {
        match message {
            Message::Stop => return Ok(false),
            Message::FrameAck { frame } => self.acked = frame,
            Message::Resize { width, height, .. } => {
                self.width = width.clamp(64, 8192);
                self.height = height.clamp(64, 8192);
                self.draw_pattern()?;
            }
            Message::Mouse {
                x,
                y,
                buttons: pressed,
                ..
            } => {
                if pressed & buttons::RIGHT != 0 {
                    self.draw_pattern()?;
                } else if pressed & buttons::LEFT != 0 {
                    self.fill(x.saturating_sub(4), y.saturating_sub(4), 8, 8, YELLOW)?;
                    self.end_frame()?;
                } else if !self.behind() {
                    self.fill(x.saturating_sub(1), y.saturating_sub(1), 3, 3, WHITE)?;
                    self.end_frame()?;
                }
            }
            Message::Key {
                down: true, keysym, ..
            } => {
                if keysym == 0xff1b {
                    self.draw_pattern()?;
                } else {
                    let color = [
                        (keysym * 67 % 256) as u8,
                        (keysym * 131 % 256) as u8,
                        (keysym * 29 % 256) as u8,
                        255,
                    ];
                    self.fill(8, 8, 48, 48, color)?;
                    self.end_frame()?;
                }
            }
            Message::Clipboard {
                kind: CLIPBOARD_TEXT,
                data,
            } => {
                let text = String::from_utf8_lossy(&data);
                let shown: String = text.chars().take(4096).collect();
                let reply = format!("PitikaEngine received: {shown}");
                self.send(Message::Clipboard {
                    kind: CLIPBOARD_TEXT,
                    data: reply.into_bytes(),
                })?;
            }
            _ => {}
        }
        Ok(true)
    }
}

pub fn run(config: &StartConfig, out: &Output, inbox: &Inbox) -> Outcome {
    out.send(&Message::Ready(
        serde_json::json!({ "kind": "display", "width": config.width, "height": config.height })
            .to_string(),
    ))
    .map_err(io_err)?;
    out.log(
        "info",
        &format!("test display {}x{}", config.width, config.height),
    );
    let mut demo = Demo::new(out, config.width, config.height);
    demo.draw_pattern()?;
    loop {
        match inbox.recv_timeout(Duration::from_millis(500)) {
            Ok(message) => {
                if !demo.handle(message)? {
                    return Ok("Test display closed.".into());
                }
            }
            Err(RecvTimeoutError::Timeout) => demo.heartbeat()?,
            Err(RecvTimeoutError::Disconnected) => return Ok("Test display closed.".into()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::output::testing::Capture;

    fn painted(messages: &[Message]) -> Vec<u8> {
        messages.iter().map(Message::opcode).collect()
    }

    #[test]
    fn pattern_covers_the_screen_and_ends_a_frame() {
        let capture = Capture::default();
        let out = capture.output();
        let mut demo = Demo::new(&out, 300, 200);
        demo.draw_pattern().unwrap();
        let messages = capture.messages();
        assert_eq!(
            messages[0],
            Message::Size {
                width: 300,
                height: 200
            }
        );
        assert!(matches!(
            messages.last(),
            Some(Message::FrameEnd { frame: 1 })
        ));
        // Every rectangle stays inside the screen.
        for m in &messages {
            match m {
                Message::RectFill {
                    x,
                    y,
                    width,
                    height,
                    ..
                }
                | Message::RectRaw {
                    x,
                    y,
                    width,
                    height,
                    ..
                } => {
                    assert!(u32::from(*x) + u32::from(*width) <= 300);
                    assert!(u32::from(*y) + u32::from(*height) <= 200);
                }
                _ => {}
            }
        }
        assert!(painted(&messages).contains(&pitika_protocol::op::RECT_RAW));
    }

    #[test]
    fn reacts_to_input_and_echoes_clipboard() {
        let capture = Capture::default();
        let out = capture.output();
        let mut demo = Demo::new(&out, 300, 200);
        assert!(demo
            .handle(Message::Mouse {
                x: 299,
                y: 199,
                buttons: buttons::LEFT,
                wheel_y: 0,
                wheel_x: 0
            })
            .unwrap());
        assert!(demo
            .handle(Message::Key {
                down: true,
                keysym: 0x61,
                code: "KeyA".into()
            })
            .unwrap());
        assert!(demo
            .handle(Message::Clipboard {
                kind: CLIPBOARD_TEXT,
                data: b"hi".to_vec()
            })
            .unwrap());
        assert!(demo
            .handle(Message::Resize {
                width: 400,
                height: 300,
                dpi: 96
            })
            .unwrap());
        assert!(!demo.handle(Message::Stop).unwrap());
        let messages = capture.messages();
        assert!(messages.contains(&Message::Clipboard {
            kind: CLIPBOARD_TEXT,
            data: b"PitikaEngine received: hi".to_vec()
        }));
        assert!(messages.contains(&Message::Size {
            width: 400,
            height: 300
        }));
        // The click at the bottom-right corner was clipped to the screen.
        assert!(messages.iter().any(|m| matches!(
            m,
            Message::RectFill {
                x: 295,
                y: 195,
                width: 5,
                height: 5,
                ..
            }
        )));
    }

    #[test]
    fn skips_optional_drawing_when_the_browser_falls_behind() {
        let capture = Capture::default();
        let out = capture.output();
        let mut demo = Demo::new(&out, 100, 100);
        for _ in 0..40 {
            demo.handle(Message::Mouse {
                x: 5,
                y: 5,
                buttons: buttons::LEFT,
                wheel_y: 0,
                wheel_x: 0,
            })
            .unwrap();
        }
        let before = capture.messages().len();
        demo.heartbeat().unwrap();
        demo.handle(Message::Mouse {
            x: 5,
            y: 5,
            buttons: 0,
            wheel_y: 0,
            wheel_x: 0,
        })
        .unwrap();
        assert_eq!(capture.messages().len(), before);
        demo.handle(Message::FrameAck { frame: 40 }).unwrap();
        demo.heartbeat().unwrap();
        assert!(capture.messages().len() > before);
    }
}
