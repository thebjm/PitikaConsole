import { randomInt, webcrypto } from "node:crypto";
import { eq } from "drizzle-orm";
import type { VaultAccessState, VaultStatus } from "@pitikaconsole/shared";
import type { Db } from "../db/index.js";
import { vaultMeta, vaultUserKeys } from "../db/schema.js";
import type { VaultUserKeyRow } from "../db/schema.js";
import { nowIso } from "../lib/ids.js";
import {
  DEFAULT_KDF_PARAMS,
  DecryptError,
  KEY_BYTES,
  deriveKey,
  newSalt,
  open,
  openString,
  seal,
  sealString,
  sodiumReady,
  wipe,
} from "./crypto.js";
import type { KdfParams } from "./crypto.js";
import { currentVaultScope } from "./scope.js";

const VERIFIER_PLAINTEXT = "pitikaconsole-vault-verifier-v1";
const VERIFIER_CONTEXT = "vault:verifier";
/** vault_meta.kdf_algorithm for a random data key that is only stored wrapped per user. */
export const DATA_KEY_ALGORITHM = "random-dek-v2";

function userKeyContext(userId: string): string {
  return `vault:user-key:${userId}`;
}

export class VaultLockedError extends Error {
  override readonly name = "VaultLockedError";
  constructor() {
    super("Vault is locked");
  }
}

export type VaultLockReason =
  "manual" | "idle" | "shutdown" | "signed_out" | "access_revoked" | "access_reset";

export interface VaultChange {
  sessionId: string;
  userId: string;
  locked: boolean;
  reason: VaultLockReason | "unlock" | "setup";
}

export interface VaultOptions {
  db: Db;
  kdfParams?: KdfParams;
  /** Lock a session's key after this long without vault use or activity. 0 disables. */
  idleTimeoutMs: number;
  now?: () => number;
  /** Is this browser session still signed in? Keys of ended sessions are dropped. */
  sessionExists?: (sessionId: string) => boolean;
  /** Called whenever a session's vault locks or unlocks (audit entries, WebSocket events). */
  onChange?: (event: VaultChange) => void;
}

interface Entry {
  key: Uint8Array;
  userId: string;
  lastActivity: number;
}

export type UnlockResult =
  | { ok: true; mustChange: boolean; claimedLegacy: boolean }
  | { ok: false; reason: "invalid" | "no_access" };

/** 24+ characters in groups (e.g. `Kq7m-Xp2R-9dTw-Hc4N-uV3e-7aZ`); shown once, changed at first use. */
export function generateTemporaryMasterPassword(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";
  const groups: string[] = [];
  for (let g = 0; g < 5; g++) {
    let part = "";
    for (let i = 0; i < 4; i++) part += alphabet[randomInt(alphabet.length)] ?? "x";
    groups.push(part);
  }
  // Every character class is present whatever the random part drew (dashes are the symbols).
  return `${groups.join("-")}-${String(randomInt(2, 10))}aZ`;
}

/**
 * The credential vault, unlocked per browser session.
 *
 * All saved credentials are encrypted with one organisation data key. That key is never stored in
 * the clear: every user who may use the vault has their own copy, sealed (XChaCha20-Poly1305)
 * with a key derived (Argon2id) from their own master password (vault_user_keys). Unlocking puts
 * the data key in memory for that browser session only; locking, signing out, the idle timeout or
 * a server restart overwrites it with zeros. Changing a master password re-seals only that
 * user's copy, so nobody else is affected and no credential is re-encrypted.
 *
 * Installs from before per-user master passwords (vault_meta.version = 1) derived the data key
 * from one shared master password. That key is kept (so no credential needs re-encrypting); an
 * admin who unlocks with the old shared password gets their own copy sealed with it, until the
 * shared password is retired in Settings.
 */
export class Vault {
  private readonly entries = new Map<string, Entry>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly now: () => number;
  private idleMs: number;
  private autoLockStarted = false;

