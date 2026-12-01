import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { MeResponseSchema, UserSchema } from "@pitikaconsole/shared";
import { totpCode } from "./auth/totp.js";
import type { FakeSmtp } from "./test/fake-smtp.js";
import { startFakeSmtp } from "./test/fake-smtp.js";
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
let smtp: FakeSmtp | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
  await smtp?.close();
  smtp = undefined;
});

const HEAD_EMAIL = "head@example.test";

async function start(options: { smtpCa?: string; env?: Record<string, string> } = {}) {
  const clock = new FakeClock();
  app = await testApp({
    now: clock.now,
    ...(options.env ? { env: options.env } : {}),
    ...(options.smtpCa ? { smtpCa: options.smtpCa } : {}),
  });
  return { app, clock };
}

/** Setup with an e-mail: the first admin is the superuser. Returns client + TOTP secret. */
async function setupHead(instance: FastifyInstance, clock: FakeClock) {
  const client = new TestClient(instance);
  const setup = await client.post("/api/v1/setup", { ...ADMIN, email: HEAD_EMAIL });
  expect(setup.statusCode, setup.body).toBe(200);
  const enroll = await client.post("/api/v1/auth/mfa/enroll");
  const { secret } = enroll.json<{ secret: string }>();
  const verify = await client.post("/api/v1/auth/mfa/verify", {
    code: totpCode(secret, clock.now()),
  });
  expect(verify.statusCode, verify.body).toBe(200);
  clock.advance(30_000);
  const recoveryCodes = verify.json<{ recoveryCodes?: string[] }>().recoveryCodes ?? [];
  return { client, totpSecret: secret, recoveryCodes };
}

async function createUser(
  admin: TestClient,
  username: string,
  role: "admin" | "operator" | "viewer",
  extra: Record<string, unknown> = {},
): Promise<{ id: string; password: string }> {
  const password = `Strong-Pass-42!-${username.length}x`;
  const created = await admin.post("/api/v1/users", { username, password, role, ...extra });
  expect(created.statusCode, created.body).toBe(201);
  return { id: created.json<{ id: string }>().id, password };
}

