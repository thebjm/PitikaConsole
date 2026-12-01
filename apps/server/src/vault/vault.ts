import crypto, { randomInt, webcrypto } from "node:crypto";
import { eq } from "drizzle-orm";
import type { VaultAccessState, VaultStatus } from "@pitikaconsole/shared";
import type { Db } from "../db/index.js";
import {
  personalCredentials,
  personalVaults,
  vaultMeta,
  vaultRecovery,
  vaultUserKeys,
} from "../db/schema.js";
import type { PersonalVaultRow, VaultUserKeyRow } from "../db/schema.js";
import { nowIso } from "../lib/ids.js";
import {
  DEFAULT_KDF_PARAMS,
  DecryptError,
  KEY_BYTES,
  boxKeyPairFrom,
  bytesEqual,
  deriveKey,
  newSalt,
  open,
  openSealed,
  openString,
  randomKey,
  seal,
  sealString,
  sealTo,
  sodiumReady,
  wipe,
} from "./crypto.js";
import {
  InvalidRecoveryKeyError,
  decodeRecoveryKey,
  encodeRecoveryKey,
  newRecoveryKeyBytes,
} from "./recovery-key.js";
import type { KdfParams } from "./crypto.js";
import { currentVaultScope } from "./scope.js";

const VERIFIER_PLAINTEXT = "pitikaconsole-vault-verifier-v1";
const VERIFIER_CONTEXT = "vault:verifier";
/** vault_meta.kdf_algorithm for a random data key that is only stored wrapped per user. */
export const DATA_KEY_ALGORITHM = "random-dek-v2";

function userKeyContext(userId: string): string {
  return `vault:user-key:${userId}`;
}

function personalKeyContext(userId: string): string {
  return `vault:personal-key:${userId}`;
}

const PERSONAL_BOX_PURPOSE = "pitikaconsole-personal-box-v1";
const RECOVERY_BOX_PURPOSE = "pitikaconsole-recovery-box-v1";

/** The person resetting cannot do it this way (message is safe to show). */
export class VaultResetError extends Error {
  override readonly name = "VaultResetError";
  constructor(
    readonly code: "personal_not_covered" | "no_recovery_key" | "not_initialized",
    message: string,
  ) {
    super(message);
  }
}

export { InvalidRecoveryKeyError };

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
  /** The shared vault data key (null: this user has no shared vault access). */
  key: Uint8Array | null;
  /** This user's personal vault key. */
  personal: Uint8Array | null;
  userId: string;
  lastActivity: number;
}

export type UnlockResult =
  | {
      ok: true;
      mustChange: boolean;
      claimedLegacy: boolean;
      /** Shared vault access given while they had a personal vault, taken up now. */
      claimedGrant: boolean;
      /** Their personal vault was created at this unlock. */
      createdPersonal: boolean;
    }
  | { ok: false; reason: "invalid" | "no_access" };

export type PersonalVaultState = "none" | "active" | "must_change";

export interface ResetResult {
  temporaryMasterPassword: string;
  /** Personal credentials kept (opened with the recovery key) or the vault was empty anyway. */
  personalKept: boolean;
  /** Number of personal credentials removed (reset without the recovery key). */
  personalRemoved: number;
  /** Shared vault access: "kept" (re-sealed), "removed" (needs re-granting) or "none" (had none). */
  shared: "kept" | "removed" | "none";
}

