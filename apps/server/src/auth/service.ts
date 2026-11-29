import { and, eq, lt, ne, sql } from "drizzle-orm";
import { checkPasswordStrength } from "@pitikaconsole/shared";
import type { Role, SessionState, User } from "@pitikaconsole/shared";
import type { Db } from "../db/index.js";
import { sessions, users } from "../db/schema.js";
import type { SessionRow, UserRow } from "../db/schema.js";
import { badRequest, conflict, notFound } from "../lib/errors.js";
import { nowIso, randomToken, sha256Hex, uuidv7 } from "../lib/ids.js";
import type { AuthKey } from "./auth-key.js";
import type { PasswordHasher } from "./password.js";
import { generateTotpSecret, otpauthUri, verifyTotp } from "./totp.js";
import type { DirectoryLogin } from "./ldap.js";

export interface AuthPolicy {
  /** Absolute session lifetime. */
  sessionTtlMs: number;
  /** A session unused for this long expires. */
  sessionIdleMs: number;
  /** How long a password-accepted, code-pending login stays valid. */
  mfaPendingTtlMs: number;
  /** Wrong TOTP codes allowed per pending login before it is discarded. */
  maxMfaFailures: number;
  /** Consecutive wrong passwords before the account is temporarily locked. */
  maxLoginFailures: number;
  lockoutMs: number;
  /** Require TOTP for every role, not only admins (forced on when bound beyond loopback). */
  mfaRequiredForAll: boolean;
}

export const DEFAULT_AUTH_POLICY: AuthPolicy = {
  sessionTtlMs: 12 * 60 * 60 * 1000,
  sessionIdleMs: 2 * 60 * 60 * 1000,
  mfaPendingTtlMs: 5 * 60 * 1000,
  maxMfaFailures: 5,
  maxLoginFailures: 5,
  lockoutMs: 15 * 60 * 1000,
  mfaRequiredForAll: false,
};

export interface ClientInfo {
  ip: string | null;
  userAgent: string | null;
}

export interface ResolvedSession {
  session: SessionRow;
  user: UserRow;
}

export type LoginOutcome =
  | { ok: true; token: string; state: SessionState; user: UserRow; via: "local" | "ldap" }
  | {
      ok: false;
      reason: "invalid" | "locked" | "disabled" | "no_role" | "unavailable";
      user: UserRow | undefined;
      /** Directory error text for the audit log (never shown to the person signing in). */
      detail?: string;
    };

/** What the login flow needs from AD / LDAP (see ldap.ts). */
export interface DirectoryAuthenticator {
  enabled(): boolean;
  authenticate(username: string, password: string): Promise<DirectoryLogin>;
}

/** Stored in password_hash for directory users: not a valid Argon2 hash, so never matches. */
export const DIRECTORY_PASSWORD_MARKER = "!directory";

export type CodeOutcome =
  | { ok: true; token: string; state: SessionState }
  | { ok: false; reason: "invalid" | "too_many_attempts" | "no_enrollment" };

/** Only touch last_seen_at once a minute, so every request is not a write. */
const LAST_SEEN_WRITE_INTERVAL_MS = 60_000;

export class AuthService {
  /** AD / LDAP sign-in, when configured. Local accounts never depend on it. */
  directory: DirectoryAuthenticator | null = null;

  constructor(
    private readonly db: Db,
    private readonly hasher: PasswordHasher,
    private readonly authKey: AuthKey,
    readonly policy: AuthPolicy,
    private readonly now: () => number = Date.now,
  ) {}

  // ───────────── Users ─────────────

  hasUsers(): boolean {
    return this.db.select({ id: users.id }).from(users).limit(1).get() !== undefined;
  }

  toUser(row: UserRow): User {
    return {
      id: row.id,
      username: row.username,
      role: row.role,
      mfaEnabled: row.totpSecret !== null,
      disabled: row.disabled,
      source: row.source,
      createdAt: row.createdAt,
      lastLoginAt: row.lastLoginAt,
    };
  }

  mfaRequiredFor(user: Pick<UserRow, "role">): boolean {
    return user.role === "admin" || this.policy.mfaRequiredForAll;
  }

