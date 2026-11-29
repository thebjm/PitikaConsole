import { createHmac, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { KEY_BYTES, openString, sealString, sodiumReady } from "../vault/crypto.js";

export const AUTH_KEY_FILE_NAME = "auth.key";

/**
 * Server-side key that seals TOTP secrets at rest. TOTP must work while the vault is locked (an
 * admin has to sign in to unlock it after a restart), so these secrets cannot use the vault key.
 * The key lives in a 0600 file in the data directory, next to but separate from the database:
 * a copied database alone does not reveal anyone's TOTP secret.
 */
export class AuthKey {
  private constructor(private readonly key: Uint8Array) {}

  /** Load `<dataDir>/auth.key`, creating it on first start. ":memory:" yields an ephemeral key. */
  static async load(dataDir: string): Promise<AuthKey> {
    await sodiumReady();
    if (dataDir === ":memory:") return new AuthKey(new Uint8Array(randomBytes(KEY_BYTES)));
    const dir = resolve(dataDir);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = resolve(dir, AUTH_KEY_FILE_NAME);
    if (!existsSync(file)) {
      writeFileSync(file, randomBytes(KEY_BYTES), { mode: 0o600, flag: "wx" });
    }
    chmodSync(file, 0o600);
    const key = readFileSync(file);
    if (key.length !== KEY_BYTES) {
      throw new Error(`${file} is corrupt: expected ${KEY_BYTES} bytes, found ${key.length}`);
    }
    return new AuthKey(new Uint8Array(key));
  }

  sealTotp(userId: string, secret: string, slot: "active" | "pending"): Buffer {
    return sealString(this.key, secret, `user:${userId}:totp:${slot}`);
  }

  openTotp(userId: string, blob: Uint8Array, slot: "active" | "pending"): string {
    return openString(this.key, blob, `user:${userId}:totp:${slot}`);
  }

  /**
   * Other server secrets that must work while the vault is locked: the LDAP bind password (users
   * sign in before anyone unlocks the vault) and the HTTPS private key (needed to start at all).
   * `context` binds a blob to its purpose, so one cannot be swapped in for another.
   */
  seal(context: string, value: string): Buffer {
    return sealString(this.key, value, `server:${context}`);
  }

  open(context: string, blob: Uint8Array): string {
    return openString(this.key, blob, `server:${context}`);
  }

  /**
   * Keyed hash (HMAC-SHA256, hex) for values that are only ever compared, such as recovery
   * codes: a copied database alone cannot be used to test guesses offline.
   */
  hmac(context: string, value: string): string {
    return createHmac("sha256", this.key).update(`hmac:${context}\0${value}`).digest("hex");
  }
}
