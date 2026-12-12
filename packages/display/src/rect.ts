import { ENGINE_RECT_ZLIB_RGB_SUB } from "@pitikaconsole/shared";
import { InflateError, inflateZlib } from "./inflate.js";

/**
 * Pixels of a RECT_ZLIB message (E4) as RGBA, or null when the message cannot be decoded (unknown
 * codec, bad data): the caller then skips it rather than drawing garbage. Codec 1 (RGB_SUB): zlib
 * of RGB rows where every byte is stored minus the same byte of the pixel to its left
 * (docs/ENGINE_PROTOCOL.md). Lossless.
 */
export function decodeRectZlib(
  width: number,
  height: number,
  codec: number,
  data: Uint8Array,
): Uint8Array<ArrayBuffer> | null {
  if (codec !== ENGINE_RECT_ZLIB_RGB_SUB || width === 0 || height === 0) return null;
  const size = width * height * 3;
  let rgb: Uint8Array;
  try {
    rgb = inflateZlib(data, size, size);
  } catch (error) {
    if (error instanceof InflateError) return null;
    throw error;
  }
  if (rgb.length !== size) return null;
  const rgba = new Uint8Array(width * height * 4);
  let s = 0;
  let d = 0;
  for (let y = 0; y < height; y++) {
    let r = 0;
    let g = 0;
    let b = 0;
    for (let x = 0; x < width; x++) {
      r = (r + (rgb[s] ?? 0)) & 0xff;
      g = (g + (rgb[s + 1] ?? 0)) & 0xff;
      b = (b + (rgb[s + 2] ?? 0)) & 0xff;
      rgba[d] = r;
      rgba[d + 1] = g;
      rgba[d + 2] = b;
      rgba[d + 3] = 255;
      s += 3;
      d += 4;
    }
  }
  return rgba;
}
