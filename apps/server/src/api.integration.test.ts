import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import {
  AuditPageSchema,
  DeviceSchema,
  InventoryExportSchema,
  MeResponseSchema,
} from "@pitikaconsole/shared";
import { totpCode } from "./auth/totp.js";
import {
  ADMIN,
  FakeClock,
  TestClient,
  enrollMfa,
  login,
  setupAdmin,
  testApp,
  giveVaultAccess,
} from "./test/helpers.js";

let app: FastifyInstance | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function start(env: Record<string, string> = {}) {
  const clock = new FakeClock();
  app = await testApp({ now: clock.now, env });
  return { app, clock };
}

/** Create a user as admin and sign them in (enrolling MFA when it is required). */
async function userWithRole(
  instance: FastifyInstance,
  admin: TestClient,
  clock: FakeClock,
  role: "operator" | "viewer",
): Promise<TestClient> {
  const username = `${role}1`;
  const password = `${role === "operator" ? "Operator" : "Viewer"}-Strong-Pass-42`;
  const created = await admin.post("/api/v1/users", { username, password, role });
  expect(created.statusCode).toBe(201);
  const client = await login(instance, username, password, clock);
  await giveVaultAccess(admin, created.json<{ id: string }>().id, client);
  return client;
}

describe("first-run setup", () => {
  it("reports status, rejects weak passwords and refuses a second setup", async () => {
    const { app } = await start();
    const anon = new TestClient(app);
    expect((await anon.get("/api/v1/setup/status")).json()).toEqual({
      setupComplete: false,
      passwordResetAvailable: false,
    });

    const weak = await anon.post("/api/v1/setup", { ...ADMIN, masterPassword: "short" });
    expect(weak.statusCode).toBe(400);
    const same = await anon.post("/api/v1/setup", { ...ADMIN, masterPassword: ADMIN.password });
    expect(same.statusCode).toBe(400);
    expect((await anon.post("/api/v1/auth/login", ADMIN)).json()).toMatchObject({
      error: { code: "setup_required" },
    });

    const ok = await anon.post("/api/v1/setup", ADMIN);
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ state: "mfa_enrollment_required" });
    const cookie = ok.headers["set-cookie"]?.toString() ?? "";
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Strict/i);
    expect((await anon.get("/api/v1/setup/status")).json()).toEqual({
      setupComplete: true,
      passwordResetAvailable: false,
    });

    const again = await new TestClient(app).post("/api/v1/setup", { ...ADMIN, username: "other" });
    expect(again.statusCode).toBe(409);
  });

  it("keeps the new admin away from everything until MFA is enrolled", async () => {
    const { app, clock } = await start();
    const admin = new TestClient(app);
    await admin.post("/api/v1/setup", ADMIN);
    const blocked = await admin.get("/api/v1/devices");
    expect(blocked.statusCode).toBe(403);
    expect(blocked.json()).toMatchObject({ error: { code: "mfa_enrollment_required" } });
    expect(MeResponseSchema.parse((await admin.get("/api/v1/auth/me")).json()).state).toBe(
      "mfa_enrollment_required",
    );
    await enrollMfa(admin, clock);
    expect((await admin.get("/api/v1/devices")).statusCode).toBe(200);
  });
});

