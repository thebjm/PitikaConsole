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

// Shared vault access is given and removed by the superuser only, and every shared credential
// route (and attaching one to a connection) checks it, not just the role.

let app: FastifyInstance | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function harness() {
  const clock = new FakeClock();
  app = await testApp({ now: clock.now });
  const head = new TestClient(app);
  const setup = await head.post("/api/v1/setup", { ...ADMIN, email: "head@example.test" });
  expect(setup.statusCode, setup.body).toBe(200);
  const enroll = await head.post("/api/v1/auth/mfa/enroll");
  const { secret } = enroll.json<{ secret: string }>();
  expect(
    (await head.post("/api/v1/auth/mfa/verify", { code: totpCode(secret, clock.now()) }))
      .statusCode,
  ).toBe(200);
  clock.advance(30_000);
  const password = "Strong-Pass-42!-second";
  const created = await head.post("/api/v1/users", { username: "admin2", password, role: "admin" });
  expect(created.statusCode, created.body).toBe(201);
  const admin2Id = created.json<{ id: string }>().id;
  const admin2 = await login(app, "admin2", password, clock);
  await enrollMfa(admin2, clock);
  await giveVaultAccess(head, admin2Id, admin2, "Second own master 2026!");
  return { app, head, admin2, admin2Id, clock };
}

const errorCode = (response: { body: string }): string =>
  (JSON.parse(response.body) as { error: { code: string } }).error.code;