describe("superuser (organisation head)", () => {
  it("is created at setup with an e-mail and can sign in with it", async () => {
    const { app, clock } = await start();
    const { client, totpSecret } = await setupHead(app, clock);
    const me = MeResponseSchema.parse((await client.get("/api/v1/auth/me")).json());
    expect(me.user).toMatchObject({ isSuperuser: true, email: HEAD_EMAIL, role: "admin" });
    expect(me.superuserExists).toBe(true);
    const byEmail = await login(app, "HEAD@example.test", ADMIN.password, clock, totpSecret);
    expect((await byEmail.get("/api/v1/auth/me")).statusCode).toBe(200);
    // Designating another one is refused while one exists.
    const other = await createUser(client, "admin2", "admin");
    const again = await client.post("/api/v1/superuser", {
      userId: other.id,
      email: "a2@example.test",
    });
    expect(again.statusCode).toBe(409);
  });

  it("is protected from other admins and is the only one who makes admins", async () => {
    const { app, clock } = await start();
    const { client: head } = await setupHead(app, clock);
    const me = MeResponseSchema.parse((await head.get("/api/v1/auth/me")).json());
    const second = await createUser(head, "admin2", "admin");
    const admin2 = await login(app, "admin2", second.password, clock);
    await enrollMfa(admin2, clock);
    const headId = me.user.id;
    for (const change of [
      { disabled: true },
      { role: "operator" },
      { resetMfa: true },
      { unlock: true },
    ]) {
      const response = await admin2.patch(`/api/v1/users/${headId}`, change);
      expect(response.statusCode, `${JSON.stringify(change)} ${response.body}`).toBe(403);
    }
    // Only the superuser makes admins (create or promote).
    expect(
      (
        await admin2.post("/api/v1/users", {
          username: "newadmin",
          password: "Strong-Pass-42!-zz",
          role: "admin",
        })
      ).statusCode,
    ).toBe(403);
    const op = await createUser(head, "op1", "operator");
    expect((await admin2.patch(`/api/v1/users/${op.id}`, { role: "admin" })).statusCode).toBe(403);
    // ...and another admin's account.
    expect((await admin2.patch(`/api/v1/users/${headId}`, { disabled: true })).statusCode).toBe(
      403,
    );
    expect((await head.patch(`/api/v1/users/${op.id}`, { role: "admin" })).statusCode).toBe(200);
    expect((await head.patch(`/api/v1/users/${second.id}`, { role: "operator" })).statusCode).toBe(
      200,
    );
    // The superuser cannot demote themself (transfer first).
    expect((await head.patch(`/api/v1/users/${headId}`, { role: "operator" })).statusCode).toBe(
      409,
    );
  });

  it("is designated once on an existing install, then only transferred by the superuser", async () => {
    const { app, clock } = await start();
    const client = new TestClient(app);
    expect((await client.post("/api/v1/setup", ADMIN)).statusCode).toBe(200);
    await enrollMfa(client, clock);
    const me = MeResponseSchema.parse((await client.get("/api/v1/auth/me")).json());
    expect(me.superuserExists).toBe(false);
    const designate = await client.post("/api/v1/superuser", {
      userId: me.user.id,
      email: HEAD_EMAIL,
    });
    expect(designate.statusCode, designate.body).toBe(200);
    expect(UserSchema.parse(designate.json()).isSuperuser).toBe(true);
    const other = await createUser(client, "admin2", "admin");
    const wrong = await client.post("/api/v1/superuser/transfer", {
      userId: other.id,
      email: "new@example.test",
      password: "not my password",
    });
    expect(wrong.statusCode).toBe(401);
    const transfer = await client.post("/api/v1/superuser/transfer", {
      userId: other.id,
      email: "new@example.test",
      password: ADMIN.password,
    });
    expect(transfer.statusCode, transfer.body).toBe(200);
    const after = MeResponseSchema.parse((await client.get("/api/v1/auth/me")).json());
    expect(after.user.isSuperuser).toBe(false);
    const audit = app.ctx.audit.list({ limit: 10, action: "superuser.transfer" }).items;
    expect(audit[0]?.result).toBe("success");
  });
});

