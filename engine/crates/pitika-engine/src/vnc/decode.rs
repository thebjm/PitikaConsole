//! Rectangle decoders for RFB framebuffer updates (RFC 6143 §7.7 and the community RFB
//! specification for Tight, ZRLE's tiles and the pseudo-encodings), written for PitikaEngine.
//!
//! Every decoder turns one rectangle into PitikaEngine display messages (`RECT_RAW`,
//! `RECT_FILL`, `RECT_COPY`, `CURSOR`) that the browser draws in order.

use super::pixel::{PixelFormat, WireRead};
use flate2::{Decompress, FlushDecompress, Status};
use pitika_protocol::Message;
use std::io::{self, Read};

pub mod encoding {
    pub const RAW: i32 = 0;
    pub const COPY_RECT: i32 = 1;
    pub const RRE: i32 = 2;
    pub const HEXTILE: i32 = 5;
    pub const TIGHT: i32 = 7;
    pub const ZRLE: i32 = 16;
    /// Tight JPEG quality 0–9 is -32 + level.
    pub const JPEG_QUALITY_0: i32 = -32;
    /// Tight/ZRLE compression level 0–9 is -256 + level.
    pub const COMPRESS_LEVEL_0: i32 = -256;
    pub const DESKTOP_SIZE: i32 = -223;
    pub const LAST_RECT: i32 = -224;
    pub const CURSOR: i32 = -239;
    pub const EXTENDED_DESKTOP_SIZE: i32 = -308;
    pub const EXTENDED_CLIPBOARD: i32 = 0xc0a1_e5ce_u32 as i32;
}

/// Largest single image message sent to the browser (rows are split to stay under it).
const MAX_IMAGE_MESSAGE: usize = 1024 * 1024;
/// Compressed data larger than this in one rectangle is treated as a broken stream.
const MAX_COMPRESSED: usize = 64 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Rect {
    pub x: u16,
    pub y: u16,
    pub w: u16,
    pub h: u16,
    pub encoding: i32,
}

/// One monitor in an ExtendedDesktopSize layout.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Screen {
    pub id: u32,
    pub x: u16,
    pub y: u16,
    pub w: u16,
    pub h: u16,
    pub flags: u32,
}

/// What a rectangle turned into.
#[derive(Debug, PartialEq)]
pub enum Decoded {
    Draw(Message),
    /// The desktop size changed (DesktopSize or ExtendedDesktopSize).
    Size {
        width: u16,
        height: u16,
        /// For ExtendedDesktopSize: the reason (0 server, 1 this client, 2 another client),
        /// status (0 = success) and the screen layout.
        extended: Option<(u16, u16, Vec<Screen>)>,
    },
    /// No more rectangles in this update (LastRect).
    LastRect,
}

pub fn invalid(message: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message.into())
}

/// Turns an RGBA image into draw messages: one `RECT_FILL` when every pixel is the same
/// colour, otherwise `RECT_RAW` strips of at most 1 MiB.
pub fn image(x: u16, y: u16, w: u16, h: u16, rgba: Vec<u8>, out: &mut Vec<Decoded>) {
    if w == 0 || h == 0 {
        return;
    }
    let first = [rgba[0], rgba[1], rgba[2], rgba[3]];
    if rgba.as_chunks::<4>().0.iter().all(|p| *p == first) {
        out.push(Decoded::Draw(Message::RectFill {
            x,
            y,
            width: w,
            height: h,
            rgba: first,
        }));
        return;
    }
    let row = usize::from(w) * 4;
    let rows_per = (MAX_IMAGE_MESSAGE / row).clamp(1, usize::from(h));
    if rows_per >= usize::from(h) {
        out.push(Decoded::Draw(Message::RectRaw {
            x,
            y,
            width: w,
            height: h,
            rgba,
        }));
        return;
    }
    let mut top = 0usize;
    while top < usize::from(h) {
        let n = rows_per.min(usize::from(h) - top);
        out.push(Decoded::Draw(Message::RectRaw {
            x,
            y: y + top as u16,
            width: w,
            height: n as u16,
            rgba: rgba[top * row..(top + n) * row].to_vec(),
        }));
        top += n;
    }
}

fn fill(buf: &mut [u8], stride: usize, x: usize, y: usize, w: usize, h: usize, c: [u8; 4]) {
    for row in y..y + h {
        let start = (row * stride + x) * 4;
        for px in buf[start..start + w * 4].as_chunks_mut::<4>().0 {
            px.copy_from_slice(&c);
        }
    }
}

/// Reads a Tight "compact length" (1–3 bytes, 7 bits each, low bits first).
pub fn compact_length<R: Read + ?Sized>(r: &mut R) -> io::Result<usize> {
    let mut value = 0usize;
    for i in 0..3 {
        let b = r.u8()?;
        if i == 2 {
            value |= usize::from(b) << 14;
            break;
        }
        value |= usize::from(b & 0x7f) << (7 * i);
        if b & 0x80 == 0 {
            break;
        }
    }
    Ok(value)
}

