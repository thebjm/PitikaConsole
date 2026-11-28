import { randomToken, sha256Hex } from "../lib/ids.js";

/**
 * Single-use, short-lived tokens that bind a WebSocket tunnel to an already authorised session.
 * Browsers cannot set headers on a WebSocket handshake, so the token travels in the URL; only its
 * SHA-256 is kept, it expires after `ttlMs`, and the first `consume` removes it.
 */
export class TunnelTokenStore<T> {
  private readonly tokens = new Map<string, { value: T; expiresAt: number }>();

  constructor(
    private readonly ttlMs = 30_000,
    private readonly now: () => number = Date.now,
  ) {}

  issue(value: T): { token: string; expiresAt: number } {
    this.purge();
    const token = randomToken(32);
    const expiresAt = this.now() + this.ttlMs;
    this.tokens.set(sha256Hex(token), { value, expiresAt });
    return { token, expiresAt };
  }

  /** The bound value once; a second use, an unknown token or an expired one returns null. */
  consume(token: string): T | null {
    if (token.length < 32 || token.length > 100) return null;
    const key = sha256Hex(token);
    const found = this.tokens.get(key);
    if (found === undefined) return null;
    this.tokens.delete(key);
    return found.expiresAt > this.now() ? found.value : null;
  }

  /** Drop every token whose value matches, e.g. when the session it would open is closed. */
  revokeWhere(predicate: (value: T) => boolean): void {
    for (const [key, entry] of this.tokens) {
      if (predicate(entry.value)) this.tokens.delete(key);
    }
  }

  get size(): number {
    this.purge();
    return this.tokens.size;
  }

  private purge(): void {
    const now = this.now();
    for (const [key, entry] of this.tokens) {
      if (entry.expiresAt <= now) this.tokens.delete(key);
    }
  }
}
