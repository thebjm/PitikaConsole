import { randomBytes } from "node:crypto";

// The vault recovery key: 32 random bytes, written for people as 52 base32 characters in groups
// of four ("RK1-ABCD-EFGH-..."). Only its public key is stored on the server (see vault.ts), so a
// lost recovery key cannot be shown again: the superuser can only generate a new one.

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no I, O, 0, 1
const PREFIX = "RK1";
export const RECOVERY_KEY_BYTES = 32;

export class InvalidRecoveryKeyError extends Error {
  override readonly name = "InvalidRecoveryKeyError";
  constructor() {
    super("That is not a valid recovery key");
  }
}

export function encodeRecoveryKey(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET.charAt((value >>> (bits - 5)) & 31);
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET.charAt((value << (5 - bits)) & 31);
  const groups = out.match(/.{1,4}/g) ?? [];
  return [PREFIX, ...groups].join("-");
}

/** Accepts any case, spaces or dashes; throws InvalidRecoveryKeyError on anything else. */
export function decodeRecoveryKey(text: string): Uint8Array {
  let cleaned = text.toUpperCase().replace(/[\s-]/g, "");
  if (cleaned.startsWith(PREFIX)) cleaned = cleaned.slice(PREFIX.length);
  if (cleaned.length !== Math.ceil((RECOVERY_KEY_BYTES * 8) / 5))
    throw new InvalidRecoveryKeyError();
  const bytes = new Uint8Array(RECOVERY_KEY_BYTES);
  let bits = 0;
  let value = 0;
  let index = 0;
  for (const char of cleaned) {
    const digit = ALPHABET.indexOf(char);
    if (digit < 0) throw new InvalidRecoveryKeyError();
    value = ((value << 5) | digit) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      if (index < RECOVERY_KEY_BYTES) bytes[index] = (value >>> (bits - 8)) & 0xff;
      index += 1;
      bits -= 8;
    }
  }
  if (index !== RECOVERY_KEY_BYTES) throw new InvalidRecoveryKeyError();
  return bytes;
}

export function newRecoveryKeyBytes(): Uint8Array {
  return new Uint8Array(randomBytes(RECOVERY_KEY_BYTES));
}
