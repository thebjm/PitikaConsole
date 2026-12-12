//! Clipboard images (E4): a small PNG encoder/decoder and Windows DIB conversion, written for
//! PitikaEngine from the PNG specification (RFC 2083 / W3C PNG) and the documented
//! BITMAPINFOHEADER layout. Only what the clipboard needs: 8-bit RGB/RGBA PNGs without
//! interlacing (browsers produce exactly that), and 24/32-bit uncompressed DIBs.

use flate2::read::ZlibDecoder;
use flate2::write::ZlibEncoder;
use flate2::Compression;
use std::io::{Read, Write};

/// Largest image (in pixels) carried either way: 8192 x 8192 would be 256 MiB of RGBA; this is
/// 64 MiB, plenty for a screenshot of a large desktop.
pub const MAX_PIXELS: usize = 16 * 1024 * 1024;
/// Largest PNG passed either way (the browser and the server use the same limit).
pub const MAX_PNG_BYTES: usize = 8 * 1024 * 1024;

const SIGNATURE: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];

fn crc_table() -> [u32; 256] {
    let mut table = [0u32; 256];
    for (n, slot) in table.iter_mut().enumerate() {
        let mut c = n as u32;
        for _ in 0..8 {
            c = if c & 1 != 0 {
                0xedb8_8320 ^ (c >> 1)
            } else {
                c >> 1
            };
        }
        *slot = c;
    }
    table
}

fn crc32(table: &[u32; 256], parts: &[&[u8]]) -> u32 {
    let mut c = 0xffff_ffffu32;
    for part in parts {
        for b in *part {
            c = table[((c ^ u32::from(*b)) & 0xff) as usize] ^ (c >> 8);
        }
    }
    c ^ 0xffff_ffff
}

fn chunk(out: &mut Vec<u8>, table: &[u32; 256], kind: &[u8; 4], data: &[u8]) {
    out.extend_from_slice(&(data.len() as u32).to_be_bytes());
    out.extend_from_slice(kind);
    out.extend_from_slice(data);
    out.extend_from_slice(&crc32(table, &[kind, data]).to_be_bytes());
}

/// Encode RGBA pixels as a PNG (colour type 6, filter "Sub" on every row).
pub fn encode_png(width: u32, height: u32, rgba: &[u8]) -> Option<Vec<u8>> {
    let (w, h) = (width as usize, height as usize);
    if w == 0 || h == 0 || w * h > MAX_PIXELS || rgba.len() != w * h * 4 {
        return None;
    }
    let mut raw = Vec::with_capacity(h * (w * 4 + 1));
    for row in rgba.chunks_exact(w * 4) {
        raw.push(1); // Sub
        for i in 0..row.len() {
            let left = if i >= 4 { row[i - 4] } else { 0 };
            raw.push(row[i].wrapping_sub(left));
        }
    }
    let mut z = ZlibEncoder::new(Vec::new(), Compression::default());
    z.write_all(&raw).ok()?;
    let idat = z.finish().ok()?;
    let table = crc_table();
    let mut out = Vec::with_capacity(idat.len() + 64);
    out.extend_from_slice(&SIGNATURE);
    let mut ihdr = Vec::with_capacity(13);
    ihdr.extend_from_slice(&width.to_be_bytes());
    ihdr.extend_from_slice(&height.to_be_bytes());
    ihdr.extend_from_slice(&[8, 6, 0, 0, 0]);
    chunk(&mut out, &table, b"IHDR", &ihdr);
    chunk(&mut out, &table, b"IDAT", &idat);
    chunk(&mut out, &table, b"IEND", &[]);
    Some(out)
}

fn paeth(a: u8, b: u8, c: u8) -> u8 {
    let p = i16::from(a) + i16::from(b) - i16::from(c);
    let (pa, pb, pc) = (
        (p - i16::from(a)).abs(),
        (p - i16::from(b)).abs(),
        (p - i16::from(c)).abs(),
    );
    if pa <= pb && pa <= pc {
        a
    } else if pb <= pc {
        b
    } else {
        c
    }
}

