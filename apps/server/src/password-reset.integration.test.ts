import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { desc, eq } from "drizzle-orm";
import { totpCode } from "./auth/totp.js";
import { auditLog, users } from "./db/schema.js";
import type { FakeSmtp } from "./test/fake-smtp.js";
import { startFakeSmtp } from "./test/fake-smtp.js";
import { ADMIN, FakeClock, TestClient, testApp } from "./test/helpers.js";

let app: FastifyInstance | undefined;
let smtp: FakeSmtp | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
  await smtp?.close();
  smtp = undefined;
});

const HEAD_EMAIL = "head@example.test";
const NEW_PASSWORD = "Brand-New-Pass-77!";

/** Let the e-mail that is sent after the reply go out. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 10));
}

async function start(options: { mail?: boolean; env?: Record<string, string> } = {}) {
  const clock = new FakeClock();
  smtp = await startFakeSmtp({ mode: "none" });
  app = await testApp({ now: clock.now, ...(options.env ? { env: options.env } : {}) });
  const head = new TestClient(app);
  const setup = await head.post("/api/v1/setup", { ...ADMIN, email: HEAD_EMAIL });
  expect(setup.statusCode, setup.body).toBe(200);
  const enroll = await head.post("/api/v1/auth/mfa/enroll");
  const { secret } = enroll.json<{ secret: string }>();
  const verify = await head.post("/api/v1/auth/mfa/verify", {
    code: totpCode(secret, clock.now()),
  });
  expect(verify.statusCode, verify.body).toBe(200);
  clock.advance(30_000);
  if (options.mail !== false) {
    const saved = await head.put("/api/v1/settings/mail", {
      config: {
        enabled: true,
        host: "127.0.0.1",
        port: smtp.port,
        security: "none",
        from: "pitika@example.test",
        publicUrl: "https://pitika.test:8443/",
      },
    });
    expect(saved.statusCode, saved.body).toBe(200);
  }
  return { app, clock, head, totpSecret: secret };
}

async function createUser(
  admin: TestClient,
  username: string,
  extra: Record<string, unknown> = {},
): Promise<{ id: string; password: string }> {
  const password = `Strong-Pass-42!-${username.length}x`;
  const created = await admin.post("/api/v1/users", {
    username,
    password,
    role: "operator",
    ...extra,
  });
  expect(created.statusCode, created.body).toBe(201);
  return { id: created.json<{ id: string }>().id, password };
}

function tokenFrom(mail: FakeSmtp, index = -1): string {
  const text = mail.messages.at(index)?.text ?? "";
  return decodeURIComponent(/password-reset=([^\s]+)/.exec(text)?.[1] ?? "");
}

function lastAudit(instance: FastifyInstance, action: string) {
  return instance.ctx.db
    .select()
    .from(auditLog)
    .where(eq(auditLog.action, action))
    .orderBy(desc(auditLog.id))
    .get();
}

describe("forgot password (e-mail, local accounts)", () => {
  it("is offered on the sign-in screen only when e-mail is set up", async () => {
    const off = await start({ mail: false });
    const anon = new TestClient(off.app);
    expect((await anon.get("/api/v1/setup/status")).json()).toMatchObject({
      setupComplete: true,
      passwordResetAvailable: false,
    });
    // Asking anyway: the same empty reply, nothing sent.
    const asked = await anon.post("/api/v1/auth/password-reset", { login: HEAD_EMAIL });
    expect(asked.statusCode).toBe(204);
    await settle();
    expect(smtp?.messages).toHaveLength(0);
    expect(lastAudit(off.app, "auth.password_reset.request")?.detail).toMatchObject({
      reason: "mail_off",
    });
  });

  it("replies the same for every account and sends a link only to local, enabled accounts with an e-mail", async () => {
    const { app, head } = await start();
    const mail = smtp as FakeSmtp;
    expect((await new TestClient(app).get("/api/v1/setup/status")).json()).toMatchObject({
      passwordResetAvailable: true,
    });
    const withMail = await createUser(head, "asha", { email: "asha@example.test" });
    await createUser(head, "noemail");
    const disabled = await createUser(head, "gone", { email: "gone@example.test" });
    expect((await head.patch(`/api/v1/users/${disabled.id}`, { disabled: true })).statusCode).toBe(
      200,
    );
    const directory = await createUser(head, "ravi", { email: "ravi@example.test" });
    // An AD/LDAP account: its password lives in the directory.
    app.ctx.db
      .update(users)
      .set({ source: "ldap", passwordHash: "!directory" })
      .where(eq(users.id, directory.id))
      .run();

    const anon = new TestClient(app);
    const replies = [];
    for (const login of ["nobody", "noemail", "gone", "ravi", "ravi@example.test", "asha"]) {
      const response = await anon.post("/api/v1/auth/password-reset", { login });
      replies.push([response.statusCode, response.body]);
    }
    // Identical replies whatever the account: no way to tell which ones exist.
    expect(new Set(replies.map((r) => JSON.stringify(r))).size).toBe(1);
    expect(replies[0]).toEqual([204, ""]);
    await settle();
    expect(mail.messages.map((m) => m.to)).toEqual(["asha@example.test"]);
    expect(mail.messages[0]?.text).toContain("https://pitika.test:8443/?password-reset=");
    expect(mail.messages[0]?.text).toContain("vault master password does not change");

    // The audit log says what happened (without the token).
    const reasons = app.ctx.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "auth.password_reset.request"))
      .all()
      .map((row) => (row.detail as { reason?: string; sent?: boolean } | null) ?? {});
    expect(reasons.map((d) => d.reason ?? (d.sent === true ? "sent" : "?"))).toEqual(
      expect.arrayContaining([
        "no_such_account",
        "no_email",
        "disabled",
        "directory_user",
        "directory_user",
        "sent",
      ]),
    );
    const token = tokenFrom(mail);
    const auditText = JSON.stringify(app.ctx.db.select().from(auditLog).all());
    expect(auditText).not.toContain(token);

    // The superuser can use it too (signs in by e-mail).
    await anon.post("/api/v1/auth/password-reset", { login: HEAD_EMAIL.toUpperCase() });
    await settle();
    expect(mail.messages.at(-1)?.to).toBe(HEAD_EMAIL);
    expect(withMail.id).toBeDefined();
  });

  it("sets a new password once, ends every session, and keeps 2FA and the policy", async () => {
    const { app, head, clock, totpSecret } = await start();
    const mail = smtp as FakeSmtp;
    const asha = await createUser(head, "asha", { email: "asha@example.test" });
    const ashaSession = new TestClient(app);
    expect(
      (
        await ashaSession.post("/api/v1/auth/login", {
          username: "asha",
          password: asha.password,
        })
      ).statusCode,
    ).toBe(200);

    const anon = new TestClient(app);
    await anon.post("/api/v1/auth/password-reset", { login: "asha@example.test" });
    await settle();
    const token = tokenFrom(mail);
    expect(token.length).toBeGreaterThan(20);

    const check = await anon.post("/api/v1/auth/password-reset/check", { token });
    expect(check.statusCode, check.body).toBe(200);
    expect(check.json()).toMatchObject({ username: "asha" });
    expect(Object.keys(check.json<Record<string, unknown>>()).sort()).toEqual([
      "passwordPolicy",
      "username",
    ]);

    // A weak password or the current one is refused, and the link still works afterwards.
    const weak = await anon.post("/api/v1/auth/password-reset/complete", {
      token,
      newPassword: "short",
    });
    expect(weak.statusCode).toBe(400);
    const same = await anon.post("/api/v1/auth/password-reset/complete", {
      token,
      newPassword: asha.password,
    });
    expect(same.json()).toMatchObject({ error: { code: "password_reused" } });

    const done = await anon.post("/api/v1/auth/password-reset/complete", {
      token,
      newPassword: NEW_PASSWORD,
    });
    expect(done.statusCode, done.body).toBe(204);
    // Used up.
    expect(
      (
        await anon.post("/api/v1/auth/password-reset/complete", {
          token,
          newPassword: NEW_PASSWORD,
        })
      ).statusCode,
    ).toBe(400);
    expect((await anon.post("/api/v1/auth/password-reset/check", { token })).statusCode).toBe(400);
    // The open session ended; the old password no longer works, the new one does.
    expect((await ashaSession.get("/api/v1/auth/me")).statusCode).toBe(401);
    const old = await new TestClient(app).post("/api/v1/auth/login", {
      username: "asha",
      password: asha.password,
    });
    expect(old.statusCode).toBe(401);
    const fresh = await new TestClient(app).post("/api/v1/auth/login", {
      username: "asha",
      password: NEW_PASSWORD,
    });
    expect(fresh.statusCode, fresh.body).toBe(200);
    const completed = app.ctx.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "auth.password_reset.complete"))
      .all();
    expect(completed.map((row) => [row.result, row.username])).toEqual(
      expect.arrayContaining([
        ["success", "asha"],
        ["failure", null],
      ]),
    );

    // The superuser's own: their authenticator is kept and still asked for.
    await anon.post("/api/v1/auth/password-reset", { login: HEAD_EMAIL });
    await settle();
    const headToken = tokenFrom(mail);
    expect(
      (
        await anon.post("/api/v1/auth/password-reset/complete", {
          token: headToken,
          newPassword: NEW_PASSWORD,
        })
      ).statusCode,
    ).toBe(204);
    expect((await head.get("/api/v1/auth/me")).statusCode).toBe(401);
    const again = new TestClient(app);
    const step = await again.post("/api/v1/auth/login", {
      username: HEAD_EMAIL,
      password: NEW_PASSWORD,
    });
    expect(step.json()).toMatchObject({ state: "mfa_pending" });
    const mfa = await again.post("/api/v1/auth/mfa", { code: totpCode(totpSecret, clock.now()) });
    expect(mfa.statusCode, mfa.body).toBe(200);
  });

  it("expires links after 30 minutes and a newer link replaces an older one", async () => {
    const { app, head, clock } = await start();
    const mail = smtp as FakeSmtp;
    await createUser(head, "asha", { email: "asha@example.test" });
    const anon = new TestClient(app);
    await anon.post("/api/v1/auth/password-reset", { login: "asha" });
    await settle();
    const first = tokenFrom(mail);
    await anon.post("/api/v1/auth/password-reset", { login: "asha" });
    await settle();
    const second = tokenFrom(mail);
    expect(second).not.toBe(first);
    expect(
      (await anon.post("/api/v1/auth/password-reset/check", { token: first })).statusCode,
    ).toBe(400);
    expect(
      (await anon.post("/api/v1/auth/password-reset/check", { token: second })).statusCode,
    ).toBe(200);
    clock.advance(31 * 60_000);
    expect(
      (
        await anon.post("/api/v1/auth/password-reset/complete", {
          token: second,
          newPassword: NEW_PASSWORD,
        })
      ).statusCode,
    ).toBe(400);
  });

  it("does not accept an authenticator-reset link as a password link, or the other way round", async () => {
    const { app, head } = await start();
    const mail = smtp as FakeSmtp;
    await createUser(head, "asha", { email: "asha@example.test" });
    const anon = new TestClient(app);
    await anon.post("/api/v1/auth/password-reset", { login: "asha" });
    await settle();
    const token = tokenFrom(mail);
    expect((await anon.post("/api/v1/auth/mfa/email-reset/confirm", { token })).statusCode).toBe(
      400,
    );
    // Still a valid password link.
    expect((await anon.post("/api/v1/auth/password-reset/check", { token })).statusCode).toBe(200);
  });

  it("sends at most 3 links an hour per account, and rate-limits per address", async () => {
    const { app, head } = await start({ env: { PITIKA_LOGIN_RATE_LIMIT_PER_MINUTE: "6" } });
    const mail = smtp as FakeSmtp;
    await createUser(head, "asha", { email: "asha@example.test" });
    const anon = new TestClient(app);
    const codes = [];
    for (let i = 0; i < 5; i++) {
      codes.push((await anon.post("/api/v1/auth/password-reset", { login: "asha" })).statusCode);
    }
    // The reply never changes, but only 3 e-mails go out.
    expect(codes).toEqual([204, 204, 204, 204, 204]);
    await settle();
    expect(mail.messages.filter((m) => m.to === "asha@example.test")).toHaveLength(3);
    const denied = app.ctx.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "auth.password_reset.request"))
      .all()
      .filter((row) => row.result === "denied");
    expect(denied).toHaveLength(2);
    expect(denied[0]?.detail).toMatchObject({ reason: "rate_limited" });
    // Per-address limit (shared with nothing else): the 7th request in a minute is refused.
    await anon.post("/api/v1/auth/password-reset", { login: "nobody" });
    const limited = await anon.post("/api/v1/auth/password-reset", { login: "nobody" });
    expect(limited.statusCode).toBe(429);
  });
});