/// Inflates `input` with a persistent zlib stream until the input is used up (ZRLE) or
/// `expected` bytes came out (Tight).
fn inflate(stream: &mut Decompress, input: &[u8], expected: Option<usize>) -> io::Result<Vec<u8>> {
    let mut out = Vec::with_capacity(expected.unwrap_or(input.len() * 4).min(MAX_COMPRESSED));
    let mut offset = 0usize;
    loop {
        if let Some(want) = expected {
            if out.len() >= want {
                break;
            }
        }
        if out.capacity() - out.len() < 64 * 1024 {
            out.reserve(256 * 1024);
        }
        if out.len() > MAX_COMPRESSED {
            return Err(invalid("decompressed rectangle too large"));
        }
        let before_in = stream.total_in();
        let before_out = stream.total_out();
        let status = stream
            .decompress_vec(&input[offset..], &mut out, FlushDecompress::Sync)
            .map_err(|_| invalid("compressed data is corrupt"))?;
        offset += (stream.total_in() - before_in) as usize;
        let produced = stream.total_out() - before_out;
        if status == Status::StreamEnd {
            break;
        }
        if offset >= input.len() && produced == 0 {
            break;
        }
    }
    if let Some(want) = expected {
        if out.len() < want {
            return Err(invalid("compressed data ended early"));
        }
        out.truncate(want);
    }
    Ok(out)
}

/// Per-connection decoder state (zlib streams live as long as the connection).
pub struct Decoder {
    pub pf: PixelFormat,
    zrle: Decompress,
    tight: [Decompress; 4],
}

impl Decoder {
    pub fn new(pf: PixelFormat) -> Self {
        Decoder {
            pf,
            zrle: Decompress::new(true),
            tight: [
                Decompress::new(true),
                Decompress::new(true),
                Decompress::new(true),
                Decompress::new(true),
            ],
        }
    }

    /// Decodes one rectangle. Drawing rectangles must already be checked to lie inside the
    /// framebuffer.
    pub fn rect<R: Read>(
        &mut self,
        r: &mut R,
        rect: Rect,
        out: &mut Vec<Decoded>,
    ) -> io::Result<()> {
        match rect.encoding {
            encoding::RAW => self.raw(r, rect, out),
            encoding::COPY_RECT => {
                let src_x = r.u16()?;
                let src_y = r.u16()?;
                out.push(Decoded::Draw(Message::RectCopy {
                    src_x,
                    src_y,
                    width: rect.w,
                    height: rect.h,
                    dst_x: rect.x,
                    dst_y: rect.y,
                }));
                Ok(())
            }
            encoding::RRE => self.rre(r, rect, out),
            encoding::HEXTILE => self.hextile(r, rect, out),
            encoding::ZRLE => self.zrle(r, rect, out),
            encoding::TIGHT => self.tight(r, rect, out),
            encoding::CURSOR => self.cursor(r, rect, out),
            encoding::DESKTOP_SIZE => {
                out.push(Decoded::Size {
                    width: rect.w,
                    height: rect.h,
                    extended: None,
                });
                Ok(())
            }
            encoding::EXTENDED_DESKTOP_SIZE => {
                let count = r.u8()?;
                r.skip(3)?;
                let mut screens = Vec::with_capacity(usize::from(count));
                for _ in 0..count {
                    screens.push(Screen {
                        id: r.u32()?,
                        x: r.u16()?,
                        y: r.u16()?,
                        w: r.u16()?,
                        h: r.u16()?,
                        flags: r.u32()?,
                    });
                }
                out.push(Decoded::Size {
                    width: rect.w,
                    height: rect.h,
                    extended: Some((rect.x, rect.y, screens)),
                });
                Ok(())
            }
            encoding::LAST_RECT => {
                out.push(Decoded::LastRect);
                Ok(())
            }
            other => Err(invalid(format!(
                "the VNC server used encoding {other}, which was not requested"
            ))),
        }
    }

    fn read_pixels<R: Read>(&self, r: &mut R, count: usize) -> io::Result<Vec<u8>> {
        let bpp = self.pf.bytes();
        let raw = r.take_vec(count * bpp)?;
        let mut rgba = Vec::with_capacity(count * 4);
        for px in raw.chunks_exact(bpp) {
            rgba.extend_from_slice(&self.pf.pixel(px));
        }
        Ok(rgba)
    }

    fn raw<R: Read>(&mut self, r: &mut R, rect: Rect, out: &mut Vec<Decoded>) -> io::Result<()> {
        let rgba = self.read_pixels(r, usize::from(rect.w) * usize::from(rect.h))?;
        image(rect.x, rect.y, rect.w, rect.h, rgba, out);
        Ok(())
    }

