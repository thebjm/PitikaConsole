// Small crypto pieces NTLM needs that OpenSSL 3 no longer offers by default (MD4, RC4 live in
// the "legacy" provider, which Node does not load). Both are written out here from RFC 1320
// and the classic RC4 description; they are only used inside the NTLM handshake and message
// sealing, never for anything else.
import { createHash, createHmac } from "node:crypto";

/** MD4 (RFC 1320). Only used for the NT hash of a password. */
export function md4(input: Buffer): Buffer {
  const length = input.length;
  const padded = Buffer.alloc((((length + 8) >> 6) + 1) * 64);
  input.copy(padded);
  padded[length] = 0x80;
  const bits = BigInt(length) * 8n;
  padded.writeBigUInt64LE(bits, padded.length - 8);

  let a = 0x67452301;
  let b = 0xefcdab89;
  let c = 0x98badcfe;
  let d = 0x10325476;
  const rotl = (x: number, n: number) => ((x << n) | (x >>> (32 - n))) >>> 0;
  const f = (x: number, y: number, z: number) => (x & y) | (~x & z);
  const g = (x: number, y: number, z: number) => (x & y) | (x & z) | (y & z);
  const h = (x: number, y: number, z: number) => x ^ y ^ z;
  const x = new Array<number>(16);

  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i++) x[i] = padded.readUInt32LE(offset + i * 4);
    const aa = a;
    const bb = b;
    const cc = c;
    const dd = d;
    const r1 = (p: number, q: number, r: number, s: number, k: number, sh: number) =>
      rotl((p + f(q, r, s) + (x[k] ?? 0)) >>> 0, sh);
    const r2 = (p: number, q: number, r: number, s: number, k: number, sh: number) =>
      rotl((p + g(q, r, s) + (x[k] ?? 0) + 0x5a827999) >>> 0, sh);
    const r3 = (p: number, q: number, r: number, s: number, k: number, sh: number) =>
      rotl((p + h(q, r, s) + (x[k] ?? 0) + 0x6ed9eba1) >>> 0, sh);
    for (const k of [0, 4, 8, 12]) {
      a = r1(a, b, c, d, k, 3);
      d = r1(d, a, b, c, k + 1, 7);
      c = r1(c, d, a, b, k + 2, 11);
      b = r1(b, c, d, a, k + 3, 19);
    }
    for (const k of [0, 1, 2, 3]) {
      a = r2(a, b, c, d, k, 3);
      d = r2(d, a, b, c, k + 4, 5);
      c = r2(c, d, a, b, k + 8, 9);
      b = r2(b, c, d, a, k + 12, 13);
    }
    for (const k of [0, 2, 1, 3]) {
      a = r3(a, b, c, d, k, 3);
      d = r3(d, a, b, c, k + 8, 9);
      c = r3(c, d, a, b, k + 4, 11);
      b = r3(b, c, d, a, k + 12, 15);
    }
    a = (a + aa) >>> 0;
    b = (b + bb) >>> 0;
    c = (c + cc) >>> 0;
    d = (d + dd) >>> 0;
  }
  const out = Buffer.alloc(16);
  out.writeUInt32LE(a, 0);
  out.writeUInt32LE(b, 4);
  out.writeUInt32LE(c, 8);
  out.writeUInt32LE(d, 12);
  return out;
}

/** RC4 keystream. The state carries over between calls, as NTLM sealing requires. */
export class Rc4 {
  private readonly s = new Uint8Array(256);
  private i = 0;
  private j = 0;

  constructor(key: Buffer) {
    for (let n = 0; n < 256; n++) this.s[n] = n;
    let j = 0;
    for (let n = 0; n < 256; n++) {
      j = (j + (this.s[n] ?? 0) + (key[n % key.length] ?? 0)) & 0xff;
      const t = this.s[n] ?? 0;
      this.s[n] = this.s[j] ?? 0;
      this.s[j] = t;
    }
  }

  update(input: Buffer): Buffer {
    const out = Buffer.alloc(input.length);
    for (let n = 0; n < input.length; n++) {
      this.i = (this.i + 1) & 0xff;
      this.j = (this.j + (this.s[this.i] ?? 0)) & 0xff;
      const t = this.s[this.i] ?? 0;
      this.s[this.i] = this.s[this.j] ?? 0;
      this.s[this.j] = t;
      const k = this.s[((this.s[this.i] ?? 0) + (this.s[this.j] ?? 0)) & 0xff] ?? 0;
      out[n] = (input[n] ?? 0) ^ k;
    }
    return out;
  }
}

/** One-shot RC4 with a fresh key. */
export function rc4(key: Buffer, input: Buffer): Buffer {
  return new Rc4(key).update(input);
}

export function md5(...parts: Buffer[]): Buffer {
  const hash = createHash("md5");
  for (const part of parts) hash.update(part);
  return hash.digest();
}

export function hmacMd5(key: Buffer, ...parts: Buffer[]): Buffer {
  const mac = createHmac("md5", key);
  for (const part of parts) mac.update(part);
  return mac.digest();
}
