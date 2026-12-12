// Own zlib (RFC 1950) / DEFLATE (RFC 1951) decoder for PitikaEngine compressed screen updates
// (RECT_ZLIB, E4). Written for PitikaConsole from the RFCs; no third-party code. Decoding only,
// with a hard output cap so a hostile stream cannot exhaust memory.

export class InflateError extends Error {}

/** Code-length order of the dynamic Huffman header (RFC 1951 §3.2.7). */
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
const LEN_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131,
  163, 195, 227, 258,
];
const LEN_EXTRA = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
];
const DIST_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049,
  3073, 4097, 6145, 8193, 12289, 16385, 24577,
];
const DIST_EXTRA = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
];

/** A canonical Huffman code as count-per-length plus symbols sorted by code. */
interface Huffman {
  counts: Uint16Array;
  symbols: Uint16Array;
}

function buildHuffman(lengths: ArrayLike<number>, n: number): Huffman {
  const counts = new Uint16Array(16);
  for (let i = 0; i < n; i++) {
    const len = lengths[i] ?? 0;
    counts[len] = (counts[len] ?? 0) + 1;
  }
  counts[0] = 0;
  // Over-subscribed codes are invalid; incomplete ones are allowed (RFC allows one-code trees).
  let left = 1;
  for (let len = 1; len < 16; len++) {
    left = left * 2 - (counts[len] ?? 0);
    if (left < 0) throw new InflateError("bad Huffman code");
  }
  const offsets = new Uint16Array(16);
  for (let len = 1; len < 15; len++) offsets[len + 1] = (offsets[len] ?? 0) + (counts[len] ?? 0);
  const symbols = new Uint16Array(n);
  for (let i = 0; i < n; i++) {
    const len = lengths[i] ?? 0;
    if (len !== 0) {
      const at = offsets[len] ?? 0;
      symbols[at] = i;
      offsets[len] = at + 1;
    }
  }
  return { counts, symbols };
}

let fixedLit: Huffman | null = null;
let fixedDist: Huffman | null = null;

function fixedTables(): [Huffman, Huffman] {
  if (fixedLit === null || fixedDist === null) {
    const lengths = new Uint8Array(288);
    lengths.fill(8, 0, 144);
    lengths.fill(9, 144, 256);
    lengths.fill(7, 256, 280);
    lengths.fill(8, 280, 288);
    fixedLit = buildHuffman(lengths, 288);
    fixedDist = buildHuffman(new Uint8Array(30).fill(5), 30);
  }
  return [fixedLit, fixedDist];
}

class Reader {
  pos = 0;
  private bitBuf = 0;
  private bitCount = 0;
  constructor(private readonly input: Uint8Array) {}

  bits(n: number): number {
    while (this.bitCount < n) {
      if (this.pos >= this.input.length) throw new InflateError("unexpected end of data");
      this.bitBuf |= (this.input[this.pos++] ?? 0) << this.bitCount;
      this.bitCount += 8;
    }
    const value = this.bitBuf & ((1 << n) - 1);
    this.bitBuf >>>= n;
    this.bitCount -= n;
    return value;
  }

  /** Drop the bits left in the current byte (stored blocks start on a byte). */
  align(): void {
    this.bitBuf = 0;
    this.bitCount = 0;
  }

  decode(h: Huffman): number {
    // Canonical decoding one bit at a time (codes are stored MSB-first).
    let code = 0;
    let first = 0;
    let index = 0;
    for (let len = 1; len < 16; len++) {
      code |= this.bits(1);
      const count = h.counts[len] ?? 0;
      if (code - first < count) return h.symbols[index + code - first] ?? 0;
      index += count;
      first = (first + count) << 1;
      code <<= 1;
    }
    throw new InflateError("bad Huffman code in data");
  }

  byte(): number {
    if (this.pos >= this.input.length) throw new InflateError("unexpected end of data");
    return this.input[this.pos++] ?? 0;
  }
}

class Output {
  buf: Uint8Array;
  length = 0;
  constructor(
    expected: number,
    private readonly max: number,
  ) {
    this.buf = new Uint8Array(Math.max(64, Math.min(expected, max)));
  }
  private room(n: number): void {
    const need = this.length + n;
    if (need > this.max) throw new InflateError("data larger than allowed");
    if (need <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < need) size *= 2;
    const next = new Uint8Array(Math.min(size, this.max));
    next.set(this.buf.subarray(0, this.length));
    this.buf = next;
  }
  push(b: number): void {
    this.room(1);
    this.buf[this.length++] = b;
  }
  copy(distance: number, len: number): void {
    if (distance > this.length) throw new InflateError("distance too far back");
    this.room(len);
    let from = this.length - distance;
    for (let i = 0; i < len; i++) this.buf[this.length++] = this.buf[from++] ?? 0;
  }
}

