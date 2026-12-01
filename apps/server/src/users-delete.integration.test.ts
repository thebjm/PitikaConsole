import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { UserSchema } from "@pitikaconsole/shared";
import type { MfaPolicy } from "@pitikaconsole/shared";
import { runInVaultBackground } from "./vault/scope.js";
import {
  ADMIN,
  FakeClock,
  TestClient,
  enrollMfa,
  giveVaultAccess,
  login,
  testApp,
} from "./test/helpers.js";

let app: FastifyInstance | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
});

const HEAD_EMAIL = "head@example.test";

async function start() {
  const clock = new FakeClock();
  app = await testApp({ now: clock.now });
  return { app, clock };
}

/** First-run setup. With an e-mail the first admin is the superuser; without, there is none. */
async function setup(instance: FastifyInstance, clock: FakeClock, withSuperuser = true) {
  const client = new TestClient(instance);
  const response = await client.post("/api/v1/setup", {
    ...ADMIN,
    ...(withSuperuser ? { email: HEAD_EMAIL } : {}),
  });
  expect(response.statusCode, response.body).toBe(200);
  const totpSecret = await enrollMfa(client, clock);
  const me = await client.get("/api/v1/auth/me");
  return { client, totpSecret, id: me.json<{ user: { id: string } }>().user.id };
}

async function createUser(
  admin: TestClient,
  username: string,
  role: "admin" | "operator" | "viewer",
): Promise<{ id: string; password: string }> {
  const password = `Strong-Pass-42!-${username.length}x`;
  const created = await admin.post("/api/v1/users", { username, password, role });
  expect(created.statusCode, created.body).toBe(201);
  return { id: created.json<{ id: string }>().id, password };
}

/** Rows that still mention this user id, per table (raw SQL: the tables have no ORM helper here). */
function leftovers(instance: FastifyInstance, userId: string): Record<string, number> {
  const sqlite = (
    instance.ctx.db as unknown as {
      $client: { prepare: (s: string) => { get: (...a: unknown[]) => { n: number } } };
    }
  ).$client;
  const count = (sql: string) => sqlite.prepare(sql).get(userId).n;
  return {
    users: count("SELECT count(*) AS n FROM users WHERE id = ?"),
    sessions: count("SELECT count(*) AS n FROM sessions WHERE user_id = ?"),
    vaultKeys: count("SELECT count(*) AS n FROM vault_user_keys WHERE user_id = ?"),
    recoveryCodes: count("SELECT count(*) AS n FROM mfa_recovery_codes WHERE user_id = ?"),
    emailTokens: count("SELECT count(*) AS n FROM email_tokens WHERE user_id = ?"),
    groupMembers: count("SELECT count(*) AS n FROM user_group_members WHERE user_id = ?"),
    accessGrants: count(
      "SELECT count(*) AS n FROM access_grants WHERE principal_type = 'user' AND principal_id = ?",
    ),
    preferences: count("SELECT count(*) AS n FROM user_preferences WHERE user_id = ?"),
    mfaRules: count("SELECT count(*) AS n FROM mfa_user_rules WHERE user_id = ?"),
    audit: count("SELECT count(*) AS n FROM audit_log WHERE user_id = ?"),
  };
}