  findUser(id: string): UserRow | undefined {
    return this.db.select().from(users).where(eq(users.id, id)).get();
  }

  findUserByName(username: string): UserRow | undefined {
    return this.db
      .select()
      .from(users)
      .where(sql`${users.username} = ${username} COLLATE NOCASE`)
      .get();
  }

  listUsers(): UserRow[] {
    return this.db.select().from(users).orderBy(users.username).all();
  }

  assertStrongPassword(password: string, username: string, label = "Password"): void {
    const problems = checkPasswordStrength(password, username);
    if (problems.length > 0) {
      throw badRequest(`${label}: ${problems.map((p) => p.message).join("; ")}`, "weak_password");
    }
  }

  async createUser(input: { username: string; password: string; role: Role }): Promise<UserRow> {
    this.assertStrongPassword(input.password, input.username);
    if (this.findUserByName(input.username) !== undefined) {
      throw conflict("That username is taken", "username_taken");
    }
    const now = nowIso(this.now());
    const row: UserRow = {
      id: uuidv7(this.now()),
      username: input.username,
      passwordHash: await this.hasher.hash(input.password),
      role: input.role,
      source: "local",
      externalDn: null,
      totpSecret: null,
      totpPending: null,
      totpLastStep: null,
      disabled: false,
      failedLogins: 0,
      lockedUntil: null,
      lastLoginAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.db.insert(users).values(row).run();
    return row;
  }

  /** Remove a user that was created moments ago (first-run setup rollback only). */
  discardUser(id: string): void {
    this.db.delete(users).where(eq(users.id, id)).run();
  }

  /** Enabled local (non-directory) admins: the break-glass accounts that must never all go. */
  countActiveLocalAdmins(excludingUserId?: string): number {
    const conditions = [
      eq(users.role, "admin"),
      eq(users.disabled, false),
      eq(users.source, "local"),
    ];
    if (excludingUserId !== undefined) conditions.push(ne(users.id, excludingUserId));
    return (
      this.db
        .select({ count: sql<number>`count(*)` })
        .from(users)
        .where(and(...conditions))
        .get()?.count ?? 0
    );
  }

  countActiveAdmins(excludingUserId?: string): number {
    const conditions = [eq(users.role, "admin"), eq(users.disabled, false)];
    if (excludingUserId !== undefined) conditions.push(ne(users.id, excludingUserId));
    return (
      this.db
        .select({ count: sql<number>`count(*)` })
        .from(users)
        .where(and(...conditions))
        .get()?.count ?? 0
    );
  }

  async updateUser(
    id: string,
    changes: {
      role?: Role | undefined;
      disabled?: boolean | undefined;
      password?: string | undefined;
      resetMfa?: true | undefined;
    },
  ): Promise<UserRow> {
    const user = this.findUser(id);
    if (user === undefined) throw notFound("No such user");
    const losesAdmin =
      (changes.role !== undefined && changes.role !== "admin") || changes.disabled === true;
    if (user.role === "admin" && !user.disabled && losesAdmin && this.countActiveAdmins(id) === 0) {
      throw conflict("At least one active admin must remain", "last_admin");
    }
    if (
      user.source === "local" &&
      user.role === "admin" &&
      !user.disabled &&
      losesAdmin &&
      this.countActiveLocalAdmins(id) === 0
    ) {
      throw conflict(
        "At least one active local admin must remain, so you can still sign in if AD/LDAP is down",
        "last_local_admin",
      );
    }
    if (user.source === "ldap" && changes.password !== undefined) {
      throw badRequest(
        "This user signs in with their AD/LDAP password; change it in the directory",
        "directory_user",
      );
    }
    const patch: Partial<UserRow> = { updatedAt: nowIso(this.now()) };
    if (changes.role !== undefined) patch.role = changes.role;
    if (changes.disabled !== undefined) patch.disabled = changes.disabled;
    if (changes.password !== undefined) {
      this.assertStrongPassword(changes.password, user.username);
      patch.passwordHash = await this.hasher.hash(changes.password);
      patch.failedLogins = 0;
      patch.lockedUntil = null;
    }
    if (changes.resetMfa === true) {
      patch.totpSecret = null;
      patch.totpPending = null;
      patch.totpLastStep = null;
    }
    this.db.update(users).set(patch).where(eq(users.id, id)).run();
    // Any change to role, status, password or MFA ends the user's existing sessions.
    this.revokeUserSessions(id);
    const updated = this.findUser(id);
    if (updated === undefined) throw new Error("user vanished during update");
    return updated;
  }

  // ───────────── Login ─────────────

  async login(username: string, password: string, client: ClientInfo): Promise<LoginOutcome> {
    const user = this.findUserByName(username);
    // Local accounts always sign in locally, whatever the directory says (break-glass).
    if (user === undefined || user.source === "ldap") {
      if (this.directory?.enabled() === true) {
        return this.directoryLogin(username, password, client, user);
      }
      await this.hasher.verifyDummy(password);
      return { ok: false, reason: "invalid", user };
    }
    const now = this.now();
    if (user.lockedUntil !== null && Date.parse(user.lockedUntil) > now) {
      return { ok: false, reason: "locked", user };
    }
    const valid = await this.hasher.verify(user.passwordHash, password);
    if (!valid) {
      const lock = this.recordFailure(user);
      return { ok: false, reason: lock ? "locked" : "invalid", user };
    }
    if (user.disabled) return { ok: false, reason: "disabled", user };

    this.db
      .update(users)
      .set({ failedLogins: 0, lockedUntil: null })
      .where(eq(users.id, user.id))
      .run();
    return this.startSession(user, client, "local");
  }

  private startSession(user: UserRow, client: ClientInfo, via: "local" | "ldap"): LoginOutcome {
    const state: SessionState =
      user.totpSecret !== null
        ? "mfa_pending"
        : this.mfaRequiredFor(user)
          ? "mfa_enrollment_required"
          : "authenticated";
    if (state !== "mfa_pending") this.markLoggedIn(user.id);
    const token = this.createSession(user.id, state, client);
    return { ok: true, token, state, user, via };
  }

  private recordFailure(user: UserRow): boolean {
    const failures = user.failedLogins + 1;
    const lock = failures >= this.policy.maxLoginFailures;
    this.db
      .update(users)
      .set({
        failedLogins: lock ? 0 : failures,
        lockedUntil: lock ? nowIso(this.now() + this.policy.lockoutMs) : user.lockedUntil,
      })
      .where(eq(users.id, user.id))
      .run();
    return lock;
  }

  /**
   * AD / LDAP sign-in. The directory checks the password; the user row is created on the first
   * sign-in (source "ldap", no usable local password) and its role is re-synced every time.
   * Same lockout, MFA and session rules as local accounts.
   */
  private async directoryLogin(
    typed: string,
    password: string,
    client: ClientInfo,
    existing: UserRow | undefined,
  ): Promise<LoginOutcome> {
    const directory = this.directory;
    if (directory === null) return { ok: false, reason: "invalid", user: existing };
    if (existing?.lockedUntil != null && Date.parse(existing.lockedUntil) > this.now()) {
      return { ok: false, reason: "locked", user: existing };
    }
    const result = await directory.authenticate(typed, password);
    if (!result.ok) {
      if (result.reason === "invalid" && existing !== undefined) {
        const locked = this.recordFailure(existing);
        return {
          ok: false,
          reason: locked ? "locked" : "invalid",
          user: existing,
          detail: result.message,
        };
      }
      return { ok: false, reason: result.reason, user: existing, detail: result.message };
    }
    let user = existing ?? this.findUserByName(result.username);
    if (user !== undefined && user.source === "local") {
      // A local account already has the directory name: never let the directory take it over.
      return {
        ok: false,
        reason: "invalid",
        user,
        detail: "A local account with this username exists",
      };
    }
    const now = nowIso(this.now());
    if (user === undefined) {
      const row: UserRow = {
        id: uuidv7(this.now()),
        username: result.username,
        passwordHash: DIRECTORY_PASSWORD_MARKER,
        role: result.role,
        source: "ldap",
        externalDn: result.dn,
        totpSecret: null,
        totpPending: null,
        totpLastStep: null,
        disabled: false,
        failedLogins: 0,
        lockedUntil: null,
        lastLoginAt: null,
        createdAt: now,
        updatedAt: now,
      };
      this.db.insert(users).values(row).run();
      user = row;
    } else {
      if (user.disabled) return { ok: false, reason: "disabled", user };
      if (user.role !== result.role || user.externalDn !== result.dn) {
        this.db
          .update(users)
          .set({ role: result.role, externalDn: result.dn, updatedAt: now })
          .where(eq(users.id, user.id))
          .run();
        if (user.role !== result.role) this.revokeUserSessions(user.id);
      }
      this.db
        .update(users)
        .set({ failedLogins: 0, lockedUntil: null })
        .where(eq(users.id, user.id))
        .run();
      const refreshed = this.findUser(user.id);
      if (refreshed === undefined) throw new Error("user vanished during sign-in");
      user = refreshed;
    }
    return this.startSession(user, client, "ldap");
  }

  /** Second login step: TOTP code for a `mfa_pending` session. Rotates the session token. */
  completeMfa(resolved: ResolvedSession, code: string, client: ClientInfo): CodeOutcome {
    const { session, user } = resolved;
    if (user.totpSecret === null) return { ok: false, reason: "no_enrollment" };
    const secret = this.authKey.openTotp(user.id, user.totpSecret, "active");
    const step = verifyTotp(secret, code, this.now(), user.totpLastStep);
    if (step === null) return this.recordCodeFailure(session);
    this.db.update(users).set({ totpLastStep: step }).where(eq(users.id, user.id)).run();
    this.markLoggedIn(user.id);
    const token = this.rotateSession(session, "authenticated", client);
    return { ok: true, token, state: "authenticated" };
  }

  // ───────────── MFA enrolment ─────────────

  /** Start (or restart) enrolment: a fresh secret is stored as pending until a code confirms it. */
  beginEnrollment(user: UserRow): { secret: string; uri: string } {
    if (user.totpSecret !== null) {
      throw conflict("MFA is already enrolled. An admin can reset it.", "mfa_already_enrolled");
    }
    const secret = generateTotpSecret();
    this.db
      .update(users)
      .set({
        totpPending: this.authKey.sealTotp(user.id, secret, "pending"),
        updatedAt: nowIso(this.now()),
      })
      .where(eq(users.id, user.id))
      .run();
    return { secret, uri: otpauthUri(secret, user.username) };
  }

  confirmEnrollment(resolved: ResolvedSession, code: string, client: ClientInfo): CodeOutcome {
    const { session, user } = resolved;
    if (user.totpPending === null) return { ok: false, reason: "no_enrollment" };
    const secret = this.authKey.openTotp(user.id, user.totpPending, "pending");
    const step = verifyTotp(secret, code, this.now(), null);
    if (step === null) return this.recordCodeFailure(session);
    this.db
      .update(users)
      .set({
        totpSecret: this.authKey.sealTotp(user.id, secret, "active"),
        totpPending: null,
        totpLastStep: step,
        updatedAt: nowIso(this.now()),
      })
      .where(eq(users.id, user.id))
      .run();
    if (session.state === "mfa_enrollment_required") this.markLoggedIn(user.id);
    // Other sessions of this user predate MFA; end them. This one is rotated.
    this.db
      .delete(sessions)
      .where(and(eq(sessions.userId, user.id), ne(sessions.id, session.id)))
      .run();
    const token = this.rotateSession(session, "authenticated", client);
    return { ok: true, token, state: "authenticated" };
  }

  // ───────────── Sessions ─────────────

  createSession(userId: string, state: SessionState, client: ClientInfo): string {
    const token = randomToken(32);
    const now = this.now();
    const ttl = state === "mfa_pending" ? this.policy.mfaPendingTtlMs : this.policy.sessionTtlMs;
    this.db
      .insert(sessions)
      .values({
        id: sha256Hex(token),
        userId,
        state,
        csrfToken: randomToken(32),
        mfaFailures: 0,
        createdAt: nowIso(now),
        lastSeenAt: nowIso(now),
        expiresAt: nowIso(now + ttl),
        clientIp: client.ip,
        userAgent: client.userAgent?.slice(0, 256) ?? null,
      })
      .run();
    return token;
  }

  /** Look up a cookie token. Expired, idle or disabled-user sessions are deleted and return null. */
  resolveSession(token: string): ResolvedSession | null {
    if (token.length < 20 || token.length > 100) return null;
    const id = sha256Hex(token);
    const row = this.db
      .select({ session: sessions, user: users })
      .from(sessions)
      .innerJoin(users, eq(sessions.userId, users.id))
      .where(eq(sessions.id, id))
      .get();
    if (row === undefined) return null;
    const now = this.now();
    const expired = Date.parse(row.session.expiresAt) <= now;
    const idle = now - Date.parse(row.session.lastSeenAt) >= this.policy.sessionIdleMs;
    if (expired || idle || row.user.disabled) {
      this.db.delete(sessions).where(eq(sessions.id, id)).run();
      return null;
    }
    if (now - Date.parse(row.session.lastSeenAt) >= LAST_SEEN_WRITE_INTERVAL_MS) {
      const lastSeenAt = nowIso(now);
      this.db.update(sessions).set({ lastSeenAt }).where(eq(sessions.id, id)).run();
      row.session.lastSeenAt = lastSeenAt;
    }
    return row;
  }

  /** True for an unexpired, fully authenticated session of an enabled user (WebSocket check). */
  isSessionActive(sessionId: string): boolean {
    const row = this.db
      .select({ state: sessions.state, expiresAt: sessions.expiresAt, disabled: users.disabled })
      .from(sessions)
      .innerJoin(users, eq(sessions.userId, users.id))
      .where(eq(sessions.id, sessionId))
      .get();
    return (
      row !== undefined &&
      row.state === "authenticated" &&
      !row.disabled &&
      Date.parse(row.expiresAt) > this.now()
    );
  }

  /**
   * Activity on a long-lived tunnel (typing in a terminal) counts as use of the browser session,
   * so a user working only in SSH is not signed out by the idle timeout. The absolute lifetime
   * still applies. Written at most once a minute.
   */
  touchSession(sessionId: string): void {
    const row = this.db
      .select({ lastSeenAt: sessions.lastSeenAt })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .get();
    if (row === undefined) return;
    const now = this.now();
    if (now - Date.parse(row.lastSeenAt) < LAST_SEEN_WRITE_INTERVAL_MS) return;
    if (now - Date.parse(row.lastSeenAt) >= this.policy.sessionIdleMs) return;
    this.db
      .update(sessions)
      .set({ lastSeenAt: nowIso(now) })
      .where(eq(sessions.id, sessionId))
      .run();
  }

  deleteSession(sessionId: string): void {
    this.db.delete(sessions).where(eq(sessions.id, sessionId)).run();
  }

  revokeUserSessions(userId: string): void {
    this.db.delete(sessions).where(eq(sessions.userId, userId)).run();
  }

  /** Remove expired rows; called periodically. */
  purgeExpiredSessions(): number {
    return this.db
      .delete(sessions)
      .where(lt(sessions.expiresAt, nowIso(this.now())))
      .run().changes;
  }

  private rotateSession(session: SessionRow, state: SessionState, client: ClientInfo): string {
    this.deleteSession(session.id);
    return this.createSession(session.userId, state, client);
  }

  private recordCodeFailure(session: SessionRow): CodeOutcome {
    const failures = session.mfaFailures + 1;
    if (session.state === "mfa_pending" && failures >= this.policy.maxMfaFailures) {
      this.deleteSession(session.id);
      return { ok: false, reason: "too_many_attempts" };
    }
    this.db
      .update(sessions)
      .set({ mfaFailures: failures })
      .where(eq(sessions.id, session.id))
      .run();
    return { ok: false, reason: "invalid" };
  }

  private markLoggedIn(userId: string): void {
    this.db
      .update(users)
      .set({ lastLoginAt: nowIso(this.now()) })
      .where(eq(users.id, userId))
      .run();
  }
}