function inflateBlocks(r: Reader, out: Output): void {
  for (;;) {
    const last = r.bits(1);
    const type = r.bits(2);
    if (type === 0) {
      r.align();
      const len = r.byte() | (r.byte() << 8);
      const nlen = r.byte() | (r.byte() << 8);
      if ((len ^ 0xffff) !== nlen) throw new InflateError("bad stored block");
      for (let i = 0; i < len; i++) out.push(r.byte());
    } else if (type === 1 || type === 2) {
      let lit: Huffman;
      let dist: Huffman;
      if (type === 1) {
        [lit, dist] = fixedTables();
      } else {
        const hlit = r.bits(5) + 257;
        const hdist = r.bits(5) + 1;
        const hclen = r.bits(4) + 4;
        const clLengths = new Uint8Array(19);
        for (let i = 0; i < hclen; i++) clLengths[CL_ORDER[i] ?? 0] = r.bits(3);
        const cl = buildHuffman(clLengths, 19);
        const lengths = new Uint8Array(hlit + hdist);
        let i = 0;
        while (i < hlit + hdist) {
          const sym = r.decode(cl);
          if (sym < 16) {
            lengths[i++] = sym;
            continue;
          }
          let repeat: number;
          let value = 0;
          if (sym === 16) {
            if (i === 0) throw new InflateError("repeat with no previous length");
            value = lengths[i - 1] ?? 0;
            repeat = 3 + r.bits(2);
          } else if (sym === 17) {
            repeat = 3 + r.bits(3);
          } else {
            repeat = 11 + r.bits(7);
          }
          if (i + repeat > hlit + hdist) throw new InflateError("too many lengths");
          lengths.fill(value, i, i + repeat);
          i += repeat;
        }
        if (lengths[256] === 0) throw new InflateError("no end-of-block code");
        lit = buildHuffman(lengths.subarray(0, hlit), hlit);
        dist = buildHuffman(lengths.subarray(hlit), hdist);
      }
      for (;;) {
        const sym = r.decode(lit);
        if (sym < 256) {
          out.push(sym);
        } else if (sym === 256) {
          break;
        } else {
          const li = sym - 257;
          if (li >= 29) throw new InflateError("bad length code");
          const len = (LEN_BASE[li] ?? 0) + r.bits(LEN_EXTRA[li] ?? 0);
          const di = r.decode(dist);
          if (di >= 30) throw new InflateError("bad distance code");
          const distance = (DIST_BASE[di] ?? 0) + r.bits(DIST_EXTRA[di] ?? 0);
          out.copy(distance, len);
        }
      }
    } else {
      throw new InflateError("bad block type");
    }
    if (last === 1) return;
  }
}

function adler32(data: Uint8Array): number {
  let a = 1;
  let b = 0;
  const n = data.length;
  for (let i = 0; i < n;) {
    const end = Math.min(i + 5552, n);
    for (; i < end; i++) {
      a += data[i] ?? 0;
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/**
 * Decode a zlib stream (RFC 1950). `expected` is a size hint; `max` is a hard cap (throws when the
 * data would be larger). The Adler-32 checksum is verified.
 */
export function inflateZlib(input: Uint8Array, expected: number, max: number): Uint8Array {
  if (input.length < 6) throw new InflateError("too short");
  const cmf = input[0] ?? 0;
  const flg = input[1] ?? 0;
  if ((cmf & 0x0f) !== 8 || cmf >> 4 > 7) throw new InflateError("not deflate");
  if (((cmf << 8) | flg) % 31 !== 0) throw new InflateError("bad zlib header");
  if ((flg & 0x20) !== 0) throw new InflateError("preset dictionary not supported");
  const r = new Reader(input.subarray(2));
  const out = new Output(expected, max);
  inflateBlocks(r, out);
  const result = out.buf.subarray(0, out.length);
  const end = 2 + r.pos;
  if (end + 4 > input.length) throw new InflateError("missing checksum");
  const want =
    (((input[end] ?? 0) << 24) |
      ((input[end + 1] ?? 0) << 16) |
      ((input[end + 2] ?? 0) << 8) |
      (input[end + 3] ?? 0)) >>>
    0;
  if (adler32(result) !== want) throw new InflateError("checksum mismatch");
  return result;
}
