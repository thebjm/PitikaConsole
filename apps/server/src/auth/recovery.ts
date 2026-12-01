import { randomInt } from "node:crypto";
import { and, count, eq, gt, isNull, sql } from "drizzle-orm";
import { RECOVERY_CODE_COUNT } from "@pitikaconsole/shared";
import type { Db } from "../db/index.js";
import { emailTokens, mfaRecoveryCodes } from "../db/schema.js";
import { nowIso, randomToken, safeEqual, sha256Hex, uuidv7 } from "../lib/ids.js";
import type { AuthKey } from "./auth-key.js";

/** Unambiguous upper-case letters and digits (no 0/O, 1/I). 32 symbols, 10 per code = 50 bits. */
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function newCode(): string {
  let raw = "";
  for (let i = 0; i < 10; i++) raw += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)] ?? "A";
  return raw;
}

/** `7KQ4M2PX9D` → `7KQ4-M2PX-9D` (what people see; input accepts either). */
export function formatRecoveryCode(raw: string): string {
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8)}`;
}

export function normalizeRecoveryCode(value: string): string {
  return value.toUpperCase().replace(/[\s-]/g, "");
}

export const EMAIL_TOKEN_TTL_MS = 15 * 60 * 1000;
/** A forgotten-password link works for 30 minutes. */
export const PASSWORD_RESET_TTL_MS = 30 * 60 * 1000;

export type EmailTokenPurpose = "mfa_reset" | "password_reset";
/** At most this many reset e-mails per user per hour. */
export const EMAIL_TOKENS_PER_HOUR = 3;

/**
 * Authenticator recovery: single-use recovery codes and e-mailed one-time reset links.
 * Neither is stored in a usable form: codes as HMAC (auth.key), link tokens as SHA-256.
 */
export class RecoveryStore {
  constructor(
    private readonly db: Db,
    private readonly authKey: AuthKey,
    private readonly now: () => number,
  ) {}

  private hash(userId: string, raw: string): string {
    return this.authKey.hmac(`recovery-code:${userId}`, raw);
  }

  /** Replace the user's codes with 10 new ones; returns them formatted, for showing once. */
  generate(userId: string): string[] {
    const codes = new Set<string>();
    while (codes.size < RECOVERY_CODE_COUNT) codes.add(newCode());
    const createdAt = nowIso(this.now());
    this.db.transaction((tx) => {
      tx.delete(mfaRecoveryCodes).where(eq(mfaRecoveryCodes.userId, userId)).run();
      for (const raw of codes) {
        tx.insert(mfaRecoveryCodes)
          .values({
            id: uuidv7(this.now()),
            userId,
            codeHash: this.hash(userId, raw),
            usedAt: null,
            createdAt,
          })
          .run();
      }
    });
    return [...codes].map(formatRecoveryCode);
  }

  /** Mark one unused code as used. False for a wrong or already used code. */
  consume(userId: string, code: string): boolean {
    const raw = normalizeRecoveryCode(code);
    if (!/^[A-Z2-9]{10}$/.test(raw)) return false;
    const wanted = this.hash(userId, raw);
    const rows = this.db
      .select()
      .from(mfaRecoveryCodes)
      .where(and(eq(mfaRecoveryCodes.userId, userId), isNull(mfaRecoveryCodes.usedAt)))
      .all();
    const match = rows.find((row) => safeEqual(row.codeHash, wanted));
    if (match === undefined) return false;
    // Conditional update: two requests racing for the same code cannot both win.
    const changed = this.db
      .update(mfaRecoveryCodes)
      .set({ usedAt: nowIso(this.now()) })
      .where(and(eq(mfaRecoveryCodes.id, match.id), isNull(mfaRecoveryCodes.usedAt)))
      .run().changes;
    return changed === 1;
  }

  remaining(userId: string): number {
    return (
      this.db
        .select({ n: count() })
        .from(mfaRecoveryCodes)
        .where(and(eq(mfaRecoveryCodes.userId, userId), isNull(mfaRecoveryCodes.usedAt)))
        .get()?.n ?? 0
    );
  }

  generatedAt(userId: string): string | null {
    return (
      this.db
        .select({ at: sql<string | null>`max(${mfaRecoveryCodes.createdAt})` })
        .from(mfaRecoveryCodes)
        .where(eq(mfaRecoveryCodes.userId, userId))
        .get()?.at ?? null
    );
  }

  clear(userId: string): void {
    this.db.delete(mfaRecoveryCodes).where(eq(mfaRecoveryCodes.userId, userId)).run();
  }

  // ───────────── e-mailed reset links ─────────────

  /** Reset e-mails of this kind sent to this user in the last hour. */
  recentEmailTokens(userId: string, purpose: EmailTokenPurpose = "mfa_reset"): number {
    const since = nowIso(this.now() - 60 * 60 * 1000);
    return (
      this.db
        .select({ n: count() })
        .from(emailTokens)
        .where(
          and(
            eq(emailTokens.userId, userId),
            eq(emailTokens.purpose, purpose),
            gt(emailTokens.createdAt, since),
          ),
        )
        .get()?.n ?? 0
    );
  }

  /**
   * A new single-use token (returned once, for the link); earlier unused ones of the same kind
   * stop working. An authenticator-reset link and a password-reset link never stand in for each
   * other.
   */
  issueEmailToken(
    userId: string,
    purpose: EmailTokenPurpose = "mfa_reset",
    ttlMs: number = EMAIL_TOKEN_TTL_MS,
  ): string {
    const token = randomToken(32);
    const now = this.now();
    this.db.transaction((tx) => {
      tx.update(emailTokens)
        .set({ usedAt: nowIso(now) })
        .where(
          and(
            eq(emailTokens.userId, userId),
            eq(emailTokens.purpose, purpose),
            isNull(emailTokens.usedAt),
          ),
        )
        .run();
      tx.insert(emailTokens)
        .values({
          id: sha256Hex(token),
          userId,
          purpose,
          createdAt: nowIso(now),
          expiresAt: nowIso(now + ttlMs),
          usedAt: null,
        })
        .run();
    });
    return token;
  }

  /** The user id for a valid, unused, unexpired token of this kind, without using it up. */
  peekEmailToken(token: string, purpose: EmailTokenPurpose = "mfa_reset"): string | null {
    if (token.length < 20 || token.length > 200) return null;
    const row = this.db
      .select()
      .from(emailTokens)
      .where(eq(emailTokens.id, sha256Hex(token)))
      .get();
    if (row === undefined || row.usedAt !== null || row.purpose !== purpose) return null;
    if (Date.parse(row.expiresAt) <= this.now()) return null;
    return row.userId;
  }

  /** Use a token: the user id when it is valid, unused, unexpired and of this kind; else null. */
  consumeEmailToken(token: string, purpose: EmailTokenPurpose = "mfa_reset"): string | null {
    const userId = this.peekEmailToken(token, purpose);
    if (userId === null) return null;
    const id = sha256Hex(token);
    const changed = this.db
      .update(emailTokens)
      .set({ usedAt: nowIso(this.now()) })
      .where(and(eq(emailTokens.id, id), isNull(emailTokens.usedAt)))
      .run().changes;
    return changed === 1 ? userId : null;
  }

  /** Cancel every unused link of this kind for the user (e.g. after the password was reset). */
  revokeEmailTokens(userId: string, purpose: EmailTokenPurpose): void {
    this.db
      .update(emailTokens)
      .set({ usedAt: nowIso(this.now()) })
      .where(
        and(
          eq(emailTokens.userId, userId),
          eq(emailTokens.purpose, purpose),
          isNull(emailTokens.usedAt),
        ),
      )
      .run();
  }
}