export interface RecoveryKeyStatus {
  exists: boolean;
  createdAt: string | null;
  createdBy: string | null;
  /** Personal vaults whose key is sealed to the current recovery key. */
  personalCovered: number;
  personalTotal: number;
  /** The shared vault key is sealed to it. */
  sharedCovered: boolean;
}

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

  /** Shared vault access: "pending" = given, taken up at the user's next unlock. */
  accessState(userId: string): VaultAccessState {
    const row = this.userKey(userId);
    if (row === undefined) {
      return this.personalRow(userId)?.pendingSharedKey != null ? "pending" : "none";
    }
    return row.mustChange ? "must_change" : "active";
  }

  personalState(userId: string): PersonalVaultState {
    const row = this.personalRow(userId);
    if (row === undefined) return "none";
    return row.mustChange ? "must_change" : "active";
  }

  /** Does this user have any master password (personal vault or a copy of the shared key)? */
  hasMasterPassword(userId: string): boolean {
    return this.personalRow(userId) !== undefined || this.userKey(userId) !== undefined;
  }

  /**
   * True when this user holds the only copy of the vault key and the old shared master password
   * no longer opens it: deleting them would make every saved credential unreadable for good.
   */
  isOnlyKeyHolder(userId: string): boolean {
    if (this.userKey(userId) === undefined) return false;
    if (this.legacySharedPasswordOpen()) return false;
    // A recovery key holding a copy of the shared key can always give access again.
    if (this.recoveryRow()?.sharedEscrow != null) return false;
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
    return this.entry(sessionId)?.key == null;
  }

  /** Nothing at all is unlocked in this session (neither shared nor personal vault). */
  isSessionLocked(sessionId: string): boolean {
    return this.entry(sessionId) === null;
  }

  isPersonalUnlocked(sessionId: string): boolean {
    return this.entry(sessionId)?.personal != null;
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
      sharedUnlocked: entry?.key != null,
      personalUnlocked: entry?.personal != null,
      idleTimeoutSeconds: Math.round(timeout / 1000),
      autoLockAt: entry === null || timeout === 0 ? null : nowIso(entry.lastActivity + timeout),
      access: userId === null ? "none" : this.accessState(userId),
      personal: userId === null ? "none" : this.personalState(userId),
      legacySharedPassword: this.legacySharedPasswordOpen(),
      recoveryKey: this.recoveryRow() !== undefined,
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
    const personal = randomKey();
    const personalRow = await this.personalRecord(userId, personal, masterPassword, false);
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
      tx.insert(personalVaults).values(personalRow).run();
    });
    this.setEntry(sessionId, userId, dek, personal, "setup");
  }

  /**
   * Unlock for one browser session with this user's own master password: their personal vault
   * and, when they have shared vault access, their copy of the shared key. `allowLegacy` lets a
   * user without their own copy claim one with the pre-upgrade shared master password (admins).
   * A user who only had shared access before personal vaults gets a personal vault here, sealed
   * with the same password.
   */
  async unlock(
    sessionId: string,
    userId: string,
    masterPassword: string,
    allowLegacy: boolean,
  ): Promise<UnlockResult> {
    const meta = this.meta();
    await sodiumReady();
    const personalRow = this.personalRow(userId);
    const sharedRow = this.userKey(userId);
    let personal: Uint8Array;
    let dek: Uint8Array | null = null;
    let claimedLegacy = false;
    let claimedGrant = false;
    let createdPersonal = false;
    let mustChange = false;

    if (personalRow !== undefined) {
      const opened = await this.unwrapPersonal(personalRow, masterPassword);
      if (opened === null) return { ok: false, reason: "invalid" };
      personal = opened;
      mustChange = personalRow.mustChange;
      if (sharedRow !== undefined) {
        // Normally sealed with the same password; if not, the shared vault just stays locked.
        dek = await this.unwrap(sharedRow, masterPassword);
      }
      if (personalRow.pendingSharedKey !== null) {
        const granted = this.openPending(personalRow, personal);
        if (granted !== null) {
          if (dek !== null) wipe(dek);
          dek = granted;
          await this.storeUserKey(
            userId,
            dek,
            masterPassword,
            personalRow.mustChange,
            personalRow.pendingGrantedBy,
          );
          claimedGrant = true;
        }
        this.options.db
          .update(personalVaults)
          .set({ pendingSharedKey: null, pendingGrantedBy: null })
          .where(eq(personalVaults.userId, userId))
          .run();
      }
    } else if (sharedRow !== undefined) {
      dek = await this.unwrap(sharedRow, masterPassword);
      if (dek === null) return { ok: false, reason: "invalid" };
      mustChange = sharedRow.mustChange;
      personal = randomKey();
      await this.storePersonal(userId, personal, masterPassword, sharedRow.mustChange);
      createdPersonal = true;
    } else {
      if (meta === undefined) throw new Error("Vault is not initialized");
      if (!(allowLegacy && meta.version === 1 && meta.legacyOpen)) {
        return { ok: false, reason: "no_access" };
      }
      dek = await deriveKey(masterPassword, meta.kdfSalt, {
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
      personal = randomKey();
      await this.storePersonal(userId, personal, masterPassword, false);
      claimedLegacy = true;
      createdPersonal = true;
    }
    this.ensureEscrow(userId, personal);
    this.setEntry(sessionId, userId, dek, personal, "unlock");
    return { ok: true, mustChange, claimedLegacy, claimedGrant, createdPersonal };
  }

  /**
   * A user with no master password at all (no shared vault access) creates their personal vault
   * and unlocks it for this session.
   */
  async createPersonalVault(
    sessionId: string,
    userId: string,
    masterPassword: string,
  ): Promise<void> {
    if (this.hasMasterPassword(userId)) throw new Error("This user already has a master password");
    await sodiumReady();
    const personal = randomKey();
    await this.storePersonal(userId, personal, masterPassword, false);
    this.ensureEscrow(userId, personal);
    this.setEntry(sessionId, userId, null, personal, "unlock");
  }

  /** Check a master password without unlocking anything. */
  async verifyMasterPassword(userId: string, masterPassword: string): Promise<boolean> {
    const personalRow = this.personalRow(userId);
    if (personalRow !== undefined) {
      const personal = await this.unwrapPersonal(personalRow, masterPassword);
      if (personal === null) return false;
      wipe(personal);
      return true;
    }
    const row = this.userKey(userId);
    if (row === undefined) return false;
    const dek = await this.unwrap(row, masterPassword);
    if (dek === null) return false;
    wipe(dek);
    return true;
  }

  /** Is the current master password a temporary one (personal vault or shared copy)? */
  mustChangeMasterPassword(userId: string): boolean {
    return (
      this.personalRow(userId)?.mustChange === true || this.userKey(userId)?.mustChange === true
    );
  }

  /** Re-seal this user's copy under a new master password (the data key does not change). */
  async changeMasterPassword(userId: string, current: string, next: string): Promise<boolean> {
    const personalRow = this.personalRow(userId);
    const row = this.userKey(userId);
    if (personalRow === undefined && row === undefined) return false;
    const personal =
      personalRow === undefined ? null : await this.unwrapPersonal(personalRow, current);
    if (personalRow !== undefined && personal === null) return false;
    const dek = row === undefined ? null : await this.unwrap(row, current);
    if (personalRow === undefined && dek === null) return false;
    try {
      if (personal !== null) await this.storePersonal(userId, personal, next, false);
      if (dek !== null && row !== undefined) {
        await this.storeUserKey(userId, dek, next, false, row.grantedBy);
      }
    } finally {
      if (personal !== null) wipe(personal);
      if (dek !== null) wipe(dek);
    }
    return true;
  }

  /** After unlocking with a temporary password: set the user's own (session already unlocked). */
  async setOwnMasterPassword(sessionId: string, userId: string, next: string): Promise<void> {
    const entry = this.entry(sessionId);
    if (entry === null || entry.userId !== userId) throw new VaultLockedError();
    if (entry.personal !== null) await this.storePersonal(userId, entry.personal, next, false);
    if (entry.key !== null) {
      const row = this.userKey(userId);
      await this.storeUserKey(userId, entry.key, next, false, row?.grantedBy ?? null);
    }
  }

  /**
   * Give a user shared vault access, using the granting person's unlocked session.
   *
   * - The user has a personal vault: the shared key is sealed to their personal public key and
   *   taken up at their next unlock with their usual master password. Returns null (no password).
   * - Otherwise: their own copy under a new temporary master password, which is returned (shown
   *   once) and must be changed at their first unlock. Replaces any existing copy.
   */
  async grantAccess(
    grantorSessionId: string,
    targetUserId: string,
    grantedBy: string,
  ): Promise<string | null> {
    const entry = this.entry(grantorSessionId);
    if (entry?.key == null) throw new VaultLockedError();
    await sodiumReady();
    const personalRow = this.personalRow(targetUserId);
    if (personalRow !== undefined && targetUserId !== entry.userId) {
      const sealed = sealTo(personalRow.publicKey, entry.key);
      this.options.db.transaction((tx) => {
        tx.delete(vaultUserKeys).where(eq(vaultUserKeys.userId, targetUserId)).run();
        tx.update(personalVaults)
          .set({
            pendingSharedKey: sealed,
            pendingGrantedBy: grantedBy,
            updatedAt: nowIso(this.now()),
          })
          .where(eq(personalVaults.userId, targetUserId))
          .run();
      });
      this.lockUser(targetUserId, "access_reset");
      return null;
    }
    const temporary = generateTemporaryMasterPassword();
    await this.storeUserKey(targetUserId, entry.key, temporary, true, grantedBy);
    // A reset must not leave the user's other sessions unlocked under the old grant.
    if (targetUserId !== entry.userId) this.lockUser(targetUserId, "access_reset");
    return temporary;
  }

  revokeAccess(userId: string): boolean {
    const hadPending = this.personalRow(userId)?.pendingSharedKey != null;
    const removed =
      this.options.db.delete(vaultUserKeys).where(eq(vaultUserKeys.userId, userId)).run().changes >
      0;
    if (hadPending) {
      this.options.db
        .update(personalVaults)
        .set({ pendingSharedKey: null, pendingGrantedBy: null })
        .where(eq(personalVaults.userId, userId))
        .run();
    }
    this.lockUser(userId, "access_revoked");
    return removed || hadPending;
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

  // ───────────── Vault password reset and the recovery key ─────────────

  /**
   * The superuser resets someone's forgotten master password (their own too) to a temporary one,
   * which must be changed at the next unlock.
   *
   * With the recovery key: the personal vault is opened with its recovery copy, so every personal
   * credential is kept; shared access is re-sealed (from the recovery copy of the shared key, or
   * the superuser's own unlocked session). Fails with `personal_not_covered` if that personal
   * vault has not been sealed to the current recovery key yet, unless `allowEmpty` is set.
   *
   * Without it: nobody can open the old personal vault, so it is emptied (a new, empty one is
   * sealed with the temporary password). Shared access is re-sealed from the superuser's unlocked
   * session when possible, else removed (give it again later).
   */
  async resetMasterPassword(
    actorSessionId: string,
    targetUserId: string,
    options: { recoveryKey?: string; allowEmpty?: boolean },
  ): Promise<ResetResult> {
    if (!this.isInitialized()) {
      throw new VaultResetError("not_initialized", "The vault has not been set up");
    }
    await sodiumReady();
    const personalRow = this.personalRow(targetUserId);
    const sharedRow = this.userKey(targetUserId);
    const hadShared = sharedRow !== undefined || personalRow?.pendingSharedKey != null;
    const actor = this.entry(actorSessionId);

    let personal: Uint8Array | null = null;
    let dek: Uint8Array | null = null;
    if (options.recoveryKey !== undefined) {
      const pair = this.recoveryPair(options.recoveryKey);
      const recovery = this.recoveryRow();
      try {
        if (personalRow !== undefined) {
          if (
            personalRow.recoveryEscrow !== null &&
            personalRow.recoveryKeyId === recovery?.keyId
          ) {
            personal = this.openOrNull(pair, personalRow.recoveryEscrow);
          }
          if (personal === null && options.allowEmpty !== true) {
            throw new VaultResetError(
              "personal_not_covered",
              "This person's personal vault is not covered by the recovery key yet (they have not unlocked since it was made). Resetting empties it.",
            );
          }
        }
        if (hadShared && recovery?.sharedEscrow != null) {
          dek = this.openOrNull(pair, recovery.sharedEscrow);
        }
      } finally {
        wipe(pair.privateKey);
      }
    }
    if (hadShared && dek === null && actor?.key != null) dek = new Uint8Array(actor.key);

    const personalKept = personalRow === undefined || personal !== null;
    let personalRemoved = 0;
    if (personal === null) {
      personalRemoved = this.options.db
        .delete(personalCredentials)
        .where(eq(personalCredentials.userId, targetUserId))
        .run().changes;
      personal = randomKey();
    }
    const temporary = generateTemporaryMasterPassword();
    try {
      await this.storePersonal(targetUserId, personal, temporary, true);
      this.ensureEscrow(targetUserId, personal);
      let shared: ResetResult["shared"] = "none";
      if (hadShared) {
        if (dek !== null) {
          await this.storeUserKey(targetUserId, dek, temporary, true, sharedRow?.grantedBy ?? null);
          shared = "kept";
        } else {
          this.options.db.delete(vaultUserKeys).where(eq(vaultUserKeys.userId, targetUserId)).run();
          shared = "removed";
        }
      }
      this.lockUser(targetUserId, "access_reset");
      return { temporaryMasterPassword: temporary, personalKept, personalRemoved, shared };
    } finally {
      wipe(personal);
      if (dek !== null) wipe(dek);
    }
  }

  /**
   * The superuser forgot their own master password: open their personal vault and the shared
   * vault with the recovery key, set a new master password and unlock this session.
   */
  async recoverOwnVault(
    sessionId: string,
    userId: string,
    recoveryKey: string,
    newMasterPassword: string,
    allowEmpty: boolean,
  ): Promise<{ personalKept: boolean; personalRemoved: number; shared: ResetResult["shared"] }> {
    const recovery = this.recoveryRow();
    if (recovery === undefined) {
      throw new VaultResetError("no_recovery_key", "No recovery key has been made for this vault");
    }
    await sodiumReady();
    const pair = this.recoveryPair(recoveryKey);
    const personalRow = this.personalRow(userId);
    const sharedRow = this.userKey(userId);
    let personal: Uint8Array | null = null;
    let dek: Uint8Array | null = null;
    try {
      if (personalRow?.recoveryEscrow != null && personalRow.recoveryKeyId === recovery.keyId) {
        personal = this.openOrNull(pair, personalRow.recoveryEscrow);
      }
      if (personalRow !== undefined && personal === null && !allowEmpty) {
        throw new VaultResetError(
          "personal_not_covered",
          "Your personal vault is not covered by this recovery key. Continuing empties it.",
        );
      }
      if (recovery.sharedEscrow !== null) dek = this.openOrNull(pair, recovery.sharedEscrow);
    } finally {
      wipe(pair.privateKey);
    }
    const personalKept = personalRow === undefined || personal !== null;
    let personalRemoved = 0;
    if (personal === null) {
      personalRemoved = this.options.db
        .delete(personalCredentials)
        .where(eq(personalCredentials.userId, userId))
        .run().changes;
      personal = randomKey();
    }
    await this.storePersonal(userId, personal, newMasterPassword, false);
    this.ensureEscrow(userId, personal);
    let shared: ResetResult["shared"] = "none";
    if (dek !== null) {
      await this.storeUserKey(userId, dek, newMasterPassword, false, sharedRow?.grantedBy ?? null);
      shared = "kept";
    } else if (sharedRow !== undefined) {
      this.options.db.delete(vaultUserKeys).where(eq(vaultUserKeys.userId, userId)).run();
      shared = "removed";
    }
    this.lockUser(userId, "access_reset");
    this.setEntry(sessionId, userId, dek, personal, "unlock");
    return { personalKept, personalRemoved, shared };
  }

  /**
   * Make a new recovery key (replacing any old one). Needs this session's shared vault unlocked
   * when the vault has one, so the shared key can be sealed to it. The key is returned once and
   * never stored. Personal vaults open right now are covered at once; everyone else's is covered
   * the next time they unlock.
   */
  async createRecoveryKey(sessionId: string, createdBy: string): Promise<string> {
    const entry = this.entry(sessionId);
    if (entry === null || (this.isInitialized() && entry.key === null)) {
      throw new VaultLockedError();
    }
    await sodiumReady();
    const bytes = newRecoveryKeyBytes();
    const pair = boxKeyPairFrom(bytes, RECOVERY_BOX_PURPOSE);
    const text = encodeRecoveryKey(bytes);
    wipe(bytes);
    wipe(pair.privateKey);
    const keyId = crypto.randomUUID();
    const now = nowIso(this.now());
    const row = {
      id: 1,
      keyId,
      publicKey: Buffer.from(pair.publicKey),
      sharedEscrow: entry.key === null ? null : sealTo(pair.publicKey, entry.key),
      createdAt: now,
      createdBy,
    };
    this.options.db
      .insert(vaultRecovery)
      .values(row)
      .onConflictDoUpdate({ target: vaultRecovery.id, set: row })
      .run();
    for (const other of this.entries.values()) {
      if (other.personal !== null) this.ensureEscrow(other.userId, other.personal);
    }
    return text;
  }

  /** Is this the current recovery key? (Nothing is unlocked.) */
  checkRecoveryKey(recoveryKey: string): boolean {
    try {
      const pair = this.recoveryPair(recoveryKey);
      wipe(pair.privateKey);
      return true;
    } catch (error) {
      if (error instanceof InvalidRecoveryKeyError) return false;
      throw error;
    }
  }

  recoveryStatus(): RecoveryKeyStatus {
    const recovery = this.recoveryRow();
    const rows = this.options.db
      .select({ keyId: personalVaults.recoveryKeyId, escrow: personalVaults.recoveryEscrow })
      .from(personalVaults)
      .all();
    return {
      exists: recovery !== undefined,
      createdAt: recovery?.createdAt ?? null,
      createdBy: recovery?.createdBy ?? null,
      personalCovered:
        recovery === undefined
          ? 0
          : rows.filter((row) => row.escrow !== null && row.keyId === recovery.keyId).length,
      personalTotal: rows.length,
      sharedCovered: recovery?.sharedEscrow != null,
    };
  }

  // ───────────── Personal vault encryption ─────────────

  /** Encrypt with this session's personal key (must belong to `userId`). */
  encryptPersonal(sessionId: string, userId: string, value: string, context: string): Buffer {
    const key = this.requirePersonal(sessionId, userId);
    return sealString(key, value, context);
  }

  decryptPersonal(sessionId: string, userId: string, blob: Uint8Array, context: string): string {
    const key = this.requirePersonal(sessionId, userId);
    return openString(key, blob, context);
  }

  /** Lock one session (its key is overwritten with zeros). */
  lockSession(sessionId: string, reason: VaultLockReason = "manual"): boolean {
    const entry = this.entries.get(sessionId);
    if (entry === undefined) return false;
    if (entry.key !== null) wipe(entry.key);
    if (entry.personal !== null) wipe(entry.personal);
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

  private keyInScope(): (Entry & { key: Uint8Array }) | null {
    const scope = currentVaultScope();
    if (scope === undefined) return null;
    if (scope.kind === "session") {
      const entry = this.entry(scope.sessionId);
      return entry?.key == null ? null : (entry as Entry & { key: Uint8Array });
    }
    for (const id of [...this.entries.keys()]) {
      const entry = this.entry(id);
      if (entry?.key != null) return entry as Entry & { key: Uint8Array };
    }
    return null;
  }

  private requireScoped(): Entry & { key: Uint8Array } {
    const entry = this.keyInScope();
    if (entry === null) throw new VaultLockedError();
    return entry;
  }

  private requirePersonal(sessionId: string, userId: string): Uint8Array {
    const entry = this.entry(sessionId);
    if (entry?.personal == null || entry.userId !== userId) throw new VaultLockedError();
    entry.lastActivity = this.now();
    return entry.personal;
  }

  private setEntry(
    sessionId: string,
    userId: string,
    dek: Uint8Array | null,
    personal: Uint8Array | null,
    reason: "unlock" | "setup",
  ): void {
    const previous = this.entries.get(sessionId);
    if (previous?.key != null && previous.key !== dek) wipe(previous.key);
    if (previous?.personal != null && previous.personal !== personal) wipe(previous.personal);
    this.entries.set(sessionId, { key: dek, personal, userId, lastActivity: this.now() });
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

  private personalRow(userId: string): PersonalVaultRow | undefined {
    return this.options.db
      .select()
      .from(personalVaults)
      .where(eq(personalVaults.userId, userId))
      .get();
  }

  private recoveryRow() {
    return this.options.db.select().from(vaultRecovery).where(eq(vaultRecovery.id, 1)).get();
  }

  /** The recovery key pair, after checking it matches the stored public key. */
  private recoveryPair(recoveryKey: string) {
    const recovery = this.recoveryRow();
    if (recovery === undefined) throw new InvalidRecoveryKeyError();
    const bytes = decodeRecoveryKey(recoveryKey);
    const pair = boxKeyPairFrom(bytes, RECOVERY_BOX_PURPOSE);
    wipe(bytes);
    if (!bytesEqual(pair.publicKey, recovery.publicKey)) {
      wipe(pair.privateKey);
      throw new InvalidRecoveryKeyError();
    }
    return pair;
  }

  private openOrNull(pair: { publicKey: Uint8Array; privateKey: Uint8Array }, blob: Uint8Array) {
    try {
      const key = openSealed(pair, blob);
      if (key.length !== KEY_BYTES) {
        wipe(key);
        return null;
      }
      return key;
    } catch (error) {
      if (error instanceof DecryptError) return null;
      throw error;
    }
  }

  private openPending(row: PersonalVaultRow, personal: Uint8Array): Uint8Array | null {
    if (row.pendingSharedKey === null) return null;
    const pair = boxKeyPairFrom(personal, PERSONAL_BOX_PURPOSE);
    try {
      const dek = this.openOrNull(pair, row.pendingSharedKey);
      const meta = this.meta();
      if (dek !== null && (meta === undefined || !this.verifies(dek, meta.verifier))) {
        wipe(dek);
        return null;
      }
      return dek;
    } finally {
      wipe(pair.privateKey);
    }
  }

  /** Seal this personal key to the current recovery key if it is not already. */
  private ensureEscrow(userId: string, personal: Uint8Array): void {
    const recovery = this.recoveryRow();
    if (recovery === undefined) return;
    const row = this.personalRow(userId);
    if (
      row === undefined ||
      (row.recoveryKeyId === recovery.keyId && row.recoveryEscrow !== null)
    ) {
      return;
    }
    this.options.db
      .update(personalVaults)
      .set({ recoveryEscrow: sealTo(recovery.publicKey, personal), recoveryKeyId: recovery.keyId })
      .where(eq(personalVaults.userId, userId))
      .run();
  }

  private async personalRecord(
    userId: string,
    personal: Uint8Array,
    masterPassword: string,
    mustChange: boolean,
  ) {
    const params = this.kdf;
    const salt = newSalt();
    const kek = await deriveKey(masterPassword, salt, params);
    const pair = boxKeyPairFrom(personal, PERSONAL_BOX_PURPOSE);
    wipe(pair.privateKey);
    const now = nowIso(this.now());
    try {
      return {
        userId,
        kdfSalt: salt,
        kdfMemoryKib: params.memoryKib,
        kdfIterations: params.iterations,
        kdfParallelism: params.parallelism,
        wrappedKey: seal(kek, personal, personalKeyContext(userId)),
        publicKey: Buffer.from(pair.publicKey),
        mustChange,
        createdAt: now,
        updatedAt: now,
      };
    } finally {
      wipe(kek);
    }
  }

  /** Create or re-seal a personal vault key (keeps any pending grant; escrow if the key changed). */
  private async storePersonal(
    userId: string,
    personal: Uint8Array,
    masterPassword: string,
    mustChange: boolean,
  ): Promise<void> {
    const record = await this.personalRecord(userId, personal, masterPassword, mustChange);
    const existing = this.personalRow(userId);
    const sameKey = existing !== undefined && bytesEqual(existing.publicKey, record.publicKey);
    const update: Partial<typeof record> = { ...record };
    delete update.createdAt;
    delete update.userId;
    this.options.db
      .insert(personalVaults)
      .values(record)
      .onConflictDoUpdate({
        target: personalVaults.userId,
        set: sameKey
          ? update
          : { ...update, recoveryEscrow: null, recoveryKeyId: null, pendingSharedKey: null },
      })
      .run();
  }

  private async unwrapPersonal(
    row: PersonalVaultRow,
    masterPassword: string,
  ): Promise<Uint8Array | null> {
    await sodiumReady();
    const kek = await deriveKey(masterPassword, row.kdfSalt, {
      memoryKib: row.kdfMemoryKib,
      iterations: row.kdfIterations,
      parallelism: row.kdfParallelism,
    });
    try {
      const key = open(kek, row.wrappedKey, personalKeyContext(row.userId));
      if (key.length !== KEY_BYTES) {
        wipe(key);
        return null;
      }
      return key;
    } catch (error) {
      if (error instanceof DecryptError) return null;
      throw error;
    } finally {
      wipe(kek);
    }
  }

  private meta() {
    return this.options.db.select().from(vaultMeta).where(eq(vaultMeta.id, 1)).get();
  }
}
