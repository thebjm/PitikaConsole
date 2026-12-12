//! Pixel formats (RFC 6143 §7.4) and the byte-reading helpers the VNC module shares.
//!
//! PitikaEngine always chooses the pixel format itself (SetPixelFormat right after the
//! handshake), so only little-endian true-colour formats are ever decoded: 32 bits per pixel
//! (depth 24, the default), 16 bits (RGB 5-6-5) and 8 bits (BGR 2-3-3) for slow links.

use std::io::{self, Read};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PixelFormat {
    pub bits_per_pixel: u8,
    pub depth: u8,
    pub big_endian: bool,
    pub true_colour: bool,
    pub red_max: u16,
    pub green_max: u16,
    pub blue_max: u16,
    pub red_shift: u8,
    pub green_shift: u8,
    pub blue_shift: u8,
}

impl PixelFormat {
    /// 32 bits per pixel, depth 24: bytes B, G, R, unused on the wire.
    pub const RGB888: PixelFormat = PixelFormat {
        bits_per_pixel: 32,
        depth: 24,
        big_endian: false,
        true_colour: true,
        red_max: 255,
        green_max: 255,
        blue_max: 255,
        red_shift: 16,
        green_shift: 8,
        blue_shift: 0,
    };
    /// 16 bits per pixel, RGB 5-6-5.
    pub const RGB565: PixelFormat = PixelFormat {
        bits_per_pixel: 16,
        depth: 16,
        big_endian: false,
        true_colour: true,
        red_max: 31,
        green_max: 63,
        blue_max: 31,
        red_shift: 11,
        green_shift: 5,
        blue_shift: 0,
    };
    /// 8 bits per pixel, BGR 2-3-3 (256 colours).
    pub const BGR233: PixelFormat = PixelFormat {
        bits_per_pixel: 8,
        depth: 8,
        big_endian: false,
        true_colour: true,
        red_max: 7,
        green_max: 7,
        blue_max: 3,
        red_shift: 0,
        green_shift: 3,
        blue_shift: 6,
    };

    /// The format for the connection's "Colour depth" setting.
    pub fn for_depth(depth: u64) -> PixelFormat {
        match depth {
            8 => PixelFormat::BGR233,
            15 | 16 => PixelFormat::RGB565,
            _ => PixelFormat::RGB888,
        }
    }

    pub fn parse(bytes: &[u8; 16]) -> PixelFormat {
        PixelFormat {
            bits_per_pixel: bytes[0],
            depth: bytes[1],
            big_endian: bytes[2] != 0,
            true_colour: bytes[3] != 0,
            red_max: u16::from_be_bytes([bytes[4], bytes[5]]),
            green_max: u16::from_be_bytes([bytes[6], bytes[7]]),
            blue_max: u16::from_be_bytes([bytes[8], bytes[9]]),
            red_shift: bytes[10],
            green_shift: bytes[11],
            blue_shift: bytes[12],
        }
    }

    pub fn encode(&self) -> [u8; 16] {
        let mut b = [0u8; 16];
        b[0] = self.bits_per_pixel;
        b[1] = self.depth;
        b[2] = u8::from(self.big_endian);
        b[3] = u8::from(self.true_colour);
        b[4..6].copy_from_slice(&self.red_max.to_be_bytes());
        b[6..8].copy_from_slice(&self.green_max.to_be_bytes());
        b[8..10].copy_from_slice(&self.blue_max.to_be_bytes());
        b[10] = self.red_shift;
        b[11] = self.green_shift;
        b[12] = self.blue_shift;
        b
    }

    /// Bytes per pixel on the wire.
    pub fn bytes(&self) -> usize {
        usize::from(self.bits_per_pixel / 8).max(1)
    }

    /// Bytes per "compressed pixel" in ZRLE (CPIXEL) and Tight (TPIXEL): 3 for 32-bit pixels
    /// whose colour fits in 24 bits, otherwise the full pixel.
    pub fn compact_bytes(&self) -> usize {
        if self.bits_per_pixel == 32 && self.depth <= 24 && self.colours_in_low_bytes() {
            3
        } else {
            self.bytes()
        }
    }

    fn colours_in_low_bytes(&self) -> bool {
        let top = |max: u16, shift: u8| u32::from(max) << shift;
        (top(self.red_max, self.red_shift)
            | top(self.green_max, self.green_shift)
            | top(self.blue_max, self.blue_shift))
            < (1 << 24)
    }