  constructor(private readonly options: VaultOptions) {
    this.now = options.now ?? Date.now;
    this.idleMs = options.idleTimeoutMs;
  }

  get idleTimeoutMs(): number {
    return this.idleMs;
  }

  private get kdf(): KdfParams {
    return this.options.kdfParams ?? DEFAULT_KDF_PARAMS;
  }

  /** Change the per-session auto-lock timeout at runtime (Settings page). 0 turns it off. */
  setIdleTimeoutMs(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) throw new RangeError("idle timeout must be >= 0");
    if (ms === this.idleMs) return;
    this.idleMs = ms;
    if (this.autoLockStarted) {
      clearInterval(this.timer);
      this.timer = undefined;
      this.scheduleTimer();
      this.checkIdle();
    }
  }

  isInitialized(): boolean {
    return this.meta() !== undefined;
  }

  /** True while an admin may still claim access with the pre-upgrade shared master password. */
  legacySharedPasswordOpen(): boolean {
    const meta = this.meta();
    return meta !== undefined && meta.version === 1 && meta.legacyOpen;
  }

  accessState(userId: string): VaultAccessState {
    const row = this.userKey(userId);
    if (row === undefined) return "none";
    return row.mustChange ? "must_change" : "active";
  }

  /**
   * True when this user holds the only copy of the vault key and the old shared master password
   * no longer opens it: deleting them would make every saved credential unreadable for good.
   */
  isOnlyKeyHolder(userId: string): boolean {
    if (this.userKey(userId) === undefined) return false;
    if (this.legacySharedPasswordOpen()) return false;
    return this.usersWithAccess() === 1;
  }

  usersWithAccess(): number {
    return this.options.db.select({ id: vaultUserKeys.userId }).from(vaultUserKeys).all().length;
  }

  /**
   * Is the vault locked for this session? With no argument: for the code running now (see
   * scope.ts); the background scope counts as unlocked while any session is unlocked.
   */
  isLocked(sessionId?: string | null): boolean {
    if (sessionId === undefined) return this.keyInScope() === null;
    if (sessionId === null) return true;
    return this.entry(sessionId) === null;
  }

  /** The user whose key this session holds (null when locked). */
  sessionUser(sessionId: string): string | null {
    return this.entry(sessionId)?.userId ?? null;
  }

  status(sessionId: string | null, userId: string | null): VaultStatus {
    const entry = sessionId === null ? null : this.entry(sessionId);
    const timeout = this.idleMs;
    return {
      initialized: this.isInitialized(),
      locked: entry === null,
      idleTimeoutSeconds: Math.round(timeout / 1000),
      autoLockAt: entry === null || timeout === 0 ? null : nowIso(entry.lastActivity + timeout),
      access: userId === null ? "none" : this.accessState(userId),
      legacySharedPassword: this.legacySharedPasswordOpen(),
    };
  }

  /**
   * First run: create a random data key, give the first admin their own copy sealed with their
   * master password, and unlock it for the setup session.
   */
  async initialize(userId: string, sessionId: string, masterPassword: string): Promise<void> {
    if (this.isInitialized()) throw new Error("Vault is already initialized");
    await sodiumReady();
    const dek = new Uint8Array(KEY_BYTES);
    webcrypto.getRandomValues(dek);
    const verifier = sealString(dek, VERIFIER_PLAINTEXT, VERIFIER_CONTEXT);
    const params = this.kdf;
    const wrapped = await this.wrap(userId, dek, masterPassword);
    const now = nowIso(this.now());
    this.options.db.transaction((tx) => {
      tx.insert(vaultMeta)
        .values({
          id: 1,
          kdfAlgorithm: DATA_KEY_ALGORITHM,
          // Unused for a random data key; kept non-empty for the NOT NULL columns.
          kdfSalt: newSalt(),
          kdfMemoryKib: params.memoryKib,
          kdfIterations: params.iterations,
          kdfParallelism: params.parallelism,
          verifier,
          createdAt: now,
          version: 2,
          legacyOpen: false,
        })
        .run();
      tx.insert(vaultUserKeys)
        .values({
          userId,
          ...wrapped,
          mustChange: false,
          grantedBy: null,
          createdAt: now,
          updatedAt: now,
        })
        .run();
    });
    this.setEntry(sessionId, userId, dek, "setup");
  }

  /**
   * Unlock for one browser session with this user's own master password. `allowLegacy` lets a
   * user without their own copy claim one with the pre-upgrade shared master password (admins).
   */
  async unlock(
    sessionId: string,
    userId: string,
    masterPassword: string,
    allowLegacy: boolean,
  ): Promise<UnlockResult> {
    const meta = this.meta();
    if (meta === undefined) throw new Error("Vault is not initialized");
    await sodiumReady();
    const row = this.userKey(userId);
    if (row !== undefined) {
      const dek = await this.unwrap(row, masterPassword);
      if (dek === null) return { ok: false, reason: "invalid" };
      this.setEntry(sessionId, userId, dek, "unlock");
      return { ok: true, mustChange: row.mustChange, claimedLegacy: false };
    }
    if (!(allowLegacy && meta.version === 1 && meta.legacyOpen)) {
      return { ok: false, reason: "no_access" };
    }
    const dek = await deriveKey(masterPassword, meta.kdfSalt, {
      memoryKib: meta.kdfMemoryKib,
      iterations: meta.kdfIterations,
      parallelism: meta.kdfParallelism,
    });
    if (!this.verifies(dek, meta.verifier)) {
      wipe(dek);
      return { ok: false, reason: "invalid" };
    }
    // The shared master password becomes this admin's own (they can change it any time).
    await this.storeUserKey(userId, dek, masterPassword, false, null);
    this.setEntry(sessionId, userId, dek, "unlock");
    return { ok: true, mustChange: false, claimedLegacy: true };
  }

  /** Check a master password without unlocking anything. */
  async verifyMasterPassword(userId: string, masterPassword: string): Promise<boolean> {
    const row = this.userKey(userId);
    if (row === undefined) return false;
    const dek = await this.unwrap(row, masterPassword);
    if (dek === null) return false;
    wipe(dek);
    return true;
  }

  /** Re-seal this user's copy under a new master password (the data key does not change). */
  async changeMasterPassword(userId: string, current: string, next: string): Promise<boolean> {
    const row = this.userKey(userId);
    if (row === undefined) return false;
    const dek = await this.unwrap(row, current);
    if (dek === null) return false;
    try {
      await this.storeUserKey(userId, dek, next, false, row.grantedBy);
    } finally {
      wipe(dek);
    }
    return true;
  }

  /** After unlocking with a temporary password: set the user's own (session already unlocked). */
  async setOwnMasterPassword(sessionId: string, userId: string, next: string): Promise<void> {
    const entry = this.entry(sessionId);
    if (entry === null || entry.userId !== userId) throw new VaultLockedError();
    const row = this.userKey(userId);
    await this.storeUserKey(userId, entry.key, next, false, row?.grantedBy ?? null);
  }

  /**
   * Give a user their own copy of the data key under a new temporary master password, using the
   * granting person's unlocked session. Replaces any existing copy (reset). Returns the
   * temporary password, which is shown once and must be changed at the user's first unlock.
   */
  async grantAccess(
    grantorSessionId: string,
    targetUserId: string,
    grantedBy: string,
  ): Promise<string> {
    const entry = this.entry(grantorSessionId);
    if (entry === null) throw new VaultLockedError();
    const temporary = generateTemporaryMasterPassword();
    await this.storeUserKey(targetUserId, entry.key, temporary, true, grantedBy);
    // A reset must not leave the user's other sessions unlocked under the old grant.
    if (targetUserId !== entry.userId) this.lockUser(targetUserId, "access_reset");
    return temporary;
  }

  revokeAccess(userId: string): boolean {
    const removed =
      this.options.db.delete(vaultUserKeys).where(eq(vaultUserKeys.userId, userId)).run().changes >
      0;
    this.lockUser(userId, "access_revoked");
    return removed;
  }

  /** Stop accepting the pre-upgrade shared master password (needs someone with their own copy). */
  retireLegacySharedPassword(): boolean {
    if (!this.legacySharedPasswordOpen()) return false;
    if (this.usersWithAccess() === 0) {
      throw new Error("Nobody has their own master password yet");
    }
    this.options.db.update(vaultMeta).set({ legacyOpen: false }).where(eq(vaultMeta.id, 1)).run();
    return true;
  }

  /** Lock one session (its key is overwritten with zeros). */
  lockSession(sessionId: string, reason: VaultLockReason = "manual"): boolean {
    const entry = this.entries.get(sessionId);
    if (entry === undefined) return false;
    wipe(entry.key);
    this.entries.delete(sessionId);
    this.options.onChange?.({ sessionId, userId: entry.userId, locked: true, reason });
    return true;
  }

  lockUser(userId: string, reason: VaultLockReason): void {
    for (const [id, entry] of [...this.entries]) {
      if (entry.userId === userId) this.lockSession(id, reason);
    }
  }

  /** Lock every session. */
  lock(reason: VaultLockReason = "manual"): void {
    for (const id of [...this.entries.keys()]) this.lockSession(id, reason);
  }

  /** The setup / MFA steps replace the session token: carry an unlocked key across. */
  renameSession(oldId: string, newId: string): void {
    const entry = this.entries.get(oldId);
    if (entry === undefined || oldId === newId) return;
    this.entries.delete(oldId);
    this.entries.set(newId, entry);
  }

  /** Record activity so the session's idle timer starts over. No effect while locked. */
  touch(sessionId: string): void {
    const entry = this.entries.get(sessionId);
    if (entry !== undefined) entry.lastActivity = this.now();
  }

  /** Encrypt with the key of the code running now (see scope.ts). */
  encrypt(value: string, context: string): Buffer {
    const entry = this.requireScoped();
    entry.lastActivity = this.now();
    return sealString(entry.key, value, context);
  }

  decrypt(blob: Uint8Array, context: string): string {
    const entry = this.requireScoped();
    entry.lastActivity = this.now();
    return openString(entry.key, blob, context);
  }

  /** Lock sessions idle longer than the timeout and drop keys of ended sessions. */
  checkIdle(): void {
    for (const id of [...this.entries.keys()]) this.entry(id);
  }

  startAutoLock(): void {
    this.autoLockStarted = true;
    this.scheduleTimer();
  }

  private scheduleTimer(): void {
    if (this.timer !== undefined) return;
    const interval =
      this.idleMs === 0 ? 30_000 : Math.max(1000, Math.min(30_000, Math.floor(this.idleMs / 4)));
    this.timer = setInterval(() => {
      this.checkIdle();
    }, interval);
    this.timer.unref();
  }

  stop(): void {
    this.autoLockStarted = false;
    clearInterval(this.timer);
    this.timer = undefined;
    this.lock("shutdown");
  }

  /** Test hook exposing a session's live key buffer so tests can prove it is zeroed on lock. */
  keyBufferForTests(sessionId?: string): Uint8Array | null {
    if (sessionId !== undefined) return this.entries.get(sessionId)?.key ?? null;
    return [...this.entries.values()][0]?.key ?? null;
  }

  /** Test hook: number of unlocked sessions. */
  unlockedSessionCount(): number {
    return this.entries.size;
  }

  // ───────────── internals ─────────────

  private entry(sessionId: string): Entry | null {
    const entry = this.entries.get(sessionId);
    if (entry === undefined) return null;
    if (this.options.sessionExists !== undefined && !this.options.sessionExists(sessionId)) {
      this.lockSession(sessionId, "signed_out");
      return null;
    }
    if (this.idleMs > 0 && this.now() - entry.lastActivity >= this.idleMs) {
      this.lockSession(sessionId, "idle");
      return null;
    }
    return entry;
  }

  private keyInScope(): Entry | null {
    const scope = currentVaultScope();
    if (scope === undefined) return null;
    if (scope.kind === "session") return this.entry(scope.sessionId);
    for (const id of [...this.entries.keys()]) {
      const entry = this.entry(id);
      if (entry !== null) return entry;
    }
    return null;
  }

  private requireScoped(): Entry {
    const entry = this.keyInScope();
    if (entry === null) throw new VaultLockedError();
    return entry;
  }

  private setEntry(
    sessionId: string,
    userId: string,
    dek: Uint8Array,
    reason: "unlock" | "setup",
  ): void {
    const previous = this.entries.get(sessionId);
    if (previous !== undefined && previous.key !== dek) wipe(previous.key);
    this.entries.set(sessionId, { key: dek, userId, lastActivity: this.now() });
    if (previous === undefined) {
      this.options.onChange?.({ sessionId, userId, locked: false, reason });
    }
  }

  private verifies(dek: Uint8Array, verifier: Uint8Array): boolean {
    try {
      return openString(dek, verifier, VERIFIER_CONTEXT) === VERIFIER_PLAINTEXT;
    } catch (error) {
      if (error instanceof DecryptError) return false;
      throw error;
    }
  }

  private async wrap(userId: string, dek: Uint8Array, masterPassword: string) {
    const params = this.kdf;
    const salt = newSalt();
    const kek = await deriveKey(masterPassword, salt, params);
    try {
      return {
        kdfSalt: salt,
        kdfMemoryKib: params.memoryKib,
        kdfIterations: params.iterations,
        kdfParallelism: params.parallelism,
        wrappedKey: seal(kek, dek, userKeyContext(userId)),
      };
    } finally {
      wipe(kek);
    }
  }

  private async unwrap(row: VaultUserKeyRow, masterPassword: string): Promise<Uint8Array | null> {
    await sodiumReady();
    const kek = await deriveKey(masterPassword, row.kdfSalt, {
      memoryKib: row.kdfMemoryKib,
      iterations: row.kdfIterations,
      parallelism: row.kdfParallelism,
    });
    let dek: Uint8Array;
    try {
      dek = open(kek, row.wrappedKey, userKeyContext(row.userId));
    } catch (error) {
      if (error instanceof DecryptError) return null;
      throw error;
    } finally {
      wipe(kek);
    }
    const meta = this.meta();
    if (meta === undefined || dek.length !== KEY_BYTES || !this.verifies(dek, meta.verifier)) {
      wipe(dek);
      return null;
    }
    return dek;
  }

  private async storeUserKey(
    userId: string,
    dek: Uint8Array,
    masterPassword: string,
    mustChange: boolean,
    grantedBy: string | null,
  ): Promise<void> {
    const wrapped = await this.wrap(userId, dek, masterPassword);
    const now = nowIso(this.now());
    this.options.db
      .insert(vaultUserKeys)
      .values({ userId, ...wrapped, mustChange, grantedBy, createdAt: now, updatedAt: now })
      .onConflictDoUpdate({
        target: vaultUserKeys.userId,
        set: { ...wrapped, mustChange, grantedBy, updatedAt: now },
      })
      .run();
  }

  private userKey(userId: string): VaultUserKeyRow | undefined {
    return this.options.db
      .select()
      .from(vaultUserKeys)
      .where(eq(vaultUserKeys.userId, userId))
      .get();
  }

  private meta() {
    return this.options.db.select().from(vaultMeta).where(eq(vaultMeta.id, 1)).get();
  }
}
