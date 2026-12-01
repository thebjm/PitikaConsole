// Personal vaults, per-connection "Sign in with", vault password resets and the recovery key,
// through the real HTTP API (in-process app, no device: sessions are only opened, not connected).
import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { totpCode } from "./auth/totp.js";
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
const OP_MASTER = "Operator own master 1!";

async function start() {
  const clock = new FakeClock();
  app = await testApp({ now: clock.now });
  const head = new TestClient(app);
  const setup = await head.post("/api/v1/setup", { ...ADMIN, email: HEAD_EMAIL });
  expect(setup.statusCode, setup.body).toBe(200);
  const enroll = await head.post("/api/v1/auth/mfa/enroll");
  const { secret } = enroll.json<{ secret: string }>();
  expect(
    (await head.post("/api/v1/auth/mfa/verify", { code: totpCode(secret, clock.now()) }))
      .statusCode,
  ).toBe(200);
  clock.advance(30_000);
  return { app, clock, head, headTotp: secret };
}

async function createUser(
  head: TestClient,
  username: string,
  role: "admin" | "operator" | "viewer",
): Promise<{ id: string; password: string }> {
  const password = `Strong-Pass-42!-${username.length}x`;
  const created = await head.post("/api/v1/users", { username, password, role });
  expect(created.statusCode, created.body).toBe(201);
  return { id: created.json<{ id: string }>().id, password };
}

async function operator(instance: FastifyInstance, clock: FakeClock, head: TestClient) {
  const op = await createUser(head, "op1", "operator");
  const client = await login(instance, "op1", op.password, clock);
  await enrollMfa(client, clock);
  return { ...op, client };
}

async function savePersonal(client: TestClient, label: string, secret: string): Promise<string> {
  const response = await client.post("/api/v1/me/credentials", {
    label,
    username: "alice",
    secretType: "password",
    secret,
  });
  expect(response.statusCode, response.body).toBe(201);
  expect(response.body).not.toContain(secret);
  return response.json<{ id: string }>().id;
}

async function device(
  client: TestClient,
  connection: Record<string, unknown>,
): Promise<{ connectionId: string }> {
  const response = await client.post("/api/v1/devices", {
    name: `box-${String(Math.random()).slice(2, 8)}`,
    host: "192.0.2.10",
    osType: "linux",
    connections: [{ protocol: "ssh", port: 22, ...connection }],
  });
  expect(response.statusCode, response.body).toBe(201);
  return {
    connectionId: response.json<{ connections: { id: string }[] }>().connections[0]?.id ?? "",
  };
}

function auditText(instance: FastifyInstance): string {
  return JSON.stringify(instance.ctx.audit.list({ limit: 500 }).items);
}

describe("personal vault", () => {
  it("is created by people without vault access and is visible only to its owner", async () => {
    const { app: a, clock, head } = await start();
    const op = await operator(a, clock, head);
    expect((await op.client.get("/api/v1/vault/status")).json()).toMatchObject({ locked: true });
    // No master password yet: saving is refused until a personal vault exists.
    const early = await op.client.post("/api/v1/me/credentials", {
      label: "x",
      secretType: "password",
      secret: "s",
    });
    expect(early.statusCode).toBeGreaterThanOrEqual(400);
    const created = await op.client.post("/api/v1/vault/personal", { masterPassword: OP_MASTER });
    expect(created.statusCode, created.body).toBe(201);
    expect(
      (await op.client.post("/api/v1/vault/personal", { masterPassword: OP_MASTER })).statusCode,
    ).toBe(409);
    const id = await savePersonal(op.client, "lab login", "personal-secret-1");
    const mine = (await op.client.get("/api/v1/me/credentials")).json<{
      items: { id: string; label: string }[];
    }>();
    expect(mine.items.map((c) => c.label)).toEqual(["lab login"]);
    // The superuser sees only their own (empty) list and cannot touch someone else's.
    const theirs = (await head.get("/api/v1/me/credentials")).json<{ items: unknown[] }>();
    expect(theirs.items).toEqual([]);
    expect((await head.delete(`/api/v1/me/credentials/${id}`)).statusCode).toBe(404);
    expect((await head.patch(`/api/v1/me/credentials/${id}`, { label: "stolen" })).statusCode).toBe(
      404,
    );
    // Update and delete as the owner.
    expect(
      (await op.client.patch(`/api/v1/me/credentials/${id}`, { label: "lab" })).statusCode,
    ).toBe(200);
    expect((await op.client.delete(`/api/v1/me/credentials/${id}`)).statusCode).toBe(204);
    const actions = a.ctx.audit
      .list({ limit: 100 })
      .items.map((e) => e.action)
      .filter((x) => x.startsWith("personal_credential.") || x === "vault.personal.create");
    expect(actions).toEqual(
      expect.arrayContaining([
        "vault.personal.create",
        "personal_credential.create",
        "personal_credential.update",
        "personal_credential.delete",
      ]),
    );
    expect(auditText(a)).not.toContain("personal-secret-1");
    // Locked again (sign-out of the vault): the list still shows labels, opening needs unlock.
    expect((await op.client.post("/api/v1/vault/lock")).statusCode).toBe(200);
    const again = await savePersonalAttempt(op.client);
    expect(again).toBe(423);
  });
});

