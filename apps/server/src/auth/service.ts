import { and, eq, lt, ne, sql } from "drizzle-orm";
import { checkPasswordPolicy, sharedAccessOf } from "@pitikaconsole/shared";
import type {
  MfaRequirement,
  PasswordPolicies,
  Role,
  SessionState,
  User,
  VaultAccessState,
} from "@pitikaconsole/shared";
import type { Db } from "../db/index.js";
import { accessGrants, sessions, users } from "../db/schema.js";
import type { SessionRow, UserRow } from "../db/schema.js";
import { badRequest, conflict, forbidden, notFound } from "../lib/errors.js";
import { nowIso, randomToken, sha256Hex, uuidv7 } from "../lib/ids.js";
import type { AuthKey } from "./auth-key.js";
import type { PasswordHasher } from "./password.js";
import { generateTotpSecret, otpauthUri, verifyTotp } from "./totp.js";
import type { DirectoryLogin } from "./ldap.js";
import { RecoveryStore } from "./recovery.js";
import type { MfaPolicyStore } from "./mfa-policy.js";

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
  /**
   * Without a 2FA policy store (unit tests): require TOTP for every role, not only admins.
   * The app wires MfaPolicyStore, which decides instead (Settings → Two-factor authentication).
   */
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
  | {
      ok: true;
      token: string;
      state: SessionState;
      user: UserRow;
      via: "local" | "ldap";
      /** The 2FA policy is "off" for this user. */
      mfaOff: boolean;
      /** They have an authenticator but were not asked for a code because 2FA is off. */
      mfaSkippedByPolicy: boolean;
    }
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
  | { ok: true; token: string; state: SessionState; recoveryCodes?: string[] }
  | { ok: false; reason: "invalid" | "too_many_attempts" | "no_enrollment" };

/** Only touch last_seen_at once a minute, so every request is not a write. */
const LAST_SEEN_WRITE_INTERVAL_MS = 60_000;

/** Who is asking for a change to another account (superuser / admin rules). */
export type Actor = Pick<UserRow, "id" | "role" | "isSuperuser">;

export class AuthService {
  /** AD / LDAP sign-in, when configured. Local accounts never depend on it. */
  directory: DirectoryAuthenticator | null = null;
  /** Password rules in force (Settings); defaults until app.ts wires the settings store. */
  passwordPolicies: () => PasswordPolicies = () => ({ login: "moderate", master: "moderate" });
  /** For the user list: whether each user has their own vault master password. */
  vaultAccessOf: ((userId: string) => VaultAccessState) | null = null;
  personalVaultOf: ((userId: string) => "none" | "active" | "must_change") | null = null;
  /** The setup / MFA steps replace the session token; the vault carries its key across. */
  onSessionRotated: ((oldId: string, newId: string) => void) | null = null;
  /** After an AD/LDAP sign-in: sync user-group membership from the directory groups. */
  onDirectoryLogin: ((user: UserRow, groups: string[]) => void) | null = null;
  /** The superuser's 2FA policy; app.ts wires it. Null = the legacy rule in `policy`. */
  mfaPolicy: MfaPolicyStore | null = null;
  readonly recovery: RecoveryStore;