    fn one_pixel<R: Read>(&self, r: &mut R) -> io::Result<[u8; 4]> {
        let b = r.take_vec(self.pf.bytes())?;
        Ok(self.pf.pixel(&b))
    }

    fn rre<R: Read>(&mut self, r: &mut R, rect: Rect, out: &mut Vec<Decoded>) -> io::Result<()> {
        let count = r.u32()? as usize;
        if count > usize::from(rect.w) * usize::from(rect.h) {
            return Err(invalid("RRE rectangle has too many subrectangles"));
        }
        let background = self.one_pixel(r)?;
        let (w, h) = (usize::from(rect.w), usize::from(rect.h));
        let mut buf = vec![0u8; w * h * 4];
        fill(&mut buf, w, 0, 0, w, h, background);
        for _ in 0..count {
            let colour = self.one_pixel(r)?;
            let (sx, sy, sw, sh) = (
                usize::from(r.u16()?),
                usize::from(r.u16()?),
                usize::from(r.u16()?),
                usize::from(r.u16()?),
            );
            if sx + sw > w || sy + sh > h {
                return Err(invalid("RRE subrectangle outside its rectangle"));
            }
            fill(&mut buf, w, sx, sy, sw, sh, colour);
        }
        image(rect.x, rect.y, rect.w, rect.h, buf, out);
        Ok(())
    }

    fn hextile<R: Read>(
        &mut self,
        r: &mut R,
        rect: Rect,
        out: &mut Vec<Decoded>,
    ) -> io::Result<()> {
        const RAW: u8 = 1;
        const BACKGROUND: u8 = 2;
        const FOREGROUND: u8 = 4;
        const ANY_SUBRECTS: u8 = 8;
        const COLOURED: u8 = 16;
        let (w, h) = (usize::from(rect.w), usize::from(rect.h));
        let mut buf = vec![0u8; w * h * 4];
        let mut background = [0, 0, 0, 255];
        let mut foreground = [255, 255, 255, 255];
        let bpp = self.pf.bytes();
        let mut ty = 0;
        while ty < h {
            let th = 16.min(h - ty);
            let mut tx = 0;
            while tx < w {
                let tw = 16.min(w - tx);
                let flags = r.u8()?;
                if flags & RAW != 0 {
                    let raw = r.take_vec(tw * th * bpp)?;
                    for (i, px) in raw.chunks_exact(bpp).enumerate() {
                        let (px_x, px_y) = (tx + i % tw, ty + i / tw);
                        let at = (px_y * w + px_x) * 4;
                        buf[at..at + 4].copy_from_slice(&self.pf.pixel(px));
                    }
                } else {
                    if flags & BACKGROUND != 0 {
                        background = self.one_pixel(r)?;
                    }
                    if flags & FOREGROUND != 0 {
                        foreground = self.one_pixel(r)?;
                    }
                    fill(&mut buf, w, tx, ty, tw, th, background);
                    if flags & ANY_SUBRECTS != 0 {
                        let count = r.u8()?;
                        for _ in 0..count {
                            let colour = if flags & COLOURED != 0 {
                                self.one_pixel(r)?
                            } else {
                                foreground
                            };
                            let xy = r.u8()?;
                            let wh = r.u8()?;
                            let (sx, sy) = (usize::from(xy >> 4), usize::from(xy & 15));
                            let (sw, sh) = (usize::from(wh >> 4) + 1, usize::from(wh & 15) + 1);
                            if sx + sw > tw || sy + sh > th {
                                return Err(invalid("Hextile subrectangle outside its tile"));
                            }
                            fill(&mut buf, w, tx + sx, ty + sy, sw, sh, colour);
                        }
                    }
                }
                tx += 16;
            }
            ty += 16;
        }
        image(rect.x, rect.y, rect.w, rect.h, buf, out);
        Ok(())
    }

    fn zrle<R: Read>(&mut self, r: &mut R, rect: Rect, out: &mut Vec<Decoded>) -> io::Result<()> {
        let length = r.u32()? as usize;
        if length > MAX_COMPRESSED {
            return Err(invalid("ZRLE rectangle too large"));
        }
        let compressed = r.take_vec(length)?;
        let data = inflate(&mut self.zrle, &compressed, None)?;
        let (w, h) = (usize::from(rect.w), usize::from(rect.h));
        let mut buf = vec![0u8; w * h * 4];
        let mut t = Tiles {
            data: &data,
            at: 0,
            cbytes: self.pf.compact_bytes(),
            pf: self.pf,
        };
        let mut ty = 0;
        while ty < h {
            let th = 64.min(h - ty);
            let mut tx = 0;
            while tx < w {
                let tw = 64.min(w - tx);
                t.tile(&mut buf, w, tx, ty, tw, th)?;
                tx += 64;
            }
            ty += 64;
        }
        image(rect.x, rect.y, rect.w, rect.h, buf, out);
        Ok(())
    }