/// Decode an 8-bit RGB or RGBA, non-interlaced PNG to RGBA. None for anything else.
pub fn decode_png(png: &[u8]) -> Option<(u32, u32, Vec<u8>)> {
    if png.len() > MAX_PNG_BYTES || png.get(..8)? != SIGNATURE {
        return None;
    }
    let mut pos = 8;
    let mut header: Option<(u32, u32, u8)> = None;
    let mut idat = Vec::new();
    while pos + 8 <= png.len() {
        let len = u32::from_be_bytes(png[pos..pos + 4].try_into().ok()?) as usize;
        let kind = &png[pos + 4..pos + 8];
        let data = png.get(pos + 8..pos + 8 + len)?;
        pos += 12 + len;
        match kind {
            b"IHDR" if data.len() == 13 => {
                let w = u32::from_be_bytes(data[0..4].try_into().ok()?);
                let h = u32::from_be_bytes(data[4..8].try_into().ok()?);
                let (depth, colour, interlace) = (data[8], data[9], data[12]);
                if depth != 8 || !(colour == 2 || colour == 6) || interlace != 0 {
                    return None;
                }
                header = Some((w, h, colour));
            }
            b"IDAT" => idat.extend_from_slice(data),
            b"IEND" => break,
            _ => {}
        }
    }
    let (w, h, colour) = header?;
    let (wu, hu) = (w as usize, h as usize);
    if wu == 0 || hu == 0 || wu * hu > MAX_PIXELS {
        return None;
    }
    let bpp = if colour == 6 { 4 } else { 3 };
    let stride = wu * bpp;
    let mut raw = Vec::with_capacity(hu * (stride + 1));
    ZlibDecoder::new(&idat[..])
        .take((hu * (stride + 1)) as u64 + 1)
        .read_to_end(&mut raw)
        .ok()?;
    if raw.len() != hu * (stride + 1) {
        return None;
    }
    let mut prev = vec![0u8; stride];
    let mut cur = vec![0u8; stride];
    let mut rgba = Vec::with_capacity(wu * hu * 4);
    for row in raw.chunks_exact(stride + 1) {
        let filter = row[0];
        for i in 0..stride {
            let x = row[1 + i];
            let a = if i >= bpp { cur[i - bpp] } else { 0 };
            let b = prev[i];
            let c = if i >= bpp { prev[i - bpp] } else { 0 };
            cur[i] = match filter {
                0 => x,
                1 => x.wrapping_add(a),
                2 => x.wrapping_add(b),
                3 => x.wrapping_add(((u16::from(a) + u16::from(b)) / 2) as u8),
                4 => x.wrapping_add(paeth(a, b, c)),
                _ => return None,
            };
        }
        for px in cur.chunks_exact(bpp) {
            rgba.extend_from_slice(&[px[0], px[1], px[2], if bpp == 4 { px[3] } else { 255 }]);
        }
        std::mem::swap(&mut prev, &mut cur);
    }
    Some((w, h, rgba))
}

fn le32(b: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_le_bytes(b.get(at..at + 4)?.try_into().ok()?))
}

/// A Windows DIB (CF_DIB / CF_DIBV5: BITMAPINFOHEADER or BITMAPV5HEADER, then pixels) to RGBA.
/// 24-bit and 32-bit uncompressed (BI_RGB, or BI_BITFIELDS with the usual BGRA masks) only.
pub fn dib_to_rgba(dib: &[u8]) -> Option<(u32, u32, Vec<u8>)> {
    let header = le32(dib, 0)? as usize;
    if header < 40 || header > dib.len() {
        return None;
    }
    let width = le32(dib, 4)? as i32;
    let height = le32(dib, 8)? as i32;
    let bits = u16::from_le_bytes(dib.get(14..16)?.try_into().ok()?);
    let compression = le32(dib, 16)?;
    if width <= 0 || height == 0 || !(bits == 24 || bits == 32) {
        return None;
    }
    // BI_RGB = 0, BI_BITFIELDS = 3 (with 32-bit: three masks follow a 40-byte header).
    let mut offset = header;
    if compression == 3 && header == 40 {
        offset += 12;
    } else if compression != 0 && compression != 3 {
        return None;
    }
    let (w, h) = (width as usize, height.unsigned_abs() as usize);
    if w * h > MAX_PIXELS {
        return None;
    }
    let bpp = usize::from(bits / 8);
    let stride = (w * bpp).div_ceil(4) * 4;
    let pixels = dib.get(offset..offset + stride * h)?;
    // 32-bit DIBs from Windows usually carry no meaningful alpha (all zero): treat as opaque then.
    let alpha_used = bits == 32
        && compression == 3
        && header >= 56
        && le32(dib, 52).is_some_and(|mask| mask != 0)
        && pixels.as_chunks::<4>().0.iter().any(|p| p[3] != 0);
    let mut rgba = Vec::with_capacity(w * h * 4);
    for y in 0..h {
        let src_row = if height > 0 { h - 1 - y } else { y };
        let row = &pixels[src_row * stride..src_row * stride + w * bpp];
        for px in row.chunks_exact(bpp) {
            let a = if alpha_used { px[3] } else { 255 };
            rgba.extend_from_slice(&[px[2], px[1], px[0], a]);
        }
    }
    Some((width as u32, h as u32, rgba))
}