describe("password policies", () => {
  it("enforces the login and master policies and flags users after a tightening", async () => {
    const { app, clock } = await start();
    const { client: head } = await setupHead(app, clock);
    const put = await head.put("/api/v1/settings", {
      security: { loginPasswordPolicy: "weak", masterPasswordPolicy: "none" },
    });
    expect(put.statusCode, put.body).toBe(200);
    const weak = await head.post("/api/v1/users", {
      username: "op1",
      password: "abcdefgh",
      role: "operator",
    });
    expect(weak.statusCode, weak.body).toBe(201);
    const opId = weak.json<{ id: string }>().id;
    expect(
      (await head.post("/api/v1/users", { username: "op2", password: "short", role: "operator" }))
        .statusCode,
    ).toBe(400);
    // Tighten: the next sign-in with the old password must change it first.
    await head.put("/api/v1/settings", { security: { loginPasswordPolicy: "strong" } });
    const op = await login(app, "op1", "abcdefgh", clock);
    const me = MeResponseSchema.parse((await op.get("/api/v1/auth/me")).json());
    expect(me.user.passwordChangeRequired).toBe(true);
    expect(me.passwordPolicies).toEqual({ login: "strong", master: "none" });
    const blocked = await op.get("/api/v1/devices");
    expect(blocked.statusCode).toBe(403);
    expect(blocked.json()).toMatchObject({ error: { code: "password_change_required" } });
    const stillWeak = await op.post("/api/v1/me/password", {
      currentPassword: "abcdefgh",
      newPassword: "Abcdefgh1234",
    });
    expect(stillWeak.statusCode).toBe(400);
    const changed = await op.post("/api/v1/me/password", {
      currentPassword: "abcdefgh",
      newPassword: "A-much-Better-pass-77!",
    });
    expect(changed.statusCode, changed.body).toBe(204);
    expect((await op.get("/api/v1/devices")).statusCode).toBe(200);
    // An admin-set password must be replaced by the user.
    await head.patch(`/api/v1/users/${opId}`, { password: "Admin-Set-Pass-2026!" });
    const again = await login(app, "op1", "Admin-Set-Pass-2026!", clock);
    expect(
      MeResponseSchema.parse((await again.get("/api/v1/auth/me")).json()).user
        .passwordChangeRequired,
    ).toBe(true);
  });

  it("asks for a new master password at unlock when it no longer meets the policy", async () => {
    const { app, clock } = await start();
    const { client: head } = await setupHead(app, clock);
    await head.post("/api/v1/vault/lock");
    await head.put("/api/v1/settings", {
      security: { masterPasswordPolicy: "strong" },
    });
    // ADMIN.masterPassword is strong already; use a weak policy check by changing it to weak.
    await head.put("/api/v1/settings", { security: { masterPasswordPolicy: "none" } });
    await head.post("/api/v1/vault/unlock", { masterPassword: ADMIN.masterPassword });
    const change = await head.post("/api/v1/vault/master-password", {
      currentMasterPassword: ADMIN.masterPassword,
      newMasterPassword: "weakmaster",
    });
    expect(change.statusCode, change.body).toBe(200);
    await head.post("/api/v1/vault/lock");
    await head.put("/api/v1/settings", { security: { masterPasswordPolicy: "strong" } });
    const needs = await head.post("/api/v1/vault/unlock", { masterPassword: "weakmaster" });
    expect(needs.statusCode).toBe(409);
    expect(needs.json()).toMatchObject({ error: { code: "master_password_change_required" } });
    const stillWeak = await head.post("/api/v1/vault/unlock", {
      masterPassword: "weakmaster",
      newMasterPassword: "weakmaster2",
    });
    expect(stillWeak.statusCode).toBe(400);
    const ok = await head.post("/api/v1/vault/unlock", {
      masterPassword: "weakmaster",
      newMasterPassword: "A-Strong-Master-Pass-9!",
    });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toMatchObject({ locked: false, access: "active" });
  });
});