  constructor(
    private readonly db: Db,
    private readonly hasher: PasswordHasher,
    private readonly authKey: AuthKey,
    readonly policy: AuthPolicy,
    private readonly now: () => number = Date.now,
  ) {
    this.recovery = new RecoveryStore(db, authKey, now);
  }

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
      email: row.email,
      isSuperuser: row.isSuperuser,
      passwordChangeRequired: row.passwordChangeRequired,
      vaultAccess: this.vaultAccessOf?.(row.id) ?? "none",
      sharedVaultAccess: sharedAccessOf(this.vaultAccessOf?.(row.id) ?? "none"),
      personalVault: this.personalVaultOf?.(row.id) ?? "none",
      locked: row.lockedUntil !== null && Date.parse(row.lockedUntil) > this.now(),
      recoveryCodesRemaining: this.recovery.remaining(row.id),
      mfaRequired: this.mfaRequiredFor(row),
      mfaRequirement: this.mfaRequirementFor(row),
    };
  }

  /** This user's 2FA rule (the 2FA policy): required, optional or off. */
  mfaRequirementFor(user: Pick<UserRow, "id" | "role">): MfaRequirement {
    if (this.mfaPolicy !== null) return this.mfaPolicy.requirement(user);
    return user.role === "admin" || this.policy.mfaRequiredForAll ? "required" : "optional";
  }

  /** Must this user use an authenticator (the 2FA policy)? */
  mfaRequiredFor(user: Pick<UserRow, "id" | "role">): boolean {
    return this.mfaRequirementFor(user) === "required";
  }

  /** Is 2FA off for this user: never asked for a code, even with an authenticator set up? */
  mfaOffFor(user: Pick<UserRow, "id" | "role">): boolean {
    return this.mfaRequirementFor(user) === "off";
  }

  /** True when the 2FA policy is "required for everyone" (for /auth/me). */
  mfaRequiredForEveryone(): boolean {
    if (this.mfaPolicy !== null) return this.mfaPolicy.get().policy.mode === "required";
    return this.policy.mfaRequiredForAll;
  }

  /**
   * After the 2FA policy changed: sessions waiting at "set up 2FA" whose user no longer has to
   * (and has no authenticator) may carry on. Returns how many were released.
   */
  releaseEnrollmentSessions(): number {
    const waiting = this.db
      .select({ id: sessions.id, userId: sessions.userId })
      .from(sessions)
      .where(eq(sessions.state, "mfa_enrollment_required"))
      .all();
    let released = 0;
    for (const session of waiting) {
      const user = this.findUser(session.userId);
      if (user === undefined || user.totpSecret !== null || this.mfaRequiredFor(user)) continue;
      this.db
        .update(sessions)
        .set({ state: "authenticated" })
        .where(eq(sessions.id, session.id))
        .run();
      this.markLoggedIn(user.id);
      released += 1;
    }
    return released;
  }

  /**
   * After the 2FA policy changed: sessions still waiting for a 2FA code whose user now has 2FA
   * off are ended (they never got past the code prompt); that person simply signs in again and
   * goes straight in. Returns how many were ended.
   */
  endPendingSessionsWhereMfaOff(): number {
    const waiting = this.db
      .select({ id: sessions.id, userId: sessions.userId })
      .from(sessions)
      .where(eq(sessions.state, "mfa_pending"))
      .all();
    let ended = 0;
    for (const session of waiting) {
      const user = this.findUser(session.userId);
      if (user === undefined || !this.mfaOffFor(user)) continue;
      this.deleteSession(session.id);
      ended += 1;
    }
    return ended;
  }

  /**
   * Turn your own 2FA off. Only when the policy does not require it for you; the caller has
   * checked your password and a current code. The authenticator and recovery codes go.
   */
  disableOwnMfa(user: UserRow): UserRow {
    if (user.totpSecret === null) {
      throw conflict("Two-factor authentication is not turned on", "mfa_not_enrolled");
    }
    if (this.mfaRequiredFor(user)) {
      throw forbidden(
        "Two-factor authentication is required for your account by the organisation policy",
        "mfa_required_by_policy",
      );
    }
    this.clearAuthenticator(user.id);
    const updated = this.findUser(user.id);
    if (updated === undefined) throw new Error("user vanished");
    return updated;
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

  findUserByEmail(email: string): UserRow | undefined {
    return this.db
      .select()
      .from(users)
      .where(sql`${users.email} = ${email} COLLATE NOCASE`)
      .get();
  }

  /** Sign-in name: a username, or the e-mail address of an account that has one. */
  findUserByLogin(login: string): UserRow | undefined {
    return (
      this.findUserByName(login) ?? (login.includes("@") ? this.findUserByEmail(login) : undefined)
    );
  }

  findSuperuser(): UserRow | undefined {
    return this.db.select().from(users).where(eq(users.isSuperuser, true)).get();
  }

  listUsers(): UserRow[] {
    return this.db.select().from(users).orderBy(users.username).all();
  }

  /** Enforce the sign-in password policy (local accounts). */
  assertStrongPassword(password: string, username: string, label = "Password"): void {
    this.assertPolicy("login", password, username, label);
  }

  assertPolicy(
    kind: "login" | "master",
    password: string,
    username: string,
    label = kind === "login" ? "Password" : "Master password",
  ): void {
    const problems = checkPasswordPolicy(password, this.passwordPolicies()[kind], username);
    if (problems.length > 0) {
      throw badRequest(`${label}: ${problems.map((p) => p.message).join("; ")}`, "weak_password");
    }
  }

  meetsPolicy(kind: "login" | "master", password: string, username: string): boolean {
    return checkPasswordPolicy(password, this.passwordPolicies()[kind], username).length === 0;
  }

  private assertEmailFree(email: string, exceptUserId?: string): void {
    const holder = this.findUserByEmail(email);
    if (holder !== undefined && holder.id !== exceptUserId) {
      throw conflict("Another account already uses that e-mail address", "email_taken");
    }
    const nameHolder = this.findUserByName(email);
    if (nameHolder !== undefined && nameHolder.id !== exceptUserId) {
      throw conflict("That e-mail address is another account's username", "email_taken");
    }
  }

  async createUser(input: {
    username: string;
    password: string;
    role: Role;
    email?: string | null | undefined;
    mustChangePassword?: boolean | undefined;
    isSuperuser?: boolean | undefined;
  }): Promise<UserRow> {
    this.assertStrongPassword(input.password, input.username);
    if (this.findUserByName(input.username) !== undefined) {
      throw conflict("That username is taken", "username_taken");
    }
    if (input.username.includes("@") && this.findUserByEmail(input.username) !== undefined) {
      throw conflict("That username is another account's e-mail address", "username_taken");
    }
    const email = input.email ?? null;
    if (email !== null) this.assertEmailFree(email);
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
      email,
      isSuperuser: input.isSuperuser === true,
      passwordChangeRequired: input.mustChangePassword === true,
    };
    this.db.insert(users).values(row).run();
    return row;
  }

  /**
   * Delete a user for good. Disable is the reversible option. Same rules as disabling them:
   * never yourself, never the superuser, never the last active (local) admin, and with a
   * superuser only they may delete another admin. Their sessions, vault key copy, recovery codes,
   * reset links, preferences, group memberships and 2FA rules go with the row (ON DELETE CASCADE);
   * device-access grants are removed here (they are not foreign keys). Audit entries, recordings
   * and scan reports keep the username they were written with, so the history stays readable.
   * The vault check (never delete the only copy of the vault key) is the caller's job.
   */
  deleteUser(id: string, actor: Actor): UserRow {
    const user = this.assertCanDelete(id, actor);
    this.db.transaction((tx) => {
      tx.delete(accessGrants)
        .where(and(eq(accessGrants.principalType, "user"), eq(accessGrants.principalId, id)))
        .run();
      tx.delete(users).where(eq(users.id, id)).run();
    });
    return user;
  }

  /** The account rules for deleteUser, without deleting (the route checks the vault next). */
  assertCanDelete(id: string, actor: Actor): UserRow {
    const user = this.findUser(id);
    if (user === undefined) throw notFound("No such user");
    if (user.id === actor.id) {
      throw conflict("You cannot delete your own account", "cannot_modify_self");
    }
    if (user.isSuperuser) {
      throw forbidden(
        "The organisation head (superuser) cannot be deleted. Transfer the superuser role first.",
        "superuser_protected",
      );
    }
    this.assertCanManage(actor, user, { demoteOrDisable: true, sensitive: true });
    if (user.role === "admin" && !user.disabled && this.countActiveAdmins(id) === 0) {
      throw conflict("At least one active admin must remain", "last_admin");
    }
    if (
      user.source === "local" &&
      user.role === "admin" &&
      !user.disabled &&
      this.countActiveLocalAdmins(id) === 0
    ) {
      throw conflict(
        "At least one active local admin must remain, so you can still sign in if AD/LDAP is down",
        "last_local_admin",
      );
    }
    return user;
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

  /**
   * Superuser rules for changing someone else's account. The superuser (organisation head) can
   * only be changed by themselves (or transferred); once a superuser exists, only they may manage
   * other admins (role, status, password, MFA) and promote anyone to admin.
   */
  assertCanManage(
    actor: Actor,
    target: UserRow,
    changes: { role?: Role | undefined; demoteOrDisable?: boolean; sensitive: boolean },
  ): void {
    if (target.isSuperuser) {
      if (actor.id !== target.id) {
        throw forbidden(
          "Only the organisation head (superuser) can change their own account",
          "superuser_protected",
        );
      }
      if (changes.demoteOrDisable === true) {
        throw conflict(
          "Transfer the superuser role to another admin first",
          "superuser_transfer_required",
        );
      }
      return;
    }
    if (actor.isSuperuser || this.findSuperuser() === undefined) return;
    if (target.role === "admin" && actor.id !== target.id && changes.sensitive) {
      throw forbidden(
        "Only the organisation head (superuser) can change another admin's account",
        "superuser_required",
      );
    }
    if (changes.role === "admin" && target.role !== "admin") {
      throw forbidden(
        "Only the organisation head (superuser) can make someone an admin",
        "superuser_required",
      );
    }
  }

  async updateUser(
    id: string,
    changes: {
      role?: Role | undefined;
      disabled?: boolean | undefined;
      password?: string | undefined;
      resetMfa?: true | undefined;
      email?: string | null | undefined;
      unlock?: true | undefined;
      mustChangePassword?: boolean | undefined;
    },
    actor?: Actor,
  ): Promise<UserRow> {
    const user = this.findUser(id);
    if (user === undefined) throw notFound("No such user");
    if (actor !== undefined) {
      this.assertCanManage(actor, user, {
        role: changes.role,
        demoteOrDisable:
          (changes.role !== undefined && changes.role !== "admin") || changes.disabled === true,
        sensitive:
          changes.role !== undefined ||
          changes.disabled !== undefined ||
          changes.password !== undefined ||
          changes.resetMfa !== undefined ||
          changes.email !== undefined ||
          changes.mustChangePassword !== undefined,
      });
    }
    if (user.isSuperuser && changes.email === null) {
      throw badRequest("The superuser signs in with an e-mail address; it cannot be removed");
    }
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
    if (user.source === "ldap" && changes.mustChangePassword === true) {
      throw badRequest("AD/LDAP users change their password in the directory", "directory_user");
    }
    if (typeof changes.email === "string") this.assertEmailFree(changes.email, id);
    const patch: Partial<UserRow> = { updatedAt: nowIso(this.now()) };
    if (changes.role !== undefined) patch.role = changes.role;
    if (changes.disabled !== undefined) patch.disabled = changes.disabled;
    if (changes.email !== undefined) patch.email = changes.email;
    if (changes.password !== undefined) {
      this.assertStrongPassword(changes.password, user.username);
      patch.passwordHash = await this.hasher.hash(changes.password);
      patch.failedLogins = 0;
      patch.lockedUntil = null;
    }
    if (changes.mustChangePassword !== undefined) {
      patch.passwordChangeRequired = changes.mustChangePassword;
    } else if (changes.password !== undefined && actor !== undefined && actor.id !== id) {
      // A password set by an admin is known to them: the user picks their own at next sign-in.
      patch.passwordChangeRequired = true;
    }
    if (changes.unlock === true) {
      patch.failedLogins = 0;
      patch.lockedUntil = null;
    }
    if (changes.resetMfa === true) {
      patch.totpSecret = null;
      patch.totpPending = null;
      patch.totpLastStep = null;
    }
    this.db.update(users).set(patch).where(eq(users.id, id)).run();
    if (changes.resetMfa === true) this.recovery.clear(id);
    // Any change to role, status, password or MFA ends the user's existing sessions.
    if (
      changes.role !== undefined ||
      changes.disabled !== undefined ||
      changes.password !== undefined ||
      changes.resetMfa !== undefined
    ) {
      this.revokeUserSessions(id);
    }
    const updated = this.findUser(id);
    if (updated === undefined) throw new Error("user vanished during update");
    return updated;
  }

  // ───────────── Login ─────────────

  async login(username: string, password: string, client: ClientInfo): Promise<LoginOutcome> {
    const user = this.findUserByLogin(username);
    // Local accounts always sign in locally, whatever the directory says (break-glass).
    if (user === undefined || user.source === "ldap") {
      if (this.directory?.enabled() === true) {
        return this.directoryLogin(user?.username ?? username, password, client, user);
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

    // A password that no longer meets the rules (they were tightened) must be changed first.
    const compliant = this.meetsPolicy("login", password, user.username);
    this.db
      .update(users)
      .set({
        failedLogins: 0,
        lockedUntil: null,
        ...(compliant ? {} : { passwordChangeRequired: true }),
      })
      .where(eq(users.id, user.id))
      .run();
    return this.startSession(
      compliant ? user : { ...user, passwordChangeRequired: true },
      client,
      "local",
    );
  }

  private startSession(user: UserRow, client: ClientInfo, via: "local" | "ldap"): LoginOutcome {
    const requirement = this.mfaRequirementFor(user);
    // "off": never asked for a code; a saved authenticator is kept for when 2FA is back on.
    const state: SessionState =
      requirement === "off"
        ? "authenticated"
        : user.totpSecret !== null
          ? "mfa_pending"
          : requirement === "required"
            ? "mfa_enrollment_required"
            : "authenticated";
    if (state !== "mfa_pending") this.markLoggedIn(user.id);
    const token = this.createSession(user.id, state, client);
    const mfaSkippedByPolicy = requirement === "off" && user.totpSecret !== null;
    return { ok: true, token, state, user, via, mfaOff: requirement === "off", mfaSkippedByPolicy };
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
        email: null,
        isSuperuser: false,
        passwordChangeRequired: false,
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
    this.onDirectoryLogin?.(user, result.groups);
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

  /**
   * Second login step with a recovery code instead of the authenticator. With
   * `resetAuthenticator` (lost phone) the old authenticator is removed and the session must
   * enrol a new one before anything else.
   */
  completeMfaWithRecoveryCode(
    resolved: ResolvedSession,
    code: string,
    resetAuthenticator: boolean,
    client: ClientInfo,
  ): CodeOutcome {
    const { session, user } = resolved;
    if (user.totpSecret === null) return { ok: false, reason: "no_enrollment" };
    if (!this.recovery.consume(user.id, code)) return this.recordCodeFailure(session);
    this.markLoggedIn(user.id);
    if (resetAuthenticator) {
      this.clearAuthenticator(user.id);
      const token = this.rotateSession(session, "mfa_enrollment_required", client);
      return { ok: true, token, state: "mfa_enrollment_required" };
    }
    const token = this.rotateSession(session, "authenticated", client);
    return { ok: true, token, state: "authenticated" };
  }

  /** Check a second factor (current TOTP or one recovery code) without changing the session. */
  verifySecondFactor(user: UserRow, proof: { code: string } | { recoveryCode: string }): boolean {
    if ("recoveryCode" in proof) return this.recovery.consume(user.id, proof.recoveryCode);
    if (user.totpSecret === null) return false;
    const secret = this.authKey.openTotp(user.id, user.totpSecret, "active");
    const step = verifyTotp(secret, proof.code, this.now(), user.totpLastStep);
    if (step === null) return false;
    this.db.update(users).set({ totpLastStep: step }).where(eq(users.id, user.id)).run();
    return true;
  }

  async verifyPassword(user: UserRow, password: string): Promise<boolean> {
    if (user.source !== "local") return false;
    return this.hasher.verify(user.passwordHash, password);
  }

  /** Local password, or for AD/LDAP users their directory password (asks the directory). */
  async verifyAnyPassword(user: UserRow, password: string): Promise<boolean> {
    if (user.source === "local") return this.hasher.verify(user.passwordHash, password);
    if (this.directory?.enabled() !== true) return false;
    const result = await this.directory.authenticate(user.username, password);
    return result.ok && result.username.toLowerCase() === user.username.toLowerCase();
  }

  /** Remove the authenticator and its recovery codes (the user enrols again at next sign-in). */
  clearAuthenticator(userId: string): void {
    this.db
      .update(users)
      .set({
        totpSecret: null,
        totpPending: null,
        totpLastStep: null,
        updatedAt: nowIso(this.now()),
      })
      .where(eq(users.id, userId))
      .run();
    this.recovery.clear(userId);
  }

  /** Profile: replace the authenticator (new phone). This session must enrol again right away. */
  replaceAuthenticator(resolved: ResolvedSession, client: ClientInfo): string {
    this.clearAuthenticator(resolved.user.id);
    this.db
      .delete(sessions)
      .where(and(eq(sessions.userId, resolved.user.id), ne(sessions.id, resolved.session.id)))
      .run();
    return this.rotateSession(resolved.session, "mfa_enrollment_required", client);
  }

  /** Change your own sign-in password (local accounts). Other sessions of yours end. */
  async changeOwnPassword(
    resolved: ResolvedSession,
    current: string,
    next: string,
  ): Promise<"ok" | "invalid"> {
    const { user, session } = resolved;
    if (user.source !== "local") {
      throw badRequest(
        "You sign in with your AD/LDAP password; change it in the directory",
        "directory_user",
      );
    }
    if (!(await this.hasher.verify(user.passwordHash, current))) return "invalid";
    if (current === next) {
      throw badRequest("Choose a password you have not been using", "password_reused");
    }
    this.assertStrongPassword(next, user.username, "New password");
    this.db
      .update(users)
      .set({
        passwordHash: await this.hasher.hash(next),
        passwordChangeRequired: false,
        updatedAt: nowIso(this.now()),
      })
      .where(eq(users.id, user.id))
      .run();
    this.db
      .delete(sessions)
      .where(and(eq(sessions.userId, user.id), ne(sessions.id, session.id)))
      .run();
    return "ok";
  }

  /**
   * Forgotten password, after the e-mailed link was checked: set a new sign-in password for a
   * local, enabled account, clear a sign-in lockout and end every session of that user. Returns
   * the ended session ids (so in-memory sign-in data for them can be dropped too).
   */
  async resetForgottenPassword(userId: string, next: string): Promise<string[]> {
    const user = this.findUser(userId);
    if (user === undefined || user.disabled || user.source !== "local") {
      throw badRequest("This reset link is invalid, used or expired", "invalid_token");
    }
    this.assertStrongPassword(next, user.username, "New password");
    const passwordHash = await this.hasher.hash(next);
    const ended = this.db
      .select({ id: sessions.id })
      .from(sessions)
      .where(eq(sessions.userId, userId))
      .all()
      .map((row) => row.id);
    this.db
      .update(users)
      .set({
        passwordHash,
        passwordChangeRequired: false,
        failedLogins: 0,
        lockedUntil: null,
        updatedAt: nowIso(this.now()),
      })
      .where(eq(users.id, userId))
      .run();
    this.revokeUserSessions(userId);
    return ended;
  }

  setOwnEmail(userId: string, email: string | null): UserRow {
    const user = this.findUser(userId);
    if (user === undefined) throw notFound("No such user");
    if (user.isSuperuser && email === null) {
      throw badRequest("The superuser signs in with an e-mail address; it cannot be removed");
    }
    if (email !== null) this.assertEmailFree(email, userId);
    this.db
      .update(users)
      .set({ email, updatedAt: nowIso(this.now()) })
      .where(eq(users.id, userId))
      .run();
    const updated = this.findUser(userId);
    if (updated === undefined) throw new Error("user vanished");
    return updated;
  }

  // ───────────── Superuser (organisation head) ─────────────

  /** One-time designation (no superuser yet): an enabled local admin, identified by e-mail. */
  designateSuperuser(userId: string, email: string): UserRow {
    if (this.findSuperuser() !== undefined) {
      throw conflict(
        "There is already a superuser; only they can transfer the role",
        "superuser_exists",
      );
    }
    return this.makeSuperuser(userId, email, null);
  }

  /** The current superuser hands the role to another enabled local admin. */
  transferSuperuser(fromUserId: string, toUserId: string, email: string): UserRow {
    const current = this.findSuperuser();
    if (current?.id !== fromUserId) {
      throw forbidden("Only the superuser can transfer the role", "superuser_required");
    }
    if (toUserId === fromUserId) {
      return this.makeSuperuser(toUserId, email, null);
    }
    return this.makeSuperuser(toUserId, email, fromUserId);
  }

  private makeSuperuser(userId: string, email: string, previousId: string | null): UserRow {
    const user = this.findUser(userId);
    if (user === undefined) throw notFound("No such user");
    if (user.role !== "admin" || user.disabled) {
      throw badRequest("The superuser must be an enabled admin", "superuser_not_admin");
    }
    if (user.source !== "local") {
      throw badRequest(
        "The superuser must be a local account, so they can still sign in if AD/LDAP is down",
        "superuser_not_local",
      );
    }
    this.assertEmailFree(email, userId);
    const now = nowIso(this.now());
    this.db.transaction((tx) => {
      if (previousId !== null) {
        tx.update(users)
          .set({ isSuperuser: false, updatedAt: now })
          .where(eq(users.id, previousId))
          .run();
      }
      tx.update(users)
        .set({ isSuperuser: true, email, updatedAt: now })
        .where(eq(users.id, userId))
        .run();
    });
    const updated = this.findUser(userId);
    if (updated === undefined) throw new Error("user vanished");
    return updated;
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
    // Fresh recovery codes with every new authenticator (shown once).
    const recoveryCodes = this.recovery.generate(user.id);
    const token = this.rotateSession(session, "authenticated", client);
    return { ok: true, token, state: "authenticated", recoveryCodes };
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

  /** The session row exists and has not expired (any state). */
  sessionExists(sessionId: string): boolean {
    const row = this.db
      .select({ expiresAt: sessions.expiresAt })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .get();
    return row !== undefined && Date.parse(row.expiresAt) > this.now();
  }

  /** Who a live browser session belongs to (null when it is gone or expired). */
  sessionUserId(sessionId: string): string | null {
    const row = this.db
      .select({ userId: sessions.userId, expiresAt: sessions.expiresAt })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .get();
    return row !== undefined && Date.parse(row.expiresAt) > this.now() ? row.userId : null;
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
    const token = this.createSession(session.userId, state, client);
    this.onSessionRotated?.(session.id, sha256Hex(token));
    return token;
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