async function savePersonalAttempt(client: TestClient): Promise<number> {
  return (
    await client.post("/api/v1/me/credentials", {
      label: "y",
      secretType: "password",
      secret: "s",
    })
  ).statusCode;
}

describe("Sign in with", () => {
  it("migrates nothing for shared connections and asks, or uses the personal vault", async () => {
    const { app: a, clock, head } = await start();
    const op = await operator(a, clock, head);
    await giveVaultAccess(head, op.id, op.client, OP_MASTER);

    // Shared (default): the connection's own credential, managed by admins.
    const cred = await head.post("/api/v1/credentials", {
      label: "shared",
      username: "alice",
      secretType: "password",
      secret: "shared-secret-1",
    });
    expect(cred.statusCode).toBe(201);
    const credentialId = cred.json<{ id: string }>().id;
    const shared = await device(head, { credentialId });
    const listed = (await head.get("/api/v1/devices")).json<{
      items: { connections: { signIn: string }[] }[];
    }>();
    expect(listed.items[0]?.connections[0]?.signIn).toBe("shared");
    const openShared = await op.client.post("/api/v1/sessions", {
      connectionId: shared.connectionId,
    });
    expect(openShared.statusCode, openShared.body).toBe(201);

    // Ask every time: 409 login_required, then the typed login opens it (not stored).
    const ask = await device(head, { signIn: "ask" });
    const needs = await op.client.post("/api/v1/sessions", { connectionId: ask.connectionId });
    expect(needs.statusCode).toBe(409);
    expect(needs.json()).toMatchObject({
      error: { code: "login_required", details: { reason: "ask", personal: false } },
    });
    const typed = await op.client.post("/api/v1/sessions", {
      connectionId: ask.connectionId,
      login: { username: "alice", password: "typed-secret-1" },
    });
    expect(typed.statusCode, typed.body).toBe(201);
    expect(typed.body).not.toContain("typed-secret-1");

    // AD password for a local account: asks for an AD login instead.
    const ad = await device(head, {
      signIn: "ad",
      adUsernameFormat: "down_level",
      adDomain: "corp.local",
    });
    const adNeeds = await op.client.post("/api/v1/sessions", { connectionId: ad.connectionId });
    expect(adNeeds.json()).toMatchObject({
      error: { code: "login_required", details: { reason: "ad_not_directory_user" } },
    });
    expect(
      (
        await op.client.post("/api/v1/sessions", {
          connectionId: ad.connectionId,
          login: { username: "asha", password: "ad-typed-1" },
        })
      ).statusCode,
    ).toBe(201);

    // User's own saved credential: pick one once, it is remembered.
    const personal = await device(head, { signIn: "personal" });
    const pick = await op.client.post("/api/v1/sessions", { connectionId: personal.connectionId });
    expect(pick.json()).toMatchObject({
      error: { code: "login_required", details: { reason: "personal_not_chosen", personal: true } },
    });
    const mineId = await savePersonal(op.client, "my login", "personal-secret-2");
    const picked = await op.client.post("/api/v1/sessions", {
      connectionId: personal.connectionId,
      personalCredentialId: mineId,
    });
    expect(picked.statusCode, picked.body).toBe(201);
    const remembered = (await op.client.get("/api/v1/me/connection-logins")).json<{
      items: { connectionId: string; credentialId: string }[];
    }>();
    expect(remembered.items).toEqual([
      { connectionId: personal.connectionId, credentialId: mineId },
    ]);
    expect(
      (await op.client.post("/api/v1/sessions", { connectionId: personal.connectionId }))
        .statusCode,
    ).toBe(201);
    // Someone else's personal credential id is not usable.
    const headPick = await head.post("/api/v1/sessions", {
      connectionId: personal.connectionId,
      personalCredentialId: mineId,
    });
    expect(headPick.statusCode).toBeGreaterThanOrEqual(400);

    // Mode changes are audited (no secrets anywhere in the audit log).
    const deviceId = (await head.get("/api/v1/devices"))
      .json<{ items: { id: string; connections: { id: string }[] }[] }>()
      .items.find((d) => d.connections[0]?.id === ask.connectionId)?.id;
    const changed = await head.patch(`/api/v1/connections/${ask.connectionId}`, {
      signIn: "shared",
      credentialId,
    });
    expect(changed.statusCode, `${changed.body} ${String(deviceId)}`).toBe(200);
    const text = auditText(a);
    expect(text).toContain('"signIn"');
    for (const secret of [
      "shared-secret-1",
      "typed-secret-1",
      "ad-typed-1",
      "personal-secret-2",
      OP_MASTER,
    ]) {
      expect(text).not.toContain(secret);
    }
  });
});