describe("per-user vault master passwords", () => {
  it("gives each user their own master password; only the superuser gives or resets access", async () => {
    const { app, clock } = await start();
    const { client: head } = await setupHead(app, clock);
    const second = await createUser(head, "admin2", "admin");
    const admin2 = await login(app, "admin2", second.password, clock);
    await enrollMfa(admin2, clock);
    const op = await createUser(head, "op1", "operator");
    const opClient = await login(app, "op1", op.password, clock);
    // No access yet.
    expect((await opClient.get("/api/v1/vault/status")).json()).toMatchObject({ access: "none" });
    expect(
      (await opClient.post("/api/v1/vault/unlock", { masterPassword: ADMIN.masterPassword }))
        .statusCode,
    ).toBe(403);
    await giveVaultAccess(head, second.id, admin2, "Second own master 2026!");
    // Only the superuser gives shared vault access: an admin, even with an unlocked vault, cannot.
    const byAdmin = await admin2.post(`/api/v1/users/${op.id}/vault-access`);
    expect(byAdmin.statusCode).toBe(403);
    expect(byAdmin.json()).toMatchObject({ error: { code: "superuser_required" } });
    const grant = await head.post(`/api/v1/users/${op.id}/vault-access`);
    expect(grant.statusCode, grant.body).toBe(200);
    const temporary = grant.json<{ temporaryMasterPassword: string }>().temporaryMasterPassword;
    // ...a temporary password alone never unlocks.
    const must = await opClient.post("/api/v1/vault/unlock", { masterPassword: temporary });
    expect(must.statusCode).toBe(409);
    expect(
      (
        await opClient.post("/api/v1/vault/unlock", {
          masterPassword: temporary,
          newMasterPassword: "Operator own master 1!",
        })
      ).statusCode,
    ).toBe(200);
    // A credential saved by another admin opens for the operator (shared org data key).
    const cred = await admin2.post("/api/v1/credentials", {
      label: "router",
      username: "admin",
      secretType: "password",
      secret: "router-secret-1",
    });
    expect(cred.statusCode, cred.body).toBe(201);
    // Re-granting someone who has a personal vault seals the key to it: no new password, taken
    // up at their next unlock with their own one. Re-granting is superuser only.
    expect((await admin2.post(`/api/v1/users/${op.id}/vault-access`)).statusCode).toBe(403);
    expect((await admin2.delete(`/api/v1/users/${op.id}/vault-access`)).statusCode).toBe(403);
    const regrant = await head.post(`/api/v1/users/${op.id}/vault-access`);
    expect(regrant.statusCode).toBe(200);
    expect(regrant.json()).toEqual({ temporaryMasterPassword: null });
    expect((await opClient.get("/api/v1/vault/status")).json()).toMatchObject({
      locked: true,
      access: "pending",
    });
    expect(
      (await opClient.post("/api/v1/vault/unlock", { masterPassword: "Operator own master 1!" }))
        .statusCode,
    ).toBe(200);
    // A forgotten master password is reset with /vault-reset (superuser only).
    expect((await admin2.post(`/api/v1/users/${op.id}/vault-reset`, {})).statusCode).toBe(403);
    const reset = await head.post(`/api/v1/users/${op.id}/vault-reset`, {});
    expect(reset.statusCode, reset.body).toBe(200);
    const resetTemp = reset.json<{ temporaryMasterPassword: string }>().temporaryMasterPassword;
    expect(reset.json()).toMatchObject({ personalRemoved: 0, shared: "kept" });
    // The reset locked the operator's session; the old own password no longer works.
    expect((await opClient.get("/api/v1/vault/status")).json()).toMatchObject({
      locked: true,
      access: "must_change",
    });
    expect(
      (await opClient.post("/api/v1/vault/unlock", { masterPassword: "Operator own master 1!" }))
        .statusCode,
    ).toBe(401);
    expect(
      (await opClient.post("/api/v1/vault/unlock", { masterPassword: resetTemp })).statusCode,
    ).toBe(409);
    expect((await head.delete(`/api/v1/users/${op.id}/vault-access`)).statusCode).toBe(204);
    expect((await opClient.get("/api/v1/vault/status")).json()).toMatchObject({ access: "none" });
    const actions = app.ctx.audit
      .list({ limit: 100 })
      .items.map((e) => e.action)
      .filter((a) => a.startsWith("vault."));
    expect(actions).toEqual(
      expect.arrayContaining([
        "vault.access.grant",
        "vault.access.reset",
        "vault.reset",
        "vault.access.revoke",
      ]),
    );
    // No secret ever lands in the audit log.
    const all = JSON.stringify(app.ctx.audit.list({ limit: 500 }).items);
    expect(all).not.toContain(temporary);
    expect(all).not.toContain(resetTemp);
    expect(all).not.toContain("Operator own master 1!");
  });

  it("locks per session on sign-out and keeps other sessions unlocked", async () => {
    const { app, clock } = await start();
    const { client: head, totpSecret } = await setupHead(app, clock);
    const other = await login(app, ADMIN.username, ADMIN.password, clock, totpSecret);
    expect((await other.get("/api/v1/vault/status")).json()).toMatchObject({ locked: true });
    expect(
      (await other.post("/api/v1/vault/unlock", { masterPassword: ADMIN.masterPassword }))
        .statusCode,
    ).toBe(200);
    await other.post("/api/v1/auth/logout");
    expect(app.ctx.vault.unlockedSessionCount()).toBe(1);
    expect((await head.get("/api/v1/vault/status")).json()).toMatchObject({ locked: false });
  });
});