    /// The pixel value in `bytes` (exactly `self.bytes()` long).
    pub fn value(&self, bytes: &[u8]) -> u32 {
        match bytes.len() {
            1 => u32::from(bytes[0]),
            2 if self.big_endian => u32::from(u16::from_be_bytes([bytes[0], bytes[1]])),
            2 => u32::from(u16::from_le_bytes([bytes[0], bytes[1]])),
            4 if self.big_endian => u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]),
            4 => u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]),
            _ => 0,
        }
    }

    /// RGBA for a pixel value.
    pub fn rgba(&self, value: u32) -> [u8; 4] {
        let channel = |shift: u8, max: u16| -> u8 {
            let max = u32::from(max.max(1));
            let v = (value >> shift) & max;
            ((v * 255 + max / 2) / max) as u8
        };
        [
            channel(self.red_shift, self.red_max),
            channel(self.green_shift, self.green_max),
            channel(self.blue_shift, self.blue_max),
            255,
        ]
    }

    /// RGBA for one full wire pixel.
    pub fn pixel(&self, bytes: &[u8]) -> [u8; 4] {
        self.rgba(self.value(bytes))
    }

    /// RGBA for a ZRLE CPIXEL (`compact_bytes()` long; little-endian low bytes when 3).
    pub fn cpixel(&self, bytes: &[u8]) -> [u8; 4] {
        if bytes.len() == 3 {
            self.rgba(u32::from_le_bytes([bytes[0], bytes[1], bytes[2], 0]))
        } else {
            self.pixel(bytes)
        }
    }

    /// RGBA for a Tight TPIXEL: when 3 bytes they are red, green, blue in that order.
    pub fn tpixel(&self, bytes: &[u8]) -> [u8; 4] {
        if bytes.len() == 3 {
            [bytes[0], bytes[1], bytes[2], 255]
        } else {
            self.pixel(bytes)
        }
    }
}

/// Big-endian reads for RFB messages.
pub trait WireRead: Read {
    fn u8(&mut self) -> io::Result<u8> {
        let mut b = [0u8; 1];
        self.read_exact(&mut b)?;
        Ok(b[0])
    }
    fn u16(&mut self) -> io::Result<u16> {
        let mut b = [0u8; 2];
        self.read_exact(&mut b)?;
        Ok(u16::from_be_bytes(b))
    }
    fn u32(&mut self) -> io::Result<u32> {
        let mut b = [0u8; 4];
        self.read_exact(&mut b)?;
        Ok(u32::from_be_bytes(b))
    }
    fn i32(&mut self) -> io::Result<i32> {
        Ok(self.u32()? as i32)
    }
    fn take_vec(&mut self, len: usize) -> io::Result<Vec<u8>> {
        let mut v = vec![0u8; len];
        self.read_exact(&mut v)?;
        Ok(v)
    }
    fn skip(&mut self, mut len: usize) -> io::Result<()> {
        let mut scratch = [0u8; 4096];
        while len > 0 {
            let n = len.min(scratch.len());
            self.read_exact(&mut scratch[..n])?;
            len -= n;
        }
        Ok(())
    }
}

impl<R: Read + ?Sized> WireRead for R {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_round_trip_and_convert() {
        for pf in [
            PixelFormat::RGB888,
            PixelFormat::RGB565,
            PixelFormat::BGR233,
        ] {
            assert_eq!(PixelFormat::parse(&pf.encode()), pf);
        }
        let pf = PixelFormat::RGB888;
        assert_eq!(pf.bytes(), 4);
        assert_eq!(pf.compact_bytes(), 3);
        // Wire bytes B, G, R, X.
        assert_eq!(pf.pixel(&[0x10, 0x20, 0x30, 0]), [0x30, 0x20, 0x10, 255]);
        assert_eq!(pf.cpixel(&[0x10, 0x20, 0x30]), [0x30, 0x20, 0x10, 255]);
        assert_eq!(pf.tpixel(&[0x30, 0x20, 0x10]), [0x30, 0x20, 0x10, 255]);
        let p565 = PixelFormat::RGB565;
        assert_eq!(p565.compact_bytes(), 2);
        assert_eq!(p565.pixel(&0xffffu16.to_le_bytes()), [255, 255, 255, 255]);
        assert_eq!(p565.pixel(&0xf800u16.to_le_bytes()), [255, 0, 0, 255]);
        let p8 = PixelFormat::BGR233;
        assert_eq!(p8.pixel(&[0b11_000_000]), [0, 0, 255, 255]);
        assert_eq!(p8.pixel(&[0b00_000_111]), [255, 0, 0, 255]);
    }
}