describe("vault password reset and the recovery key", () => {
  it("keeps personal credentials with the recovery key, empties them without it", async () => {
    const { app: a, clock, head } = await start();
    // Only the superuser makes the recovery key; it needs an unlocked vault.
    const none = (await head.get("/api/v1/vault/recovery-key")).json<unknown>();
    expect(none).toMatchObject({ exists: false });
    const made = await head.post("/api/v1/vault/recovery-key");
    expect(made.statusCode, made.body).toBe(200);
    const recoveryKey = made.json<{ recoveryKey: string }>().recoveryKey;
    expect(recoveryKey).toMatch(/^RK1-/);
    expect((await head.get("/api/v1/vault/recovery-key")).body).not.toContain(recoveryKey);

    const op = await operator(a, clock, head);
    await giveVaultAccess(head, op.id, op.client, OP_MASTER); // unlocking covers their vault
    const personalId = await savePersonal(op.client, "lab login", "personal-secret-3");
    expect((await head.get("/api/v1/vault/recovery-key")).json()).toMatchObject({
      exists: true,
      sharedCovered: true,
      personalCovered: 2,
      personalTotal: 2,
    });
    // Not the superuser: refused.
    const admin2 = await createUser(head, "admin2", "admin");
    const admin2Client = await login(a, "admin2", admin2.password, clock);
    await enrollMfa(admin2Client, clock);
    expect(
      (await admin2Client.post(`/api/v1/users/${op.id}/vault-reset`, { recoveryKey })).statusCode,
    ).toBe(403);
    expect((await admin2Client.post("/api/v1/vault/recovery-key")).statusCode).toBe(403);

    // A wrong key is refused and audited as a failure.
    const wrong = await head.post(`/api/v1/users/${op.id}/vault-reset`, {
      recoveryKey: "RK1-AAAA-BBBB-CCCC-DDDD-EEEE-FFFF-GGGG-HHHH-JJJJ-KKKK-LLLL-MMMM-NNNN",
    });
    expect(wrong.statusCode).toBe(400);
    expect(wrong.json()).toMatchObject({ error: { code: "invalid_recovery_key" } });

    // With the key: personal credentials kept, shared access kept.
    const withKey = await head.post(`/api/v1/users/${op.id}/vault-reset`, { recoveryKey });
    expect(withKey.statusCode, withKey.body).toBe(200);
    expect(withKey.json()).toMatchObject({
      personalKept: true,
      personalRemoved: 0,
      shared: "kept",
    });
    const temp1 = withKey.json<{ temporaryMasterPassword: string }>().temporaryMasterPassword;
    expect((await op.client.get("/api/v1/vault/status")).json()).toMatchObject({
      locked: true,
      access: "must_change",
    });
    expect(
      (await op.client.post("/api/v1/vault/unlock", { masterPassword: OP_MASTER })).statusCode,
    ).toBe(401);
    expect(
      (await op.client.post("/api/v1/vault/unlock", { masterPassword: temp1 })).statusCode,
    ).toBe(409);
    const newMaster = "Operator new master 2!";
    expect(
      (
        await op.client.post("/api/v1/vault/unlock", {
          masterPassword: temp1,
          newMasterPassword: newMaster,
        })
      ).statusCode,
    ).toBe(200);
    // The kept credential still decrypts: a personal connection opens with it.
    const personal = await device(head, { signIn: "personal" });
    expect(
      (
        await op.client.post("/api/v1/sessions", {
          connectionId: personal.connectionId,
          personalCredentialId: personalId,
        })
      ).statusCode,
    ).toBe(201);

    // Without the key: typed confirmation required, then the personal vault is emptied.
    const unconfirmed = await head.post(`/api/v1/users/${op.id}/vault-reset`, {});
    expect(unconfirmed.statusCode).toBe(400);
    expect(unconfirmed.json()).toMatchObject({ error: { code: "confirmation_required" } });
    const emptied = await head.post(`/api/v1/users/${op.id}/vault-reset`, {
      confirmEmpty: "OP1",
    });
    expect(emptied.statusCode, emptied.body).toBe(200);
    expect(emptied.json()).toMatchObject({
      personalKept: false,
      personalRemoved: 1,
      shared: "kept",
    });
    const temp2 = emptied.json<{ temporaryMasterPassword: string }>().temporaryMasterPassword;
    await op.client.post("/api/v1/vault/unlock", {
      masterPassword: temp2,
      newMasterPassword: "Operator third master 3!",
    });
    expect((await op.client.get("/api/v1/me/credentials")).json()).toEqual({ items: [] });

    const entries = a.ctx.audit.list({ limit: 500 }).items;
    const resets = entries.filter((e) => e.action === "vault.reset");
    expect(resets.map((e) => e.result).sort()).toEqual(["failure", "success", "success"]);
    expect(entries.some((e) => e.action === "vault.recovery_key.create")).toBe(true);
    const text = auditText(a);
    for (const secret of [recoveryKey, temp1, temp2, newMaster, "personal-secret-3"]) {
      expect(text).not.toContain(secret);
    }
  });

  it("lets the superuser recover their own forgotten master password with the key", async () => {
    const { app: a, clock, head, headTotp } = await start();
    await savePersonal(head, "head login", "head-secret-1");
    const recoveryKey = (await head.post("/api/v1/vault/recovery-key")).json<{
      recoveryKey: string;
    }>().recoveryKey;
    const other = await login(a, ADMIN.username, ADMIN.password, clock, headTotp);
    expect((await other.get("/api/v1/vault/status")).json()).toMatchObject({ locked: true });
    const newMaster = "Recovered master pass 7!";
    const bad = await other.post("/api/v1/vault/recover", {
      // One character changed in the middle of the key.
      recoveryKey: `${recoveryKey.slice(0, 5)}${recoveryKey[5] === "A" ? "B" : "A"}${recoveryKey.slice(6)}`,
      newMasterPassword: newMaster,
    });
    expect(bad.statusCode).toBe(400);
    const ok = await other.post("/api/v1/vault/recover", {
      recoveryKey,
      newMasterPassword: newMaster,
    });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toMatchObject({ locked: false });
    expect(
      (await other.get("/api/v1/me/credentials")).json<{ items: unknown[] }>().items,
    ).toHaveLength(1);
    // The old master password no longer works; the new one does.
    const third = await login(a, ADMIN.username, ADMIN.password, clock, headTotp);
    expect(
      (await third.post("/api/v1/vault/unlock", { masterPassword: ADMIN.masterPassword }))
        .statusCode,
    ).toBe(401);
    expect(
      (await third.post("/api/v1/vault/unlock", { masterPassword: newMaster })).statusCode,
    ).toBe(200);
    expect(a.ctx.audit.list({ limit: 100 }).items.some((e) => e.action === "vault.recover")).toBe(
      true,
    );
    expect(auditText(a)).not.toContain(recoveryKey);
  });
});