describe("full flow: setup → login → MFA → unlock → CRUD → audit", () => {
  it("works end to end and leaves an audit trail without secrets", async () => {
    const { app, clock } = await start();
    const { totpSecret } = await setupAdmin(app, clock);

    // Simulate a restart: the vault locks, and we sign in from scratch.
    app.ctx.vault.lock("manual");
    const client = new TestClient(app);
    const bad = await client.post("/api/v1/auth/login", {
      username: "admin",
      password: "wrong-password",
    });
    expect(bad.statusCode).toBe(401);
    const pw = await client.post("/api/v1/auth/login", {
      username: "ADMIN",
      password: ADMIN.password,
    });
    expect(pw.json()).toMatchObject({ state: "mfa_pending" });
    expect((await client.get("/api/v1/devices")).statusCode).toBe(401);
    expect((await client.post("/api/v1/auth/mfa", { code: "000000" })).statusCode).toBe(401);
    const mfa = await client.post("/api/v1/auth/mfa", { code: totpCode(totpSecret, clock.now()) });
    expect(mfa.json()).toMatchObject({ state: "authenticated" });

    // Vault locked: credential writes are refused with 423.
    expect((await client.get("/api/v1/vault/status")).json()).toMatchObject({ locked: true });
    const lockedWrite = await client.post("/api/v1/credentials", {
      label: "root",
      username: "root",
      secretType: "password",
      secret: "pve-root-secret",
    });
    expect(lockedWrite.statusCode).toBe(423);
    expect(
      (await client.post("/api/v1/vault/unlock", { masterPassword: "nope nope nope" })).statusCode,
    ).toBe(401);
    const unlock = await client.post("/api/v1/vault/unlock", {
      masterPassword: ADMIN.masterPassword,
    });
    expect(unlock.json()).toMatchObject({ locked: false });

    const credential = await client.post("/api/v1/credentials", {
      label: "root@pve",
      username: "root",
      secretType: "password",
      secret: "pve-root-secret",
    });
    expect(credential.statusCode).toBe(201);
    expect(credential.body).not.toContain("pve-root-secret");
    const credentialId = credential.json<{ id: string }>().id;

    const group = await client.post("/api/v1/groups", { name: "Homelab", parentId: null });
    const groupId = group.json<{ id: string }>().id;
    const created = await client.post("/api/v1/devices", {
      name: "pve-01",
      host: "192.168.1.10",
      tags: ["Proxmox", "lab"],
      groupId,
      osType: "linux",
      connections: [
        { protocol: "ssh", credentialId },
        { protocol: "web", options: { url: "https://192.168.1.10:8006/" } },
      ],
    });
    expect(created.statusCode).toBe(201);
    const device = DeviceSchema.parse(created.json());
    expect(device.tags).toEqual(["lab", "proxmox"]);
    expect(device.connections.map((c) => [c.protocol, c.port])).toEqual([
      ["ssh", 22],
      ["web", 8006],
    ]);

    expect(
      (await client.post("/api/v1/devices", { name: "bad", host: "not a host!", connections: [] }))
        .statusCode,
    ).toBe(400);

    const listed = await client.get(`/api/v1/devices?tag=proxmox&group=${groupId}`);
    expect(listed.json<{ items: unknown[] }>().items).toHaveLength(1);
    const patched = await client.patch(`/api/v1/devices/${device.id}`, {
      favorite: true,
      notes: "Rack 1",
    });
    expect(patched.json()).toMatchObject({ favorite: true, notes: "Rack 1" });
    const conn = await client.post(`/api/v1/devices/${device.id}/connections`, {
      protocol: "vnc",
      port: 5901,
    });
    expect(conn.statusCode).toBe(201);
    expect(
      (await client.delete(`/api/v1/connections/${conn.json<{ id: string }>().id}`)).statusCode,
    ).toBe(204);

    const status = await client.get("/api/v1/devices/status");
    expect(status.json<{ items: { deviceId: string }[] }>().items[0]?.deviceId).toBe(device.id);

    const exported = await client.get("/api/v1/export");
    const body = InventoryExportSchema.parse(exported.json());
    expect(body.devices).toHaveLength(1);
    expect(exported.body).not.toContain("pve-root-secret");
    expect(exported.body).not.toMatch(/secret_?blob/i);

    expect((await client.delete(`/api/v1/devices/${device.id}`)).statusCode).toBe(204);
    expect((await client.post("/api/v1/vault/lock")).json()).toMatchObject({ locked: true });

    const audit = AuditPageSchema.parse((await client.get("/api/v1/audit?limit=200")).json());
    const actions = audit.items.map((entry) => `${entry.action}:${entry.result}`);
    expect(actions).toEqual(
      expect.arrayContaining([
        "setup.complete:success",
        "mfa.enroll:success",
        "login:failure",
        "login.password:success",
        "login:success",
        "vault.unlock:failure",
        "vault.unlock:success",
        "credential.create:success",
        "group.create:success",
        "device.create:success",
        "device.update:success",
        "connection.create:success",
        "connection.delete:success",
        "inventory.export:success",
        "device.delete:success",
        "vault.lock:success",
      ]),
    );
    expect(JSON.stringify(audit)).not.toContain("pve-root-secret");
    expect(JSON.stringify(audit)).not.toContain(ADMIN.password);

    // Paging walks the whole log newest-first without overlap.
    const first = AuditPageSchema.parse((await client.get("/api/v1/audit?limit=5")).json());
    expect(first.items).toHaveLength(5);
    expect(first.nextCursor).not.toBeNull();
    const second = AuditPageSchema.parse(
      (await client.get(`/api/v1/audit?limit=5&cursor=${first.nextCursor ?? ""}`)).json(),
    );
    expect(second.items[0]?.id).not.toBe(first.items[0]?.id);
    expect(audit.items.slice(5, 10).map((e) => e.id)).toEqual(second.items.map((e) => e.id));

    // Logout ends the session.
    expect((await client.post("/api/v1/auth/logout")).statusCode).toBe(204);
    expect((await client.get("/api/v1/auth/me")).statusCode).toBe(401);
  });
});