    fn tight<R: Read>(&mut self, r: &mut R, rect: Rect, out: &mut Vec<Decoded>) -> io::Result<()> {
        let control = r.u8()?;
        for (i, stream) in self.tight.iter_mut().enumerate() {
            if control & (1 << i) != 0 {
                *stream = Decompress::new(true);
            }
        }
        let kind = control >> 4;
        let tbytes = self.pf.compact_bytes();
        let (w, h) = (usize::from(rect.w), usize::from(rect.h));
        if kind == 8 {
            let colour = self.pf.tpixel(&r.take_vec(tbytes)?);
            out.push(Decoded::Draw(Message::RectFill {
                x: rect.x,
                y: rect.y,
                width: rect.w,
                height: rect.h,
                rgba: colour,
            }));
            return Ok(());
        }
        if kind == 9 {
            let length = compact_length(r)?;
            let jpeg = r.take_vec(length)?;
            let rgba = decode_jpeg(&jpeg, w, h)?;
            image(rect.x, rect.y, rect.w, rect.h, rgba, out);
            return Ok(());
        }
        if kind > 9 {
            return Err(invalid("unsupported Tight compression type"));
        }
        let stream = usize::from(kind & 3);
        let filter = if kind & 4 != 0 { r.u8()? } else { 0 };
        let mut palette: Vec<[u8; 4]> = Vec::new();
        let size = match filter {
            0 | 2 => w * h * tbytes,
            1 => {
                let count = usize::from(r.u8()?) + 1;
                for _ in 0..count {
                    palette.push(self.pf.tpixel(&r.take_vec(tbytes)?));
                }
                if count == 2 {
                    w.div_ceil(8) * h
                } else {
                    w * h
                }
            }
            _ => return Err(invalid("unknown Tight filter")),
        };
        let data = if size < 12 {
            r.take_vec(size)?
        } else {
            let length = compact_length(r)?;
            let compressed = r.take_vec(length)?;
            inflate(&mut self.tight[stream], &compressed, Some(size))?
        };
        let mut buf = vec![0u8; w * h * 4];
        match filter {
            0 => {
                for (px, src) in buf
                    .as_chunks_mut::<4>()
                    .0
                    .iter_mut()
                    .zip(data.chunks_exact(tbytes))
                {
                    px.copy_from_slice(&self.pf.tpixel(src));
                }
            }
            1 => {
                let colour = |i: usize| palette.get(i).copied().unwrap_or([0, 0, 0, 255]);
                if palette.len() == 2 {
                    let row_bytes = w.div_ceil(8);
                    for y in 0..h {
                        for x in 0..w {
                            let bit = (data[y * row_bytes + x / 8] >> (7 - x % 8)) & 1;
                            let at = (y * w + x) * 4;
                            buf[at..at + 4].copy_from_slice(&colour(usize::from(bit)));
                        }
                    }
                } else {
                    for (px, &index) in buf.as_chunks_mut::<4>().0.iter_mut().zip(data.iter()) {
                        px.copy_from_slice(&colour(usize::from(index)));
                    }
                }
            }
            _ => self.gradient(&data, w, h, tbytes, &mut buf)?,
        }
        image(rect.x, rect.y, rect.w, rect.h, buf, out);
        Ok(())
    }

    /// Tight's gradient filter: each colour component was sent as the difference from
    /// left + above − above-left (clamped).
    fn gradient(
        &self,
        data: &[u8],
        w: usize,
        h: usize,
        tbytes: usize,
        buf: &mut [u8],
    ) -> io::Result<()> {
        if tbytes != 3 {
            // Only TPIXEL-sized (24-bit) gradients are produced for the formats we request.
            let pf = self.pf;
            let maxes = [pf.red_max, pf.green_max, pf.blue_max];
            let shifts = [pf.red_shift, pf.green_shift, pf.blue_shift];
            let mut prev_row = vec![[0u16; 3]; w];
            for y in 0..h {
                let mut left = [0u16; 3];
                let mut above_left = [0u16; 3];
                for x in 0..w {
                    let value = pf.value(&data[(y * w + x) * tbytes..(y * w + x + 1) * tbytes]);
                    let mut comp = [0u16; 3];
                    for c in 0..3 {
                        let max = i32::from(maxes[c]);
                        let predicted = (i32::from(left[c]) + i32::from(prev_row[x][c])
                            - i32::from(above_left[c]))
                        .clamp(0, max);
                        let diff = ((value >> shifts[c]) as i32) & max;
                        comp[c] = ((predicted + diff) & max) as u16;
                    }
                    above_left = prev_row[x];
                    prev_row[x] = comp;
                    left = comp;
                    let raw = (u32::from(comp[0]) << shifts[0])
                        | (u32::from(comp[1]) << shifts[1])
                        | (u32::from(comp[2]) << shifts[2]);
                    let at = (y * w + x) * 4;
                    buf[at..at + 4].copy_from_slice(&pf.rgba(raw));
                }
            }
            return Ok(());
        }
        let mut prev_row = vec![[0u8; 3]; w];
        for y in 0..h {
            let mut left = [0u8; 3];
            let mut above_left = [0u8; 3];
            for x in 0..w {
                let src = &data[(y * w + x) * 3..(y * w + x) * 3 + 3];
                let mut comp = [0u8; 3];
                for c in 0..3 {
                    let predicted = (i32::from(left[c]) + i32::from(prev_row[x][c])
                        - i32::from(above_left[c]))
                    .clamp(0, 255);
                    comp[c] = (predicted as u8).wrapping_add(src[c]);
                }
                above_left = prev_row[x];
                prev_row[x] = comp;
                left = comp;
                let at = (y * w + x) * 4;
                buf[at..at + 4].copy_from_slice(&[comp[0], comp[1], comp[2], 255]);
            }
        }
        Ok(())
    }