describe("shared vault access", () => {
  it("only the superuser gives or removes it; removing it closes every shared credential route", async () => {
    const { head, admin2, admin2Id } = await harness();
    expect((await admin2.get("/api/v1/auth/me")).json()).toMatchObject({
      user: { sharedVaultAccess: "active" },
    });
    // With access, an admin manages shared credentials.
    const cred = await admin2.post("/api/v1/credentials", {
      label: "router",
      username: "admin",
      secretType: "password",
      secret: "router-secret-1",
    });
    expect(cred.statusCode, cred.body).toBe(201);
    const credId = cred.json<{ id: string }>().id;
    const device = await head.post("/api/v1/devices", {
      name: "router",
      host: "192.168.1.1",
      osType: "linux",
      connections: [{ protocol: "ssh", credentialId: credId, signIn: "shared" }],
    });
    expect(device.statusCode, device.body).toBe(201);
    const connectionId = device.json<{ connections: { id: string }[] }>().connections[0]?.id ?? "";

    // An admin (not the superuser) cannot give or remove shared vault access.
    const opCreated = await head.post("/api/v1/users", {
      username: "op1",
      password: "Strong-Pass-42!-oper-x",
      role: "operator",
    });
    const opId = opCreated.json<{ id: string }>().id;
    const grantByAdmin = await admin2.post(`/api/v1/users/${opId}/vault-access`);
    expect(grantByAdmin.statusCode).toBe(403);
    expect(errorCode(grantByAdmin)).toBe("superuser_required");
    expect((await admin2.delete(`/api/v1/users/${opId}/vault-access`)).statusCode).toBe(403);

    // The superuser removes admin2's access.
    expect((await head.delete(`/api/v1/users/${admin2Id}/vault-access`)).statusCode).toBe(204);
    expect((await admin2.get("/api/v1/auth/me")).json()).toMatchObject({
      user: { sharedVaultAccess: "none" },
    });
    for (const response of [
      await admin2.get("/api/v1/credentials"),
      await admin2.post("/api/v1/credentials", {
        label: "x",
        username: "x",
        secretType: "password",
        secret: "x-secret-1",
      }),
      await admin2.patch(`/api/v1/credentials/${credId}`, { label: "renamed" }),
      await admin2.delete(`/api/v1/credentials/${credId}`),
    ]) {
      expect(response.statusCode, response.body).toBe(403);
      expect(errorCode(response)).toBe("no_shared_vault_access");
    }
    // Nothing changed, and the denials are audited.
    const list = (await head.get("/api/v1/credentials")).json<{ items: { label: string }[] }>();
    expect(list.items.map((c) => c.label)).toEqual(["router"]);
    const denied = app?.ctx.audit
      .list({ limit: 200 })
      .items.filter((e) => e.action === "access.denied" && e.username === "admin2");
    expect(denied?.length).toBeGreaterThanOrEqual(4);

    // Exports leave the shared credential labels out.
    const exported = (await admin2.get("/api/v1/export")).json<{ credentials: unknown[] }>();
    expect(exported.credentials).toEqual([]);

    // Editing a Shared connection: other fields can change, the shared credential stays.
    const edit = await admin2.patch(`/api/v1/connections/${connectionId}`, {
      port: 2222,
      credentialId: credId,
      signIn: "shared",
    });
    expect(edit.statusCode, edit.body).toBe(200);
    expect(edit.json()).toMatchObject({ port: 2222, credentialId: credId, signIn: "shared" });
    for (const patch of [{ credentialId: null }, { signIn: "ask" }]) {
      const refused = await admin2.patch(`/api/v1/connections/${connectionId}`, patch);
      expect(refused.statusCode, refused.body).toBe(403);
      expect(errorCode(refused)).toBe("no_shared_vault_access");
    }
    expect(
      (await head.get(`/api/v1/devices/${device.json<{ id: string }>().id}`)).json(),
    ).toMatchObject({ connections: [{ credentialId: credId, signIn: "shared" }] });
    // New connections: no shared credential, but other sign-in modes are fine.
    const deviceId = device.json<{ id: string }>().id;
    const attach = await admin2.post(`/api/v1/devices/${deviceId}/connections`, {
      protocol: "rdp",
      credentialId: credId,
      signIn: "shared",
    });
    expect(attach.statusCode).toBe(403);
    expect(
      (
        await admin2.post(`/api/v1/devices/${deviceId}/connections`, {
          protocol: "rdp",
          signIn: "ask",
        })
      ).statusCode,
    ).toBe(201);

    // Connecting with the shared password is refused with a clear reason.
    const session = await admin2.post("/api/v1/sessions", { connectionId });
    expect(session.statusCode, session.body).toBe(403);
    expect(errorCode(session)).toBe("no_shared_vault_access");

    // The superuser gives it back: pending until admin2's next unlock, then active again.
    expect((await head.post(`/api/v1/users/${admin2Id}/vault-access`)).statusCode).toBe(200);
    expect((await admin2.get("/api/v1/auth/me")).json()).toMatchObject({
      user: { sharedVaultAccess: "pending" },
    });
    expect(
      (await admin2.post("/api/v1/vault/unlock", { masterPassword: "Second own master 2026!" }))
        .statusCode,
    ).toBe(200);
    expect((await admin2.get("/api/v1/credentials")).statusCode).toBe(200);
  });

  it("after removal, unlocking opens only the personal vault", async () => {
    const { head, admin2, admin2Id } = await harness();
    expect((await head.delete(`/api/v1/users/${admin2Id}/vault-access`)).statusCode).toBe(204);
    // admin2 still has a personal vault, so a legacy claim never applies; the unlock opens only
    // the personal vault and the shared credentials stay closed.
    const unlock = await admin2.post("/api/v1/vault/unlock", {
      masterPassword: "Second own master 2026!",
    });
    expect(unlock.statusCode, unlock.body).toBe(200);
    expect(unlock.json()).toMatchObject({ sharedUnlocked: false, access: "none" });
    expect((await admin2.get("/api/v1/credentials")).statusCode).toBe(403);
  });

  it("a locked vault hides shared and personal credentials: nothing can be listed or changed", async () => {
    const { head, admin2 } = await harness();
    const cred = await admin2.post("/api/v1/credentials", {
      label: "router",
      username: "admin",
      secretType: "password",
      secret: "router-secret-1",
    });
    expect(cred.statusCode, cred.body).toBe(201);
    const credId = cred.json<{ id: string }>().id;
    const mine = await admin2.post("/api/v1/me/credentials", {
      label: "my login",
      username: "admin2",
      secretType: "password",
      secret: "personal-secret-1",
    });
    expect(mine.statusCode, mine.body).toBe(201);
    const mineId = mine.json<{ id: string }>().id;
    const device = await head.post("/api/v1/devices", {
      name: "pc",
      host: "192.168.1.20",
      osType: "windows",
      connections: [{ protocol: "rdp", signIn: "ask" }],
    });
    expect(device.statusCode, device.body).toBe(201);
    const deviceId = device.json<{ id: string }>().id;

    // Locked (by hand here; auto-lock and sign-out end the same way).
    expect((await admin2.post("/api/v1/vault/lock")).statusCode).toBe(200);
    for (const response of [
      await admin2.get("/api/v1/credentials"),
      await admin2.post("/api/v1/credentials", {
        label: "x",
        username: "x",
        secretType: "password",
        secret: "x-secret-1",
      }),
      await admin2.patch(`/api/v1/credentials/${credId}`, { label: "renamed" }),
      await admin2.delete(`/api/v1/credentials/${credId}`),
      await admin2.post(`/api/v1/devices/${deviceId}/connections`, {
        protocol: "ssh",
        credentialId: credId,
        signIn: "shared",
      }),
      await admin2.get("/api/v1/me/credentials"),
      await admin2.patch(`/api/v1/me/credentials/${mineId}`, { label: "renamed" }),
      await admin2.delete(`/api/v1/me/credentials/${mineId}`),
    ]) {
      expect(response.statusCode, response.body).toBe(423);
      expect(errorCode(response)).toBe("vault_locked");
    }
    // Nothing changed.
    const list = (await head.get("/api/v1/credentials")).json<{ items: { label: string }[] }>();
    expect(list.items.map((c) => c.label)).toEqual(["router"]);

    // Unlocked again: everything works, and a delete is audited with the label.
    const unlock = await admin2.post("/api/v1/vault/unlock", {
      masterPassword: "Second own master 2026!",
    });
    expect(unlock.statusCode, unlock.body).toBe(200);
    expect((await admin2.get("/api/v1/me/credentials")).statusCode).toBe(200);
    expect((await admin2.delete(`/api/v1/credentials/${credId}`)).statusCode).toBe(204);
    const deleted = app?.ctx.audit
      .list({ limit: 200 })
      .items.find((e) => e.action === "credential.delete");
    expect(deleted?.detail).toMatchObject({ label: "router" });
  });
});