describe("deleting a user", () => {
  it("removes the account and everything tied to it, keeps the audit log and the vault data", async () => {
    const { app, clock } = await start();
    const head = await setup(app, clock);
    const op = await createUser(head.client, "op1", "operator");
    const opClient = await login(app, "op1", op.password, clock);
    await enrollMfa(opClient, clock); // also issues recovery codes
    await giveVaultAccess(head.client, op.id, opClient, "Operator own master 1!");
    // Things that hang off the account.
    // Shared credentials are managed by admins; the operator keeps one in their personal vault.
    const mine = await opClient.post("/api/v1/me/credentials", {
      label: "my router login",
      username: "op1",
      secretType: "password",
      secret: "personal-secret-1",
    });
    expect(mine.statusCode, mine.body).toBe(201);
    const cred = await head.client.post("/api/v1/credentials", {
      label: "router",
      username: "admin",
      secretType: "password",
      secret: "router-secret-1",
    });
    expect(cred.statusCode, cred.body).toBe(201);
    const credId = cred.json<{ id: string }>().id;
    expect(
      (await opClient.put("/api/v1/me/preferences", { theme: "dark" })).statusCode,
    ).toBeLessThan(300);
    const group = await head.client.post("/api/v1/user-groups", {
      name: "Night shift",
      memberIds: [op.id],
    });
    expect(group.statusCode, group.body).toBe(201);
    const grant = await head.client.post("/api/v1/access-grants", {
      principalType: "user",
      principalId: op.id,
      targetType: "all",
    });
    expect(grant.statusCode, grant.body).toBe(201);
    const rule: MfaPolicy = {
      mode: "custom",
      defaultRequirement: "required",
      roles: {},
      groups: [],
      users: [{ userId: op.id, requirement: "optional" }],
    };
    expect((await head.client.put("/api/v1/settings/mfa-policy", rule)).statusCode).toBe(200);
    const before = leftovers(app, op.id);
    expect(before).toMatchObject({ users: 1, vaultKeys: 1, groupMembers: 1, accessGrants: 1 });
    expect(before.sessions).toBeGreaterThan(0);
    expect(before.recoveryCodes).toBe(10);
    expect(before.mfaRules).toBe(1);
    expect(before.preferences).toBe(1);
    expect(before.audit).toBeGreaterThan(0);

    const deleted = await head.client.delete(`/api/v1/users/${op.id}`);
    expect(deleted.statusCode, deleted.body).toBe(204);

    // Signed out everywhere, and the row and its dependants are gone.
    expect((await opClient.get("/api/v1/auth/me")).statusCode).toBe(401);
    expect(leftovers(app, op.id)).toEqual({
      users: 0,
      sessions: 0,
      vaultKeys: 0,
      recoveryCodes: 0,
      emailTokens: 0,
      groupMembers: 0,
      accessGrants: 0,
      preferences: 0,
      mfaRules: 0,
      audit: before.audit, // append-only: their entries stay
    });
    const users = UserSchema.array().parse(
      (await head.client.get("/api/v1/users")).json<{ items: unknown[] }>().items,
    );
    expect(users.map((u) => u.username)).not.toContain("op1");
    // The 2FA policy no longer lists them.
    const policy = (await head.client.get("/api/v1/settings/mfa-policy")).json<{
      policy: MfaPolicy;
    }>();
    expect(policy.policy.users).toEqual([]);

    // Their audit entries still show their name; the deletion itself is logged.
    const entries = app.ctx.audit.list({ limit: 500 }).items;
    expect(entries.some((e) => e.userId === op.id && e.username === "op1")).toBe(true);
    const entry = entries.find((e) => e.action === "user.delete");
    expect(entry).toMatchObject({
      result: "success",
      username: ADMIN.username,
      target: `user:${op.id}`,
      detail: {
        username: "op1",
        role: "operator",
        source: "local",
        personalCredentialsRemoved: 1,
      },
    });
    // Their personal vault went with them.
    const left = app.ctx.db.$client
      .prepare("SELECT count(*) AS n FROM personal_credentials WHERE user_id = ?")
      .get(op.id) as { n: number };
    expect(left.n).toBe(0);
    const vaultRow = app.ctx.db.$client
      .prepare("SELECT count(*) AS n FROM personal_vaults WHERE user_id = ?")
      .get(op.id) as { n: number };
    expect(vaultRow.n).toBe(0);

    // Shared credentials are still readable with everyone else's key.
    expect((await head.client.get("/api/v1/vault/status")).json()).toMatchObject({ locked: false });
    const revealed = runInVaultBackground(() =>
      app.ctx.inventory.revealSecretForServerUse(credId, app.ctx.vault),
    );
    expect(revealed.secret).toBe("router-secret-1");

    // The username is free again.
    const again = await createUser(head.client, "op1", "viewer");
    expect(again.id).not.toBe(op.id);
  });

  it("refuses self, the superuser, non-admins and (with a superuser) other admins", async () => {
    const { app, clock } = await start();
    const head = await setup(app, clock);
    const second = await createUser(head.client, "admin2", "admin");
    const admin2 = await login(app, "admin2", second.password, clock);
    await enrollMfa(admin2, clock);
    const third = await createUser(head.client, "admin3", "admin");
    const op = await createUser(head.client, "op1", "operator");
    const opClient = await login(app, "op1", op.password, clock);

    expect((await head.client.delete(`/api/v1/users/${head.id}`)).statusCode).toBe(409);
    expect((await admin2.delete(`/api/v1/users/${head.id}`)).statusCode).toBe(403);
    expect((await admin2.delete(`/api/v1/users/${second.id}`)).statusCode).toBe(409);
    expect((await admin2.delete(`/api/v1/users/${third.id}`)).statusCode).toBe(403);
    expect((await opClient.delete(`/api/v1/users/${third.id}`)).statusCode).toBe(403);
    expect(
      (await head.client.delete(`/api/v1/users/00000000-0000-7000-8000-000000000000`)).statusCode,
    ).toBe(404);
    // An admin may delete an operator; the superuser may delete another admin.
    expect((await admin2.delete(`/api/v1/users/${op.id}`)).statusCode).toBe(204);
    expect((await head.client.delete(`/api/v1/users/${third.id}`)).statusCode).toBe(204);
    expect((await head.client.delete(`/api/v1/users/${third.id}`)).statusCode).toBe(404);
    // Disable still works as the reversible option.
    expect(
      (await head.client.patch(`/api/v1/users/${second.id}`, { disabled: true })).statusCode,
    ).toBe(200);
    expect(
      (await head.client.patch(`/api/v1/users/${second.id}`, { disabled: false })).statusCode,
    ).toBe(200);
  });

  it("never deletes the last active admin", async () => {
    const { app, clock } = await start();
    const first = await setup(app, clock, false);
    const actor = {
      id: "00000000-0000-7000-8000-000000000001",
      role: "admin" as const,
      isSuperuser: false,
    };
    expect(() => app.ctx.auth.deleteUser(first.id, actor)).toThrow(/active admin must remain/);
    expect(app.ctx.auth.findUser(first.id)).toBeDefined();
  });

  it("refuses to delete the only holder of the vault key", async () => {
    const { app, clock } = await start();
    // No superuser on this install, so one admin may delete another.
    const first = await setup(app, clock, false);
    const second = await createUser(first.client, "admin2", "admin");
    const admin2 = await login(app, "admin2", second.password, clock);
    await enrollMfa(admin2, clock);
    const refused = await admin2.delete(`/api/v1/users/${first.id}`);
    expect(refused.statusCode).toBe(409);
    expect(refused.json<{ error: { code: string } }>().error.code).toBe("vault_last_key");
    expect(app.ctx.auth.findUser(first.id)).toBeDefined();
    // Once someone else has their own copy, it is allowed and the vault still opens.
    // (Giving access needs a superuser: the helper makes `first` one; undo that afterwards so
    // this install is back to "no superuser" for the delete.)
    await giveVaultAccess(first.client, second.id, admin2, "Second own master 2026!");
    app.ctx.db.$client.prepare("UPDATE users SET is_superuser = 0").run();
    expect((await admin2.delete(`/api/v1/users/${first.id}`)).statusCode).toBe(204);
    expect((await first.client.get("/api/v1/auth/me")).statusCode).toBe(401);
    await admin2.post("/api/v1/vault/lock");
    expect(
      (await admin2.post("/api/v1/vault/unlock", { masterPassword: "Second own master 2026!" }))
        .statusCode,
    ).toBe(200);
  });
});
