import { randomUUID } from "node:crypto";
import type { Credential } from "@pitikaconsole/shared";
import type { EphemeralLookup } from "../inventory/repository.js";
import { KEY_BYTES, openString, randomKey, sealString, wipe } from "../vault/crypto.js";

// Logins that exist only in server memory, never on disk:
//
//  - AD pass-through: the AD/LDAP password someone signed in to PitikaConsole with, kept per
//    browser session so "Sign in with: AD password" connections can use it. Dropped when they sign
//    out, the session ends, or the server restarts (it then asks them to type it again).
//  - Ephemeral credentials: the login resolved for one connection attempt (AD, personal vault or
//    typed in), addressed by a random id the session managers use exactly like a saved
//    credential id. Bound to the browser session that made it and short-lived.
//
// Everything is sealed with a random key that lives only in this process, so a heap snapshot or
// core dump does not show plaintext passwords lying around in long-lived strings. Nothing here is
// ever logged or written to the audit log.

const CONTEXT_PASSTHROUGH = "signin:ad-passthrough";
const CONTEXT_EPHEMERAL = "signin:ephemeral";
export const EPHEMERAL_PREFIX = "eph-";

interface PassthroughEntry {
  username: string;
  sealed: Buffer;
}

export interface EphemeralSecret {
  username: string | null;
  secretType: "password" | "key";
  secret: string;
  passphrase: string | null;
  /** RDP: send this as the domain parameter (AD down-level sign-in). */
  domain?: string | null;
  label: string;
}

interface EphemeralEntry {
  credential: Credential;
  domain: string | null;
  sessionId: string;
  sealedSecret: Buffer;
  sealedPassphrase: Buffer | null;
  expiresAt: number;
}

export interface SignInMemoryOptions {
  /** Is this browser session still signed in? */
  sessionExists: (sessionId: string) => boolean;
  now?: () => number;
  /** How long a resolved login may be used for the connection it was made for. */
  ephemeralTtlMs?: number;
}

export class SignInMemory implements EphemeralLookup {
  private readonly key: Uint8Array;
  private readonly passthrough = new Map<string, PassthroughEntry>();
  private readonly ephemeral = new Map<string, EphemeralEntry>();
  /** Service panels: login given for a connection, per browser session (until sign-out). */
  private readonly panelLogins = new Map<string, string>();
  private readonly now: () => number;
  private readonly ttl: number;

  constructor(private readonly options: SignInMemoryOptions) {
    this.key = randomKey();
    if (this.key.length !== KEY_BYTES) throw new Error("bad key");
    this.now = options.now ?? Date.now;
    this.ttl = options.ephemeralTtlMs ?? 12 * 60 * 60 * 1000;
  }

  // ───────────── AD pass-through ─────────────

  rememberDirectoryPassword(sessionId: string, username: string, password: string): void {
    this.passthrough.set(sessionId, {
      username,
      sealed: sealString(this.key, password, `${CONTEXT_PASSTHROUGH}:${sessionId}`),
    });
  }

  hasDirectoryPassword(sessionId: string): boolean {
    return this.directoryPassword(sessionId) !== null;
  }

  directoryPassword(sessionId: string): { username: string; password: string } | null {
    const entry = this.passthrough.get(sessionId);
    if (entry === undefined) return null;
    if (!this.options.sessionExists(sessionId)) {
      this.forgetSession(sessionId);
      return null;
    }
    return {
      username: entry.username,
      password: openString(this.key, entry.sealed, `${CONTEXT_PASSTHROUGH}:${sessionId}`),
    };
  }

  /** The MFA step replaces the session token: carry the AD password across. */
  renameSession(oldId: string, newId: string): void {
    if (oldId === newId) return;
    const entry = this.passthrough.get(oldId);
    if (entry !== undefined) {
      this.passthrough.delete(oldId);
      const password = openString(this.key, entry.sealed, `${CONTEXT_PASSTHROUGH}:${oldId}`);
      this.rememberDirectoryPassword(newId, entry.username, password);
    }
    for (const value of this.ephemeral.values()) {
      if (value.sessionId === oldId) value.sessionId = newId;
    }
    for (const [key, id] of [...this.panelLogins]) {
      if (key.startsWith(`${oldId}|`)) {
        this.panelLogins.delete(key);
        this.panelLogins.set(`${newId}|${key.slice(oldId.length + 1)}`, id);
      }
    }
  }

