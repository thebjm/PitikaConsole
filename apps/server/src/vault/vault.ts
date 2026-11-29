import { eq } from "drizzle-orm";
import type { VaultStatus } from "@pitikaconsole/shared";
import type { Db } from "../db/index.js";
import { vaultMeta } from "../db/schema.js";
import { nowIso } from "../lib/ids.js";
import {
  DEFAULT_KDF_PARAMS,
  DecryptError,
  KDF_ALGORITHM,
  deriveKey,
  newSalt,
  openString,
  sealString,
  sodiumReady,
  wipe,
} from "./crypto.js";
import type { KdfParams } from "./crypto.js";

const VERIFIER_PLAINTEXT = "pitikaconsole-vault-verifier-v1";
const VERIFIER_CONTEXT = "vault:verifier";

export class VaultLockedError extends Error {
  override readonly name = "VaultLockedError";
  constructor() {
    super("Vault is locked");
  }
}

export type VaultLockReason = "manual" | "idle" | "shutdown";

export interface VaultOptions {
  db: Db;
  kdfParams?: KdfParams;
  /** Lock after this long without vault use or authenticated activity. 0 disables auto-lock. */
  idleTimeoutMs: number;
  now?: () => number;
  /** Called whenever the vault locks or unlocks (used for audit entries and WebSocket events). */
  onChange?: (event: { locked: boolean; reason: VaultLockReason | "unlock" | "setup" }) => void;
}

/**
 * The credential vault. The data key is derived from the master password with Argon2id and lives
 * only in this object's memory: it is never written anywhere, it starts locked after every server
 * start, and locking overwrites it with zeros.
 */
export class Vault {
  private key: Uint8Array | null = null;
  private lastActivity = 0;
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

  /**
   * Change the auto-lock timeout at runtime (Settings page). Takes effect at once: the check timer
   * is rebuilt for the new interval, and an unlocked vault that has already been idle longer than
   * the new timeout locks on the next check. 0 turns auto-lock off.
   */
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

  isLocked(): boolean {
    return this.key === null;
  }

  status(): VaultStatus {
    const locked = this.isLocked();
    const timeout = this.idleMs;
    return {
      initialized: this.isInitialized(),
      locked,
      idleTimeoutSeconds: Math.round(timeout / 1000),
      autoLockAt: locked || timeout === 0 ? null : nowIso(this.lastActivity + timeout),
    };
  }

  /** First run only: derive the key, store salt, parameters and verifier. Leaves the vault unlocked. */
  async initialize(masterPassword: string): Promise<void> {
    if (this.isInitialized()) throw new Error("Vault is already initialized");
    await sodiumReady();
    const params = this.options.kdfParams ?? DEFAULT_KDF_PARAMS;
    const salt = newSalt();
    const key = await deriveKey(masterPassword, salt, params);
    const verifier = sealString(key, VERIFIER_PLAINTEXT, VERIFIER_CONTEXT);
    this.options.db
      .insert(vaultMeta)
      .values({
        id: 1,
        kdfAlgorithm: KDF_ALGORITHM,
        kdfSalt: salt,
        kdfMemoryKib: params.memoryKib,
        kdfIterations: params.iterations,
        kdfParallelism: params.parallelism,
        verifier,
        createdAt: nowIso(this.now()),
      })
      .run();
    this.setKey(key);
    this.options.onChange?.({ locked: false, reason: "setup" });
  }

  /** Returns false for a wrong master password. Unlocking an unlocked vault re-checks the password. */
  async unlock(masterPassword: string): Promise<boolean> {
    const meta = this.meta();
    if (meta === undefined) throw new Error("Vault is not initialized");
    await sodiumReady();
    const key = await deriveKey(masterPassword, meta.kdfSalt, {
      memoryKib: meta.kdfMemoryKib,
      iterations: meta.kdfIterations,
      parallelism: meta.kdfParallelism,
    });
    try {
      if (openString(key, meta.verifier, VERIFIER_CONTEXT) !== VERIFIER_PLAINTEXT) {
        wipe(key);
        return false;
      }
    } catch (error) {
      wipe(key);
      if (error instanceof DecryptError) return false;
      throw error;
    }
    const wasLocked = this.isLocked();
    this.setKey(key);
    if (wasLocked) this.options.onChange?.({ locked: false, reason: "unlock" });
    return true;
  }

  lock(reason: VaultLockReason = "manual"): void {
    if (this.key === null) return;
    wipe(this.key);
    this.key = null;
    this.options.onChange?.({ locked: true, reason });
  }

  /** Record activity so the idle timer starts over. No effect while locked. */
  touch(): void {
    if (this.key !== null) this.lastActivity = this.now();
  }

  encrypt(value: string, context: string): Buffer {
    const key = this.requireKey();
    this.touch();
    return sealString(key, value, context);
  }

  decrypt(blob: Uint8Array, context: string): string {
    const key = this.requireKey();
    this.touch();
    return openString(key, blob, context);
  }

  /** Lock when idle for longer than the timeout. Exposed for tests; the timer calls it too. */
  checkIdle(): void {
    const timeout = this.idleMs;
    if (this.key !== null && timeout > 0 && this.now() - this.lastActivity >= timeout) {
      this.lock("idle");
    }
  }

  startAutoLock(): void {
    this.autoLockStarted = true;
    this.scheduleTimer();
  }

  private scheduleTimer(): void {
    if (this.timer !== undefined || this.idleMs === 0) return;
    const interval = Math.max(1000, Math.min(30_000, Math.floor(this.idleMs / 4)));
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

  /** Test hook exposing the live key buffer so tests can prove it is zeroed on lock. */
  keyBufferForTests(): Uint8Array | null {
    return this.key;
  }

  private setKey(key: Uint8Array): void {
    if (this.key !== null && this.key !== key) wipe(this.key);
    this.key = key;
    this.lastActivity = this.now();
  }

  private requireKey(): Uint8Array {
    if (this.key === null) throw new VaultLockedError();
    return this.key;
  }

  private meta() {
    return this.options.db.select().from(vaultMeta).where(eq(vaultMeta.id, 1)).get();
  }
}