describe("CSRF and origin checks", () => {
  it("rejects state-changing requests without the CSRF token or from a foreign origin", async () => {
    const { app, clock } = await start();
    const { client } = await setupAdmin(app, clock);
    const payload = { name: "x", parentId: null };

    const noToken = await client.request({
      method: "POST",
      url: "/api/v1/groups",
      payload,
      csrf: false,
    });
    expect(noToken.statusCode).toBe(403);
    expect(noToken.json()).toMatchObject({ error: { code: "csrf_invalid" } });

    const wrongToken = await client.request({
      method: "POST",
      url: "/api/v1/groups",
      payload,
      csrf: false,
      headers: { "x-csrf-token": "forged" },
    });
    expect(wrongToken.statusCode).toBe(403);

    const foreign = await client.request({
      method: "POST",
      url: "/api/v1/groups",
      payload,
      headers: { origin: "https://evil.example" },
    });
    expect(foreign.json()).toMatchObject({ error: { code: "origin_not_allowed" } });

    const textPlain = await client.request({
      method: "POST",
      url: "/api/v1/groups",
      payload: JSON.stringify(payload),
      headers: { "content-type": "text/plain" },
    });
    expect(textPlain.statusCode).toBe(415);

    expect((await client.post("/api/v1/groups", payload)).statusCode).toBe(201);
  });
});

