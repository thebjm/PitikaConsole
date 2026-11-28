import { randomBytes } from "node:crypto";
import { hashRaw } from "@node-rs/argon2";
import sodium from "libsodium-wrappers-sumo";

/** Argon2id parameters for deriving the vault key from the master password. */
export interface KdfParams {
  memoryKib: number;
  iterations: number;
  parallelism: number;
}

/** OWASP-recommended range for an interactive unlock on a small home server: 64 MiB, t=3. */
export const DEFAULT_KDF_PARAMS: KdfParams = {
  memoryKib: 64 * 1024,
  iterations: 3,
  parallelism: 1,
};

export const KEY_BYTES = 32;
export const SALT_BYTES = 16;
export const KDF_ALGORITHM = "argon2id-v19";

export class DecryptError extends Error {
  override readonly name = "DecryptError";
  constructor() {
    super("Decryption failed: wrong key or tampered data");
  }
}

let ready: Promise<void> | undefined;

/** libsodium is WebAssembly and must finish loading before first use. */
export function sodiumReady(): Promise<void> {
  ready ??= sodium.ready;
  return ready;
}

export function newSalt(): Buffer {
  return randomBytes(SALT_BYTES);
}

/** Derive a 32-byte key with Argon2id. Runs on the libuv thread pool, not the event loop. */
// Argon2id is the @node-rs/argon2 default (see auth/password.ts for why it is not passed).
export async function deriveKey(
  password: string,
  salt: Uint8Array,
  params: KdfParams,
): Promise<Uint8Array> {
  const raw = await hashRaw(password, {
    salt,
    memoryCost: params.memoryKib,
    timeCost: params.iterations,
    parallelism: params.parallelism,
    outputLen: KEY_BYTES,
  });
  const key = new Uint8Array(raw);
  raw.fill(0);
  return key;
}

/**
 * Encrypt with XChaCha20-Poly1305. Output is nonce (24 bytes) ‖ ciphertext+tag. `context` is
 * authenticated additional data that binds a blob to its row and column, so a ciphertext copied
 * into another record fails to decrypt.
 */
export function seal(key: Uint8Array, plaintext: Uint8Array, context: string): Buffer {
  const nonce = sodium.randombytes_buf(sodium.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES);
  const ciphertext = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(
    plaintext,
    context,
    null,
    nonce,
    key,
  );
  return Buffer.concat([nonce, ciphertext]);
}

export function open(key: Uint8Array, blob: Uint8Array, context: string): Uint8Array {
  const nonceBytes = sodium.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES;
  if (blob.length < nonceBytes + sodium.crypto_aead_xchacha20poly1305_ietf_ABYTES) {
    throw new DecryptError();
  }
  try {
    return sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
      null,
      blob.subarray(nonceBytes),
      context,
      blob.subarray(0, nonceBytes),
      key,
    );
  } catch {
    throw new DecryptError();
  }
}

export function sealString(key: Uint8Array, value: string, context: string): Buffer {
  const bytes = sodium.from_string(value);
  try {
    return seal(key, bytes, context);
  } finally {
    sodium.memzero(bytes);
  }
}

export function openString(key: Uint8Array, blob: Uint8Array, context: string): string {
  const bytes = open(key, blob, context);
  try {
    return sodium.to_string(bytes);
  } finally {
    sodium.memzero(bytes);
  }
}

/** Overwrite key material in place. */
export function wipe(bytes: Uint8Array): void {
  sodium.memzero(bytes);
}