  /** Sign-out, session expiry, user deleted or disabled: drop everything for that session. */
  forgetSession(sessionId: string): void {
    this.passthrough.delete(sessionId);
    for (const [id, value] of [...this.ephemeral]) {
      if (value.sessionId === sessionId) this.ephemeral.delete(id);
    }
    for (const key of [...this.panelLogins.keys()]) {
      if (key.startsWith(`${sessionId}|`)) this.panelLogins.delete(key);
    }
  }

  // ───────────── Ephemeral credentials ─────────────

  /** Store a resolved login for this browser session; returns its id. */
  issue(sessionId: string, login: EphemeralSecret): string {
    this.prune();
    const id = `${EPHEMERAL_PREFIX}${randomUUID()}`;
    const now = this.now();
    const createdAt = new Date(now).toISOString();
    this.ephemeral.set(id, {
      credential: {
        id,
        label: login.label,
        username: login.username,
        secretType: login.secretType,
        hasPassphrase: login.passphrase !== null,
        createdAt,
        updatedAt: createdAt,
      },
      domain: login.domain ?? null,
      sessionId,
      sealedSecret: sealString(this.key, login.secret, `${CONTEXT_EPHEMERAL}:${id}:s`),
      sealedPassphrase:
        login.passphrase === null
          ? null
          : sealString(this.key, login.passphrase, `${CONTEXT_EPHEMERAL}:${id}:p`),
      expiresAt: now + this.ttl,
    });
    return id;
  }

  /** EphemeralLookup (inventory): look up an issued login by id. */
  get(
    id: string,
  ):
    | { credential: Credential; reveal(): { secret: string; passphrase: string | null } }
    | undefined {
    if (!id.startsWith(EPHEMERAL_PREFIX)) return undefined;
    const entry = this.liveEntry(id);
    if (entry === null) return undefined;
    return {
      credential: entry.credential,
      reveal: () => ({
        secret: openString(this.key, entry.sealedSecret, `${CONTEXT_EPHEMERAL}:${id}:s`),
        passphrase:
          entry.sealedPassphrase === null
            ? null
            : openString(this.key, entry.sealedPassphrase, `${CONTEXT_EPHEMERAL}:${id}:p`),
      }),
    };
  }

  domainFor(id: string): string | null {
    return this.liveEntry(id)?.domain ?? null;
  }

  release(id: string): void {
    this.ephemeral.delete(id);
  }

  // ───────────── Service panels ─────────────

  setPanelLogin(sessionId: string, connectionId: string, credentialId: string): void {
    const key = `${sessionId}|${connectionId}`;
    const previous = this.panelLogins.get(key);
    if (previous !== undefined && previous !== credentialId) this.ephemeral.delete(previous);
    this.panelLogins.set(key, credentialId);
  }

  panelLogin(sessionId: string, connectionId: string): string | null {
    const key = `${sessionId}|${connectionId}`;
    const id = this.panelLogins.get(key);
    if (id === undefined) return null;
    if (this.liveEntry(id) === null) {
      this.panelLogins.delete(key);
      return null;
    }
    return id;
  }

  clearPanelLogin(sessionId: string, connectionId: string): void {
    const key = `${sessionId}|${connectionId}`;
    const id = this.panelLogins.get(key);
    if (id !== undefined) this.ephemeral.delete(id);
    this.panelLogins.delete(key);
  }

  /** Test hook. */
  sizeForTests(): { passthrough: number; ephemeral: number; panel: number } {
    return {
      passthrough: this.passthrough.size,
      ephemeral: this.ephemeral.size,
      panel: this.panelLogins.size,
    };
  }

  /** Server shutdown: forget everything and wipe the sealing key. */
  stop(): void {
    this.passthrough.clear();
    this.ephemeral.clear();
    this.panelLogins.clear();
    wipe(this.key);
  }

  private liveEntry(id: string): EphemeralEntry | null {
    const entry = this.ephemeral.get(id);
    if (entry === undefined) return null;
    if (entry.expiresAt <= this.now() || !this.options.sessionExists(entry.sessionId)) {
      this.ephemeral.delete(id);
      return null;
    }
    return entry;
  }

  private prune(): void {
    for (const id of [...this.ephemeral.keys()]) this.liveEntry(id);
    for (const sessionId of [...this.passthrough.keys()]) {
      if (!this.options.sessionExists(sessionId)) this.passthrough.delete(sessionId);
    }
  }
}
