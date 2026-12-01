import { and, asc, eq, sql } from "drizzle-orm";
import type { PersonalCredential } from "@pitikaconsole/shared";
import type { Db } from "../db/index.js";
import { personalConnectionLogins, personalCredentials } from "../db/schema.js";
import type { PersonalCredentialRow } from "../db/schema.js";
import { nowIso, uuidv7 } from "../lib/ids.js";
import { notFound } from "../lib/errors.js";
import type { Vault } from "./vault.js";

// Logins in each user's own personal vault. Every call is scoped to one user and one browser
// session: secrets are sealed and opened with that session's personal key, so nobody else (the
// superuser included) can read them through the app.

const context = (userId: string, id: string, field: "secret" | "passphrase") =>
  `personal:${userId}:${id}:${field}`;

function toPersonal(row: PersonalCredentialRow): PersonalCredential {
  return {
    id: row.id,
    label: row.label,
    username: row.username,
    secretType: row.secretType,
    hasPassphrase: row.passphraseBlob !== null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export interface PersonalInput {
  label: string;
  username: string | null;
  secretType: "password" | "key";
  secret: string;
  passphrase?: string | undefined;
}

export interface PersonalPatch {
  label?: string | undefined;
  username?: string | null | undefined;
  secretType?: "password" | "key" | undefined;
  secret?: string | undefined;
  passphrase?: string | null | undefined;
}

export class PersonalCredentialStore {
  constructor(
    private readonly db: Db,
    private readonly vault: Vault,
    private readonly now: () => number = Date.now,
  ) {}

  list(userId: string): PersonalCredential[] {
    return this.db
      .select()
      .from(personalCredentials)
      .where(eq(personalCredentials.userId, userId))
      .orderBy(asc(sql`lower(${personalCredentials.label})`))
      .all()
      .map(toPersonal);
  }

  count(userId: string): number {
    return this.db
      .select({ id: personalCredentials.id })
      .from(personalCredentials)
      .where(eq(personalCredentials.userId, userId))
      .all().length;
  }

  get(userId: string, id: string): PersonalCredential {
    return toPersonal(this.row(userId, id));
  }

  /** Throws VaultLockedError while this session's personal vault is locked. */
  create(sessionId: string, userId: string, input: PersonalInput): PersonalCredential {
    const id = uuidv7(this.now());
    const now = nowIso(this.now());
    const row: PersonalCredentialRow = {
      id,
      userId,
      label: input.label,
      username: input.username,
      secretType: input.secretType,
      secretBlob: this.vault.encryptPersonal(
        sessionId,
        userId,
        input.secret,
        context(userId, id, "secret"),
      ),
      passphraseBlob:
        input.passphrase === undefined || input.secretType !== "key"
          ? null
          : this.vault.encryptPersonal(
              sessionId,
              userId,
              input.passphrase,
              context(userId, id, "passphrase"),
            ),
      createdAt: now,
      updatedAt: now,
    };
    this.db.insert(personalCredentials).values(row).run();
    return toPersonal(row);
  }

  update(sessionId: string, userId: string, id: string, patch: PersonalPatch): PersonalCredential {
    const current = this.row(userId, id);
    const set: Partial<PersonalCredentialRow> = { updatedAt: nowIso(this.now()) };
    if (patch.label !== undefined) set.label = patch.label;
    if (patch.username !== undefined) set.username = patch.username;
    const secretType = patch.secretType ?? current.secretType;
    if (patch.secretType !== undefined) set.secretType = patch.secretType;
    if (patch.secret !== undefined) {
      set.secretBlob = this.vault.encryptPersonal(
        sessionId,
        userId,
        patch.secret,
        context(userId, id, "secret"),
      );
    } else if (patch.secretType !== undefined && patch.secretType !== current.secretType) {
      // Re-check the vault is open so a type change cannot happen behind a locked vault.
      this.vault.decryptPersonal(
        sessionId,
        userId,
        current.secretBlob,
        context(userId, id, "secret"),
      );
    }
    if (secretType !== "key") {
      set.passphraseBlob = null;
    } else if (patch.passphrase === null) {
      set.passphraseBlob = null;
    } else if (patch.passphrase !== undefined) {
      set.passphraseBlob = this.vault.encryptPersonal(
        sessionId,
        userId,
        patch.passphrase,
        context(userId, id, "passphrase"),
      );
    }
    this.db.update(personalCredentials).set(set).where(eq(personalCredentials.id, id)).run();
    return this.get(userId, id);
  }

  delete(userId: string, id: string): PersonalCredential {
    const current = toPersonal(this.row(userId, id));
    this.db.delete(personalCredentials).where(eq(personalCredentials.id, id)).run();
    return current;
  }

  /** Decrypt for server-side use in this user's own session (never sent to a browser). */
  reveal(
    sessionId: string,
    userId: string,
    id: string,
  ): { credential: PersonalCredential; secret: string; passphrase: string | null } {
    const row = this.row(userId, id);
    return {
      credential: toPersonal(row),
      secret: this.vault.decryptPersonal(
        sessionId,
        userId,
        row.secretBlob,
        context(userId, id, "secret"),
      ),
      passphrase:
        row.passphraseBlob === null
          ? null
          : this.vault.decryptPersonal(
              sessionId,
              userId,
              row.passphraseBlob,
              context(userId, id, "passphrase"),
            ),
    };
  }

  // ───────────── Which personal login each connection uses ─────────────

  connectionLogins(userId: string): { connectionId: string; credentialId: string }[] {
    return this.db
      .select({
        connectionId: personalConnectionLogins.connectionId,
        credentialId: personalConnectionLogins.credentialId,
      })
      .from(personalConnectionLogins)
      .where(eq(personalConnectionLogins.userId, userId))
      .all();
  }

  connectionLogin(userId: string, connectionId: string): string | null {
    return (
      this.db
        .select({ credentialId: personalConnectionLogins.credentialId })
        .from(personalConnectionLogins)
        .where(
          and(
            eq(personalConnectionLogins.userId, userId),
            eq(personalConnectionLogins.connectionId, connectionId),
          ),
        )
        .get()?.credentialId ?? null
    );
  }

  setConnectionLogin(userId: string, connectionId: string, credentialId: string | null): void {
    this.db
      .delete(personalConnectionLogins)
      .where(
        and(
          eq(personalConnectionLogins.userId, userId),
          eq(personalConnectionLogins.connectionId, connectionId),
        ),
      )
      .run();
    if (credentialId === null) return;
    this.row(userId, credentialId);
    this.db.insert(personalConnectionLogins).values({ userId, connectionId, credentialId }).run();
  }

  private row(userId: string, id: string): PersonalCredentialRow {
    const row = this.db
      .select()
      .from(personalCredentials)
      .where(and(eq(personalCredentials.id, id), eq(personalCredentials.userId, userId)))
      .get();
    if (row === undefined) throw notFound("No such credential in your personal vault");
    return row;
  }
}