/// RGBA to a CF_DIB: BITMAPINFOHEADER, 32-bit BI_RGB, bottom-up rows of BGRA.
pub fn rgba_to_dib(width: u32, height: u32, rgba: &[u8]) -> Option<Vec<u8>> {
    let (w, h) = (width as usize, height as usize);
    if w == 0 || h == 0 || rgba.len() != w * h * 4 {
        return None;
    }
    let mut out = Vec::with_capacity(40 + w * h * 4);
    out.extend_from_slice(&40u32.to_le_bytes());
    out.extend_from_slice(&(width as i32).to_le_bytes());
    out.extend_from_slice(&(height as i32).to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&32u16.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes()); // BI_RGB
    out.extend_from_slice(&((w * h * 4) as u32).to_le_bytes());
    out.extend_from_slice(&2835i32.to_le_bytes()); // 72 dpi
    out.extend_from_slice(&2835i32.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    for row in rgba.chunks_exact(w * 4).rev() {
        for px in row.as_chunks::<4>().0 {
            out.extend_from_slice(&[px[2], px[1], px[0], px[3]]);
        }
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(w: usize, h: usize) -> Vec<u8> {
        (0..w * h)
            .flat_map(|i| [(i * 7) as u8, (i / w * 40) as u8, 200, 255])
            .collect()
    }

    #[test]
    fn png_round_trips() {
        let rgba = sample(13, 7);
        let png = encode_png(13, 7, &rgba).unwrap();
        assert_eq!(&png[..8], &SIGNATURE);
        assert_eq!(decode_png(&png), Some((13, 7, rgba)));
    }

    #[test]
    fn png_crc_matches_known_value() {
        // CRC-32 of "IEND" with no data is the well-known AE 42 60 82.
        assert_eq!(crc32(&crc_table(), &[b"IEND"]), 0xae42_6082);
    }

    #[test]
    fn rejects_other_pngs() {
        assert!(decode_png(b"not a png").is_none());
        let mut png = encode_png(2, 2, &sample(2, 2)).unwrap();
        png[24] = 16; // bit depth 16
        assert!(decode_png(&png).is_none());
    }

    #[test]
    fn dib_round_trips_and_flips() {
        let rgba = sample(5, 3);
        let dib = rgba_to_dib(5, 3, &rgba).unwrap();
        assert_eq!(dib.len(), 40 + 5 * 3 * 4);
        // Bottom-up: the first stored row is the last picture row.
        assert_eq!(&dib[40..43], &[rgba[40 + 2], rgba[40 + 1], rgba[40]]);
        assert_eq!(dib_to_rgba(&dib), Some((5, 3, rgba)));
    }

    #[test]
    fn reads_24_bit_dibs_with_padding() {
        let mut dib = vec![0u8; 40];
        dib[0] = 40;
        dib[4] = 1; // width 1
        dib[8] = 2; // height 2 (bottom-up)
        dib[12] = 1;
        dib[14] = 24;
        dib.extend_from_slice(&[1, 2, 3, 0, 4, 5, 6, 0]); // two padded rows (BGR)
        assert_eq!(
            dib_to_rgba(&dib),
            Some((1, 2, vec![6, 5, 4, 255, 3, 2, 1, 255]))
        );
    }
}