describe("RBAC", () => {
  it("denies each role what it may not do, and audits the denial", async () => {
    const { app, clock } = await start();
    const { client: admin } = await setupAdmin(app, clock);
    const operator = await userWithRole(app, admin, clock, "operator");
    const viewer = await userWithRole(app, admin, clock, "viewer");
    const anon = new TestClient(app);

    const device = { name: "sw-01", host: "10.0.0.2", connections: [{ protocol: "telnet" }] };
    const cred = { label: "c", username: null, secretType: "token", secret: "tok-123" };

    // Anonymous: nothing.
    for (const url of [
      "/api/v1/devices",
      "/api/v1/groups",
      "/api/v1/vault/status",
      "/api/v1/audit",
    ]) {
      expect((await anon.get(url)).statusCode).toBe(401);
    }

    // Viewer: read inventory only.
    expect((await viewer.get("/api/v1/devices")).statusCode).toBe(200);
    expect((await viewer.get("/api/v1/vault/status")).statusCode).toBe(200);
    expect((await viewer.post("/api/v1/devices", device)).statusCode).toBe(403);
    expect((await viewer.get("/api/v1/credentials")).statusCode).toBe(403);
    expect((await viewer.post("/api/v1/credentials", cred)).statusCode).toBe(403);
    expect((await viewer.get("/api/v1/users")).statusCode).toBe(403);
    expect((await viewer.get("/api/v1/audit")).statusCode).toBe(403);

    // Operator: manage inventory and pick shared credentials, not create them (admins do), and
    // not users, vault or audit.
    expect((await operator.post("/api/v1/devices", device)).statusCode).toBe(201);
    expect((await operator.get("/api/v1/credentials")).statusCode).toBe(200);
    expect((await operator.post("/api/v1/credentials", cred)).statusCode).toBe(403);
    expect((await operator.get("/api/v1/users")).statusCode).toBe(403);
    expect(
      (
        await operator.post("/api/v1/users", {
          username: "x1",
          password: "Another-Strong-Pass-1",
          role: "admin",
        })
      ).statusCode,
    ).toBe(403);
    // The vault is per session: an operator locks only their own, and the admin's master
    // password does not open the operator's copy.
    expect((await operator.post("/api/v1/vault/lock")).statusCode).toBe(200);
    expect((await admin.get("/api/v1/vault/status")).json()).toMatchObject({ locked: false });
    expect(
      (await operator.post("/api/v1/vault/unlock", { masterPassword: ADMIN.masterPassword }))
        .statusCode,
    ).toBe(401);
    expect((await operator.get("/api/v1/audit")).statusCode).toBe(403);
    expect((await operator.get("/api/v1/export")).statusCode).toBe(403);

    const audit = AuditPageSchema.parse(
      (await admin.get("/api/v1/audit?action=access.denied&limit=200")).json(),
    );
    expect(audit.items.length).toBeGreaterThanOrEqual(9);
    expect(audit.items.some((e) => e.username === "viewer1" && e.result === "denied")).toBe(true);
  });

  it("lets admins manage users but never lock out the last admin", async () => {
    const { app, clock } = await start();
    const { client: admin } = await setupAdmin(app, clock);
    const me = MeResponseSchema.parse((await admin.get("/api/v1/auth/me")).json());

    expect((await admin.patch(`/api/v1/users/${me.user.id}`, { disabled: true })).statusCode).toBe(
      409,
    );
    expect((await admin.patch(`/api/v1/users/${me.user.id}`, { role: "viewer" })).statusCode).toBe(
      409,
    );
    expect(
      (
        await admin.post("/api/v1/users", {
          username: "weak",
          password: "password",
          role: "viewer",
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await admin.post("/api/v1/users", {
          username: "Admin",
          password: "Different-Strong-Pass-9",
          role: "viewer",
        })
      ).statusCode,
    ).toBe(409);

    const operator = await userWithRole(app, admin, clock, "operator");
    const users = (await admin.get("/api/v1/users")).json<{
      items: { id: string; username: string }[];
    }>().items;
    const opId = users.find((u) => u.username === "operator1")?.id ?? "";

    expect((await admin.patch(`/api/v1/users/${opId}`, { role: "viewer" })).json()).toMatchObject({
      role: "viewer",
    });
    // Role change revokes the user's sessions.
    expect((await operator.get("/api/v1/devices")).statusCode).toBe(401);

    expect((await admin.patch(`/api/v1/users/${opId}`, { disabled: true })).json()).toMatchObject({
      disabled: true,
    });
    const disabledLogin = await new TestClient(app).post("/api/v1/auth/login", {
      username: "operator1",
      password: "Operator-Strong-Pass-42",
    });
    expect(disabledLogin.statusCode).toBe(403);

    const audit = AuditPageSchema.parse(
      (await admin.get("/api/v1/audit?action=user.update")).json(),
    );
    expect(audit.items).toHaveLength(2);
  });
});

describe("MFA for everyone beyond loopback", () => {
  it("forces operators to enrol when PITIKA_REQUIRE_MFA_FOR_ALL is set", async () => {
    const { app, clock } = await start({ PITIKA_REQUIRE_MFA_FOR_ALL: "true" });
    const { client: admin } = await setupAdmin(app, clock);
    await admin.post("/api/v1/users", {
      username: "op2",
      password: "Operator-Strong-Pass-42",
      role: "operator",
    });
    const op = new TestClient(app);
    const res = await op.post("/api/v1/auth/login", {
      username: "op2",
      password: "Operator-Strong-Pass-42",
    });
    expect(res.json()).toMatchObject({ state: "mfa_enrollment_required" });
    expect((await op.get("/api/v1/devices")).statusCode).toBe(403);
    await enrollMfa(op, clock);
    expect((await op.get("/api/v1/devices")).statusCode).toBe(200);
  });
});

describe("login rate limiting and lockout", () => {
  it("rate-limits login attempts per client", async () => {
    const { app, clock } = await start({ PITIKA_LOGIN_RATE_LIMIT_PER_MINUTE: "3" });
    await setupAdmin(app, clock);
    const statuses: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      const res = await new TestClient(app).post("/api/v1/auth/login", {
        username: `nobody${String(i)}`,
        password: "x",
      });
      statuses.push(res.statusCode);
    }
    expect(statuses.slice(0, 3)).toEqual([401, 401, 401]);
    expect(statuses.slice(3)).toEqual([429, 429]);
  });

  it("locks the account after five wrong passwords", async () => {
    const { app, clock } = await start({ PITIKA_LOGIN_RATE_LIMIT_PER_MINUTE: "100" });
    await setupAdmin(app, clock);
    const statuses: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      const res = await new TestClient(app).post("/api/v1/auth/login", {
        username: "admin",
        password: "wrong",
      });
      statuses.push(res.statusCode);
    }
    expect(statuses).toEqual([401, 401, 401, 401, 423, 423]);
    const right = await new TestClient(app).post("/api/v1/auth/login", {
      username: "admin",
      password: ADMIN.password,
    });
    expect(right.statusCode).toBe(423);
    clock.advance(16 * 60_000);
    const later = await new TestClient(app).post("/api/v1/auth/login", {
      username: "admin",
      password: ADMIN.password,
    });
    expect(later.statusCode).toBe(200);
  });
});