describe("authenticator recovery", () => {
  it("issues 10 recovery codes once, accepts each once, and regenerates with re-auth", async () => {
    const { app, clock } = await start();
    const { client: head, totpSecret, recoveryCodes } = await setupHead(app, clock);
    expect(recoveryCodes).toHaveLength(10);
    expect(new Set(recoveryCodes).size).toBe(10);
    // Hashed at rest.
    const rows = JSON.stringify(
      (
        app.ctx.db as unknown as { $client: { prepare: (s: string) => { all: () => unknown[] } } }
      ).$client
        .prepare("SELECT * FROM mfa_recovery_codes")
        .all(),
    );
    expect(rows).not.toContain(recoveryCodes[0]?.replace(/-/g, ""));

    const signIn = async (body: Record<string, unknown>) => {
      const c = new TestClient(app);
      const step1 = await c.post("/api/v1/auth/login", {
        username: ADMIN.username,
        password: ADMIN.password,
      });
      expect(step1.json()).toMatchObject({ state: "mfa_pending" });
      const options = await c.get("/api/v1/auth/mfa/options");
      expect(options.json()).toMatchObject({ recoveryCodesAvailable: true });
      return { c, response: await c.post("/api/v1/auth/mfa", body) };
    };
    const first = await signIn({ recoveryCode: recoveryCodes[0]?.toLowerCase() });
    expect(first.response.statusCode, first.response.body).toBe(200);
    const reuse = await signIn({ recoveryCode: recoveryCodes[0] });
    expect(reuse.response.statusCode).toBe(401);
    expect((await head.get("/api/v1/me/recovery-codes")).json()).toMatchObject({ remaining: 9 });

    expect(
      (
        await head.post("/api/v1/me/recovery-codes", {
          password: "wrong",
          code: totpCode(totpSecret, clock.now()),
        })
      ).statusCode,
    ).toBe(401);
    const regen = await head.post("/api/v1/me/recovery-codes", {
      password: ADMIN.password,
      recoveryCode: recoveryCodes[1],
    });
    expect(regen.statusCode, regen.body).toBe(200);
    const fresh = regen.json<{ codes: string[] }>().codes;
    expect(fresh).toHaveLength(10);
    expect((await signIn({ recoveryCode: recoveryCodes[2] })).response.statusCode).toBe(401);

    // Lost the phone: a recovery code that also resets the authenticator.
    const lost = await signIn({ recoveryCode: fresh[0], resetAuthenticator: true });
    expect(lost.response.statusCode, lost.response.body).toBe(200);
    expect(lost.response.json()).toMatchObject({ state: "mfa_enrollment_required" });
    const secret = await enrollMfa(lost.c, clock);
    expect(secret).not.toBe(totpSecret);
  });

  it("replaces the authenticator only after proving the current one", async () => {
    const { app, clock } = await start();
    const { client: head, totpSecret } = await setupHead(app, clock);
    expect((await head.post("/api/v1/auth/mfa/enroll")).statusCode).toBe(409);
    expect(
      (await head.post("/api/v1/me/mfa/replace", { password: ADMIN.password, code: "000000" }))
        .statusCode,
    ).toBe(401);
    const replaced = await head.post("/api/v1/me/mfa/replace", {
      password: ADMIN.password,
      code: totpCode(totpSecret, clock.now()),
    });
    expect(replaced.statusCode, replaced.body).toBe(200);
    expect(replaced.json()).toMatchObject({ state: "mfa_enrollment_required" });
    clock.advance(30_000);
    const secret = await enrollMfa(head, clock);
    expect(secret).not.toBe(totpSecret);
    expect((await head.get("/api/v1/me/recovery-codes")).json()).toMatchObject({ remaining: 10 });
  });

  it("lets admins reset an operator's 2FA (the user re-enrols), never the superuser's", async () => {
    const { app, clock } = await start({ env: { PITIKA_REQUIRE_MFA_FOR_ALL: "true" } });
    const { client: head } = await setupHead(app, clock);
    const op = await createUser(head, "op1", "operator");
    const opClient = new TestClient(app);
    await opClient.post("/api/v1/auth/login", { username: "op1", password: op.password });
    await enrollMfa(opClient, clock);
    const reset = await head.patch(`/api/v1/users/${op.id}`, { resetMfa: true });
    expect(reset.statusCode).toBe(200);
    const again = new TestClient(app);
    const step = await again.post("/api/v1/auth/login", { username: "op1", password: op.password });
    expect(step.json()).toMatchObject({ state: "mfa_enrollment_required" });
  });

  it("e-mails a single-use reset link when SMTP is set up, with a rate limit", async () => {
    smtp = await startFakeSmtp({ mode: "starttls", username: "mailer", password: "smtp-pw" });
    const { app, clock } = await start({ smtpCa: smtp.certPem });
    const { client: head } = await setupHead(app, clock);
    // Without mail settings the option is not offered.
    const probe = new TestClient(app);
    await probe.post("/api/v1/auth/login", { username: ADMIN.username, password: ADMIN.password });
    expect((await probe.get("/api/v1/auth/mfa/options")).json()).toMatchObject({
      emailResetAvailable: false,
    });
    expect((await probe.post("/api/v1/auth/mfa/email-reset")).statusCode).toBe(409);

    const config = {
      enabled: true,
      host: "127.0.0.1",
      port: smtp.port,
      security: "starttls",
      username: "mailer",
      from: "pitika@example.test",
      publicUrl: "https://192.168.1.129:8443",
    };
    const test = await head.post("/api/v1/settings/mail/test", {
      to: HEAD_EMAIL,
      config,
      password: "smtp-pw",
    });
    expect(test.json(), test.body).toMatchObject({ ok: true });
    const saved = await head.put("/api/v1/settings/mail", { config, password: "smtp-pw" });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json()).toMatchObject({ passwordSet: true });
    expect(JSON.stringify(saved.json())).not.toContain("smtp-pw");

    expect((await probe.get("/api/v1/auth/mfa/options")).json()).toMatchObject({
      emailResetAvailable: true,
    });
    expect((await probe.post("/api/v1/auth/mfa/email-reset")).statusCode).toBe(204);
    const mail = smtp.messages.at(-1);
    expect(mail?.to).toBe(HEAD_EMAIL);
    const token = /mfa-reset=([A-Za-z0-9_%-]+)/.exec(mail?.text ?? "")?.[1];
    expect(token).toBeDefined();
    expect(mail?.text).toContain("https://192.168.1.129:8443/?mfa-reset=");
    const anon = new TestClient(app);
    expect(
      (
        await anon.post("/api/v1/auth/mfa/email-reset/confirm", {
          token: decodeURIComponent(token ?? ""),
        })
      ).statusCode,
    ).toBe(204);
    expect(
      (
        await anon.post("/api/v1/auth/mfa/email-reset/confirm", {
          token: decodeURIComponent(token ?? ""),
        })
      ).statusCode,
    ).toBe(400);
    // All sessions ended; the next sign-in enrols a new authenticator.
    expect((await head.get("/api/v1/auth/me")).statusCode).toBe(401);
    const next = new TestClient(app);
    const step = await next.post("/api/v1/auth/login", {
      username: ADMIN.username,
      password: ADMIN.password,
    });
    expect(step.json()).toMatchObject({ state: "mfa_enrollment_required" });
    await enrollMfa(next, clock);

    // Rate limit: at most 3 an hour.
    const again = new TestClient(app);
    await again.post("/api/v1/auth/login", { username: ADMIN.username, password: ADMIN.password });
    for (let i = 0; i < 2; i++) {
      expect((await again.post("/api/v1/auth/mfa/email-reset")).statusCode).toBe(204);
    }
    expect((await again.post("/api/v1/auth/mfa/email-reset")).statusCode).toBe(429);
  });

  it("expires reset links", async () => {
    smtp = await startFakeSmtp({ mode: "none" });
    const { app, clock } = await start();
    const { client: head } = await setupHead(app, clock);
    await head.put("/api/v1/settings/mail", {
      config: {
        enabled: true,
        host: "127.0.0.1",
        port: smtp.port,
        security: "none",
        from: "pitika@example.test",
        publicUrl: "https://pitika.test",
      },
    });
    const c = new TestClient(app);
    await c.post("/api/v1/auth/login", { username: ADMIN.username, password: ADMIN.password });
    expect((await c.post("/api/v1/auth/mfa/email-reset")).statusCode).toBe(204);
    const token = decodeURIComponent(
      /mfa-reset=([^\s]+)/.exec(smtp.messages[0]?.text ?? "")?.[1] ?? "",
    );
    clock.advance(16 * 60_000);
    expect((await c.post("/api/v1/auth/mfa/email-reset/confirm", { token })).statusCode).toBe(400);
  });
});