    fn cursor<R: Read>(&mut self, r: &mut R, rect: Rect, out: &mut Vec<Decoded>) -> io::Result<()> {
        let (w, h) = (usize::from(rect.w), usize::from(rect.h));
        let pixels = self.read_pixels(r, w * h)?;
        let mask_row = w.div_ceil(8);
        let mask = r.take_vec(mask_row * h)?;
        let mut rgba = pixels;
        for y in 0..h {
            for x in 0..w {
                let visible = (mask[y * mask_row + x / 8] >> (7 - x % 8)) & 1 == 1;
                rgba[(y * w + x) * 4 + 3] = if visible { 255 } else { 0 };
            }
        }
        out.push(Decoded::Draw(Message::Cursor {
            hot_x: rect.x.min(rect.w.saturating_sub(1)),
            hot_y: rect.y.min(rect.h.saturating_sub(1)),
            width: rect.w,
            height: rect.h,
            rgba,
        }));
        Ok(())
    }
}

/// Tight JPEG rectangles: decoded with the `jpeg-decoder` crate into RGBA.
fn decode_jpeg(jpeg: &[u8], w: usize, h: usize) -> io::Result<Vec<u8>> {
    let mut decoder = jpeg_decoder::Decoder::new(jpeg);
    let pixels = decoder
        .decode()
        .map_err(|_| invalid("JPEG rectangle could not be decoded"))?;
    let info = decoder
        .info()
        .ok_or_else(|| invalid("JPEG rectangle has no header"))?;
    if usize::from(info.width) != w || usize::from(info.height) != h {
        return Err(invalid("JPEG rectangle has the wrong size"));
    }
    let mut rgba = Vec::with_capacity(w * h * 4);
    match info.pixel_format {
        jpeg_decoder::PixelFormat::RGB24 => {
            for px in pixels.as_chunks::<3>().0 {
                rgba.extend_from_slice(&[px[0], px[1], px[2], 255]);
            }
        }
        jpeg_decoder::PixelFormat::L8 => {
            for &v in &pixels {
                rgba.extend_from_slice(&[v, v, v, 255]);
            }
        }
        _ => return Err(invalid("unsupported JPEG colour format")),
    }
    if rgba.len() != w * h * 4 {
        return Err(invalid("JPEG rectangle has the wrong size"));
    }
    Ok(rgba)
}

/// Reader over a decompressed ZRLE rectangle.
struct Tiles<'a> {
    data: &'a [u8],
    at: usize,
    cbytes: usize,
    pf: PixelFormat,
}

impl Tiles<'_> {
    fn take(&mut self, n: usize) -> io::Result<&[u8]> {
        let end = self.at.checked_add(n).filter(|&e| e <= self.data.len());
        let end = end.ok_or_else(|| invalid("ZRLE data ended early"))?;
        let slice = &self.data[self.at..end];
        self.at = end;
        Ok(slice)
    }

    fn byte(&mut self) -> io::Result<u8> {
        Ok(self.take(1)?[0])
    }

    fn cpixel(&mut self) -> io::Result<[u8; 4]> {
        let n = self.cbytes;
        let pf = self.pf;
        Ok(pf.cpixel(self.take(n)?))
    }

    fn run_length(&mut self) -> io::Result<usize> {
        let mut length = 1usize;
        loop {
            let b = self.byte()?;
            length += usize::from(b);
            if b != 255 {
                return Ok(length);
            }
        }
    }

    fn tile(
        &mut self,
        buf: &mut [u8],
        stride: usize,
        tx: usize,
        ty: usize,
        tw: usize,
        th: usize,
    ) -> io::Result<()> {
        let sub = self.byte()?;
        let put = |i: usize, c: [u8; 4], buf: &mut [u8]| {
            let at = ((ty + i / tw) * stride + tx + i % tw) * 4;
            buf[at..at + 4].copy_from_slice(&c);
        };
        let total = tw * th;
        match sub {
            0 => {
                for i in 0..total {
                    let c = self.cpixel()?;
                    put(i, c, buf);
                }
            }
            1 => {
                let c = self.cpixel()?;
                fill(buf, stride, tx, ty, tw, th, c);
            }
            2..=16 => {
                let mut palette = Vec::with_capacity(usize::from(sub));
                for _ in 0..sub {
                    palette.push(self.cpixel()?);
                }
                let bits = match sub {
                    2 => 1,
                    3 | 4 => 2,
                    _ => 4,
                };
                let row_bytes = (tw * bits).div_ceil(8);
                let packed = self.take(row_bytes * th)?.to_vec();
                for y in 0..th {
                    for x in 0..tw {
                        let bit = x * bits;
                        let byte = packed[y * row_bytes + bit / 8];
                        let index = (byte >> (8 - bits - bit % 8)) & ((1 << bits) - 1);
                        let c = palette
                            .get(usize::from(index))
                            .copied()
                            .ok_or_else(|| invalid("ZRLE palette index out of range"))?;
                        put(y * tw + x, c, buf);
                    }
                }
            }
            128 => {
                let mut i = 0;
                while i < total {
                    let c = self.cpixel()?;
                    let n = self.run_length()?;
                    if i + n > total {
                        return Err(invalid("ZRLE run longer than its tile"));
                    }
                    for k in i..i + n {
                        put(k, c, buf);
                    }
                    i += n;
                }
            }
            130..=255 => {
                let size = usize::from(sub - 128);
                let mut palette = Vec::with_capacity(size);
                for _ in 0..size {
                    palette.push(self.cpixel()?);
                }
                let mut i = 0;
                while i < total {
                    let b = self.byte()?;
                    let c = palette
                        .get(usize::from(b & 0x7f))
                        .copied()
                        .ok_or_else(|| invalid("ZRLE palette index out of range"))?;
                    let n = if b & 0x80 != 0 { self.run_length()? } else { 1 };
                    if i + n > total {
                        return Err(invalid("ZRLE run longer than its tile"));
                    }
                    for k in i..i + n {
                        put(k, c, buf);
                    }
                    i += n;
                }
            }
            _ => return Err(invalid("invalid ZRLE tile type")),
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::{Compress, Compression, FlushCompress};
    use std::io::Cursor;

    fn rgb888(r: u8, g: u8, b: u8) -> [u8; 4] {
        [b, g, r, 0]
    }

    fn decode(decoder: &mut Decoder, bytes: Vec<u8>, rect: Rect) -> Vec<Decoded> {
        let mut out = Vec::new();
        let mut cursor = Cursor::new(bytes);
        decoder.rect(&mut cursor, rect, &mut out).unwrap();
        assert_eq!(
            cursor.position() as usize,
            cursor.get_ref().len(),
            "every byte consumed"
        );
        out
    }

    fn rect(w: u16, h: u16, encoding: i32) -> Rect {
        Rect {
            x: 10,
            y: 20,
            w,
            h,
            encoding,
        }
    }

    fn raw_pixels(out: &[Decoded]) -> Vec<u8> {
        match &out[0] {
            Decoded::Draw(Message::RectRaw { rgba, .. }) => rgba.clone(),
            other => panic!("expected RECT_RAW, got {other:?}"),
        }
    }

    fn zlib(stream: &mut Compress, data: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(data.len() + 64);
        stream
            .compress_vec(data, &mut out, FlushCompress::Sync)
            .unwrap();
        out
    }

    #[test]
    fn raw_and_solid_and_copyrect() {
        let mut d = Decoder::new(PixelFormat::RGB888);
        let mut bytes = Vec::new();
        bytes.extend_from_slice(&rgb888(255, 0, 0));
        bytes.extend_from_slice(&rgb888(0, 255, 0));
        let out = decode(&mut d, bytes, rect(2, 1, encoding::RAW));
        assert_eq!(raw_pixels(&out), vec![255, 0, 0, 255, 0, 255, 0, 255]);
        // A single-colour raw rectangle becomes a fill.
        let mut bytes = Vec::new();
        for _ in 0..4 {
            bytes.extend_from_slice(&rgb888(1, 2, 3));
        }
        let out = decode(&mut d, bytes, rect(2, 2, encoding::RAW));
        assert!(matches!(
            out[0],
            Decoded::Draw(Message::RectFill {
                rgba: [1, 2, 3, 255],
                ..
            })
        ));
        let out = decode(&mut d, vec![0, 5, 0, 6], rect(3, 4, encoding::COPY_RECT));
        assert_eq!(
            out[0],
            Decoded::Draw(Message::RectCopy {
                src_x: 5,
                src_y: 6,
                width: 3,
                height: 4,
                dst_x: 10,
                dst_y: 20
            })
        );
    }

    #[test]
    fn big_rectangles_are_split_into_strips() {
        let mut out = Vec::new();
        let w = 1000u16;
        let h = 600u16;
        let mut rgba = vec![0u8; usize::from(w) * usize::from(h) * 4];
        rgba[0] = 1;
        image(0, 0, w, h, rgba, &mut out);
        assert!(out.len() > 1);
        let mut rows = 0usize;
        for m in &out {
            if let Decoded::Draw(Message::RectRaw { height, rgba, .. }) = m {
                assert!(rgba.len() <= MAX_IMAGE_MESSAGE);
                rows += usize::from(*height);
            }
        }
        assert_eq!(rows, usize::from(h));
    }

    #[test]
    fn rre_and_hextile() {
        let mut d = Decoder::new(PixelFormat::RGB888);
        let mut bytes = vec![0, 0, 0, 1];
        bytes.extend_from_slice(&rgb888(0, 0, 0));
        bytes.extend_from_slice(&rgb888(255, 255, 255));
        bytes.extend_from_slice(&[0, 1, 0, 0, 0, 1, 0, 1]);
        let px = raw_pixels(&decode(&mut d, bytes, rect(2, 1, encoding::RRE)));
        assert_eq!(px, vec![0, 0, 0, 255, 255, 255, 255, 255]);

        // Two tiles across (20x2): first raw-flagged background+foreground with one subrect,
        // second inherits background (no flags).
        let mut bytes = vec![2 | 4 | 8];
        bytes.extend_from_slice(&rgb888(0, 0, 255));
        bytes.extend_from_slice(&rgb888(255, 0, 0));
        bytes.extend_from_slice(&[1, 0x00, 0x00]); // one 1x1 subrect at (0,0)
        bytes.push(0);
        let px = raw_pixels(&decode(&mut d, bytes, rect(20, 2, encoding::HEXTILE)));
        assert_eq!(&px[0..4], &[255, 0, 0, 255]);
        assert_eq!(&px[4..8], &[0, 0, 255, 255]);
        assert_eq!(&px[17 * 4..18 * 4], &[0, 0, 255, 255]);
    }

    #[test]
    fn zrle_tiles_share_one_stream() {
        let mut d = Decoder::new(PixelFormat::RGB888);
        let mut z = Compress::new(Compression::fast(), true);
        // 2x2 tile, plain RLE: red x3, green x1.
        let tile = [128, 0, 0, 255, 2, 0, 255, 0, 0];
        let compressed = zlib(&mut z, &tile);
        let mut bytes = (compressed.len() as u32).to_be_bytes().to_vec();
        bytes.extend_from_slice(&compressed);
        let px = raw_pixels(&decode(&mut d, bytes, rect(2, 2, encoding::ZRLE)));
        assert_eq!(
            px,
            vec![255, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255, 0, 255, 0, 255]
        );
        // Second rectangle continues the same zlib stream: palette (2 colours), 1 bit per pixel.
        let tile = [2, 0, 0, 0, 255, 255, 255, 0b0100_0000, 0b1000_0000];
        let compressed = zlib(&mut z, &tile);
        let mut bytes = (compressed.len() as u32).to_be_bytes().to_vec();
        bytes.extend_from_slice(&compressed);
        let px = raw_pixels(&decode(&mut d, bytes, rect(2, 2, encoding::ZRLE)));
        assert_eq!(
            px,
            vec![0, 0, 0, 255, 255, 255, 255, 255, 255, 255, 255, 255, 0, 0, 0, 255]
        );
        // Palette RLE: 2 colours, index 1 run of 3, then index 0 single.
        let tile = [130, 9, 9, 9, 7, 7, 7, 0x81, 2, 0x00];
        let compressed = zlib(&mut z, &tile);
        let mut bytes = (compressed.len() as u32).to_be_bytes().to_vec();
        bytes.extend_from_slice(&compressed);
        let px = raw_pixels(&decode(&mut d, bytes, rect(2, 2, encoding::ZRLE)));
        assert_eq!(
            px,
            vec![7, 7, 7, 255, 7, 7, 7, 255, 7, 7, 7, 255, 9, 9, 9, 255]
        );
    }

    #[test]
    fn tight_fill_palette_copy_and_gradient() {
        let mut d = Decoder::new(PixelFormat::RGB888);
        let out = decode(&mut d, vec![0x80, 1, 2, 3], rect(5, 5, encoding::TIGHT));
        assert!(matches!(
            out[0],
            Decoded::Draw(Message::RectFill {
                rgba: [1, 2, 3, 255],
                ..
            })
        ));
        // Basic, explicit palette filter, 2 colours, 3x2 → 2 bytes (<12: sent uncompressed).
        let bytes = vec![0x40, 1, 1, 0, 0, 0, 255, 255, 255, 0b1010_0000, 0b0100_0000];
        let px = raw_pixels(&decode(&mut d, bytes, rect(3, 2, encoding::TIGHT)));
        assert_eq!(&px[0..4], &[255, 255, 255, 255]);
        assert_eq!(&px[4..8], &[0, 0, 0, 255]);
        assert_eq!(&px[16..20], &[255, 255, 255, 255]);
        // Copy filter through stream 1 (compressed, 4x1 pixels = 12 bytes).
        let mut z = Compress::new(Compression::fast(), true);
        let data = [10, 20, 30, 11, 21, 31, 12, 22, 32, 13, 23, 33];
        let compressed = zlib(&mut z, &data);
        let mut bytes = vec![0x10, compressed.len() as u8];
        bytes.extend_from_slice(&compressed);
        let px = raw_pixels(&decode(&mut d, bytes, rect(4, 1, encoding::TIGHT)));
        assert_eq!(&px[12..16], &[13, 23, 33, 255]);
        // Gradient filter: 2x1, second pixel predicted from the first.
        let mut z2 = Compress::new(Compression::fast(), true);
        let data = [100, 100, 100, 5, 0, 251, 0, 0, 0, 0, 0, 0];
        let compressed = zlib(&mut z2, &data);
        let mut bytes = vec![0x60, 2, compressed.len() as u8];
        bytes.extend_from_slice(&compressed);
        let px = raw_pixels(&decode(&mut d, bytes, rect(2, 2, encoding::TIGHT)));
        assert_eq!(&px[0..4], &[100, 100, 100, 255]);
        assert_eq!(&px[4..8], &[105, 100, 95, 255]);
    }

    #[test]
    fn compact_lengths() {
        assert_eq!(compact_length(&mut Cursor::new([0x05])).unwrap(), 5);
        assert_eq!(compact_length(&mut Cursor::new([0x90, 0x01])).unwrap(), 144);
        assert_eq!(
            compact_length(&mut Cursor::new([0xff, 0xff, 0xff])).unwrap(),
            4_194_303
        );
    }

    #[test]
    fn cursor_mask_and_desktop_size() {
        let mut d = Decoder::new(PixelFormat::RGB888);
        let mut bytes = Vec::new();
        bytes.extend_from_slice(&rgb888(1, 1, 1));
        bytes.extend_from_slice(&rgb888(2, 2, 2));
        bytes.push(0b1000_0000);
        let r = Rect {
            x: 1,
            y: 0,
            w: 2,
            h: 1,
            encoding: encoding::CURSOR,
        };
        let out = decode(&mut d, bytes, r);
        match &out[0] {
            Decoded::Draw(Message::Cursor {
                hot_x, rgba, width, ..
            }) => {
                assert_eq!((*hot_x, *width), (1, 2));
                assert_eq!(rgba, &vec![1, 1, 1, 255, 2, 2, 2, 0]);
            }
            other => panic!("{other:?}"),
        }
        let mut bytes = vec![1, 0, 0, 0];
        bytes.extend_from_slice(&7u32.to_be_bytes());
        bytes.extend_from_slice(&[0, 0, 0, 0, 3, 0x20, 2, 0x58]);
        bytes.extend_from_slice(&0u32.to_be_bytes());
        let r = Rect {
            x: 1,
            y: 0,
            w: 800,
            h: 600,
            encoding: encoding::EXTENDED_DESKTOP_SIZE,
        };
        let out = decode(&mut d, bytes, r);
        assert_eq!(
            out[0],
            Decoded::Size {
                width: 800,
                height: 600,
                extended: Some((
                    1,
                    0,
                    vec![Screen {
                        id: 7,
                        x: 0,
                        y: 0,
                        w: 800,
                        h: 600,
                        flags: 0
                    }]
                ))
            }
        );
    }

    #[test]
    fn rejects_unrequested_encodings_and_bad_subrects() {
        let mut d = Decoder::new(PixelFormat::RGB888);
        let mut out = Vec::new();
        assert!(d
            .rect(&mut Cursor::new(vec![]), rect(1, 1, 99), &mut out)
            .is_err());
        let mut bytes = vec![0, 0, 0, 1];
        bytes.extend_from_slice(&rgb888(0, 0, 0));
        bytes.extend_from_slice(&rgb888(0, 0, 0));
        bytes.extend_from_slice(&[0, 5, 0, 0, 0, 1, 0, 1]);
        assert!(d
            .rect(&mut Cursor::new(bytes), rect(2, 1, encoding::RRE), &mut out)
            .is_err());
    }
}
