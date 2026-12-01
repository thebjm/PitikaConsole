import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { LdapSettingsResponseSchema, LdapTestResultSchema } from "@pitikaconsole/shared";
import type { Connection } from "@pitikaconsole/shared";
import { ADMIN, FakeClock, setupAdmin, testApp, TestClient } from "../test/helpers.js";
import { escapeFilterValue, resolveRole } from "./ldap.js";
import type {
  LdapClientFactory,
  LdapClientFactoryOptions,
  LdapClientLike,
  LdapEntry,
} from "./ldap.js";
import { totpCode } from "./totp.js";

// A fake directory behind the ldapts-shaped client interface. It records every call so tests can
// check what PitikaConsole sends (escaping, StartTLS, which DN binds).

interface FakeUser {
  dn: string;
  password: string;
  attrs: Record<string, string | string[]>;
}

class FakeDirectory {
  users: FakeUser[] = [];
  service = { dn: "CN=svc-pitika,OU=Service,DC=corp,DC=local", password: "svc-secret" };
  /** groupDn → member DNs (nested membership via the in-chain rule). */
  nested = new Map<string, string[]>();
  calls: string[] = [];
  options: LdapClientFactoryOptions[] = [];
  down = false;

  factory: LdapClientFactory = (options) => {
    this.options.push(options);
    return this.client();
  };

  private client(): LdapClientLike {
    let bound: string | null = null;
    return {
      bind: async (dn, password) => {
        await Promise.resolve();
        this.calls.push(`bind ${dn}`);
        if (this.down) throw new Error("connect ECONNREFUSED 10.0.0.10:636");
        if (dn === this.service.dn && password === this.service.password) {
          bound = dn;
          return;
        }
        const user = this.users.find((u) => u.dn === dn);
        if (user !== undefined && user.password === password) {
          const uac = Number(user.attrs.userAccountControl ?? 0);
          if (uac & 2)
            throw Object.assign(new Error("80090308: LdapErr: DSID, data 533"), { code: 49 });
          bound = dn;
          return;
        }
        throw Object.assign(new Error("80090308: LdapErr: DSID-0C09042A, data 52e"), { code: 49 });
      },
      startTLS: async () => {
        await Promise.resolve();
        this.calls.push("starttls");
      },
      search: async (base, options) => {
        await Promise.resolve();
        this.calls.push(`search ${base} ${options.filter}`);
        if (bound === null) throw new Error("Operations error: bind first");
        if (options.scope === "base" && options.filter === "(objectClass=*)") {
          return { searchEntries: [{ dn: base }] };
        }
        const chain = /^\(memberOf:1\.2\.840\.113556\.1\.4\.1941:=(.*)\)$/.exec(options.filter);
        if (chain?.[1] !== undefined) {
          const members = this.nested.get(chain[1]) ?? [];
          return { searchEntries: members.includes(base) ? [{ dn: base }] : [] };
        }
        const wanted = /sAMAccountName=([^)]*)\)/.exec(options.filter)?.[1] ?? "";
        const matches: LdapEntry[] = this.users
          .filter(
            (u) =>
              String(u.attrs.sAMAccountName).toLowerCase() === wanted.toLowerCase() ||
              String(u.attrs.userPrincipalName).toLowerCase() === wanted.toLowerCase(),
          )
          .map((u) => ({ dn: u.dn, ...u.attrs }));
        return { searchEntries: matches };
      },
      unbind: async () => {
        await Promise.resolve();
        bound = null;
      },
    };
  }
}

const AD_CONFIG = {
  enabled: true,
  preset: "ad" as const,
  url: "ldaps://dc1.corp.local:636",
  bindDn: "CN=svc-pitika,OU=Service,DC=corp,DC=local",
  userBaseDn: "DC=corp,DC=local",
  groupMappings: [
    { group: "CN=Pitika Admins,OU=Groups,DC=corp,DC=local", role: "admin" as const },
    { group: "Pitika Operators", role: "operator" as const },
  ],
  matchMode: "highest" as const,
  noMatchRole: "deny" as const,
};

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function setup(): Promise<{
  app: FastifyInstance;
  admin: TestClient;
  dir: FakeDirectory;
  clock: FakeClock;
}> {
  const dir = new FakeDirectory();
  dir.users.push(
    {
      dn: "CN=Asha Das,OU=Staff,DC=corp,DC=local",
      password: "Asha-AD-pass-1",
      attrs: {
        sAMAccountName: "asha",
        userPrincipalName: "asha@corp.local",
        memberOf: ["CN=Pitika Operators,OU=Groups,DC=corp,DC=local"],
        userAccountControl: "512",
      },
    },
    {
      dn: "CN=Ravi Kumar,OU=Staff,DC=corp,DC=local",
      password: "Ravi-AD-pass-1",
      attrs: {
        sAMAccountName: "ravi",
        memberOf: ["CN=IT,OU=Groups,DC=corp,DC=local"],
        userAccountControl: "512",
      },
    },
    {
      dn: "CN=Old User,OU=Staff,DC=corp,DC=local",
      password: "Old-AD-pass-1",
      attrs: {
        sAMAccountName: "olduser",
        memberOf: ["CN=Pitika Operators,OU=Groups,DC=corp,DC=local"],
        userAccountControl: "514",
      },
    },
  );
  // Ravi is an admin only through IT ⊂ Pitika Admins.
  dir.nested.set("CN=Pitika Admins,OU=Groups,DC=corp,DC=local", [
    "CN=Ravi Kumar,OU=Staff,DC=corp,DC=local",
  ]);
  const clock = new FakeClock();
  const app = await testApp({ now: clock.now, ldapClientFactory: dir.factory });
  apps.push(app);
  const { client } = await setupAdmin(app, clock);
  const saved = await client.put("/api/v1/settings/ldap", {
    config: AD_CONFIG,
    bindPassword: dir.service.password,
  });
  expect(saved.statusCode).toBe(200);
  return { app, admin: client, dir, clock };
}

describe("LDAP helpers", () => {
  it("escapes filter values (RFC 4515)", () => {
    expect(escapeFilterValue("a*)(uid=*")).toBe("a\\2a\\29\\28uid=\\2a");
    expect(escapeFilterValue("back\\slash\0")).toBe("back\\5cslash\\00");
  });

  it("resolves roles by first or highest match, with a default or deny", () => {
    const mappings = [
      { group: "ops", role: "operator" as const },
      { group: "admins", role: "admin" as const },
    ];
    const both = () => true;
    expect(
      resolveRole({ groupMappings: mappings, matchMode: "first", noMatchRole: "deny" }, both).role,
    ).toBe("operator");
    expect(
      resolveRole({ groupMappings: mappings, matchMode: "highest", noMatchRole: "deny" }, both)
        .role,
    ).toBe("admin");
    expect(
      resolveRole(
        { groupMappings: mappings, matchMode: "highest", noMatchRole: "deny" },
        () => false,
      ).role,
    ).toBeNull();
    expect(
      resolveRole(
        { groupMappings: mappings, matchMode: "highest", noMatchRole: "viewer" },
        () => false,
      ).role,
    ).toBe("viewer");
  });
});

describe("AD / LDAP sign-in", () => {
  it("never returns the bind password and keeps it sealed", async () => {
    const { app, admin } = await setup();
    const response = await admin.get("/api/v1/settings/ldap");
    const body = LdapSettingsResponseSchema.parse(response.json());
    expect(body.bindPasswordSet).toBe(true);
    expect(response.body).not.toContain("svc-secret");
    const audit = JSON.stringify(app.ctx.audit.list({ limit: 50, action: "settings.ldap.*" }));
    expect(audit).not.toContain("svc-secret");
    expect(audit).toContain("bindPassword");
  });

  it("provisions a user on first sign-in, maps the role and keeps 2FA rules", async () => {
    const { app, dir } = await setup();
    const client = new TestClient(app);
    const login = await client.post("/api/v1/auth/login", {
      username: "asha@corp.local",
      password: "Asha-AD-pass-1",
    });
    expect(login.statusCode).toBe(200);
    // Not on loopback-only MFA-for-all, operators can skip TOTP: authenticated straight away.
    expect(login.json()).toMatchObject({ state: "authenticated" });
    const user = app.ctx.auth.findUserByName("asha");
    expect(user).toMatchObject({ source: "ldap", role: "operator", passwordHash: "!directory" });
    expect(user?.externalDn).toBe("CN=Asha Das,OU=Staff,DC=corp,DC=local");
    // Filter value was escaped, the service account searched, the user's own DN bound.
    expect(dir.calls).toContain("bind CN=Asha Das,OU=Staff,DC=corp,DC=local");
    // Audit says it came from the directory.
    const entry = app.ctx.audit.list({ limit: 5, action: "login" }).items[0];
    expect(entry?.detail).toMatchObject({ via: "ldap", role: "operator" });
  });

  it("gives nested-group admins the admin role and requires TOTP enrolment", async () => {
    const { app } = await setup();
    const client = new TestClient(app);
    const login = await client.post("/api/v1/auth/login", {
      username: "ravi",
      password: "Ravi-AD-pass-1",
    });
    expect(login.statusCode).toBe(200);
    expect(login.json()).toMatchObject({ state: "mfa_enrollment_required" });
    expect(app.ctx.auth.findUserByName("ravi")?.role).toBe("admin");
  });

  it("re-syncs the role at every sign-in", async () => {
    const { app, dir } = await setup();
    await new TestClient(app).post("/api/v1/auth/login", {
      username: "asha",
      password: "Asha-AD-pass-1",
    });
    expect(app.ctx.auth.findUserByName("asha")?.role).toBe("operator");
    const asha = dir.users[0];
    if (asha === undefined) throw new Error("fixture");
    asha.attrs.memberOf = ["CN=Pitika Admins,OU=Groups,DC=corp,DC=local"];
    await new TestClient(app).post("/api/v1/auth/login", {
      username: "asha",
      password: "Asha-AD-pass-1",
    });
    expect(app.ctx.auth.findUserByName("asha")?.role).toBe("admin");
  });

  it("refuses wrong passwords, disabled accounts and unmapped users", async () => {
    const { app } = await setup();
    const wrong = await new TestClient(app).post("/api/v1/auth/login", {
      username: "asha",
      password: "nope-nope-nope",
    });
    expect(wrong.statusCode).toBe(401);
    const disabled = await new TestClient(app).post("/api/v1/auth/login", {
      username: "olduser",
      password: "Old-AD-pass-1",
    });
    expect(disabled.statusCode).toBe(403);
    expect(disabled.json()).toMatchObject({ error: { code: "account_disabled" } });
    // Ravi without the nested group, and deny as the default.
    const { app: app2, dir: dir2, admin: admin2 } = await setup();
    dir2.nested.clear();
    const unmapped = await new TestClient(app2).post("/api/v1/auth/login", {
      username: "ravi",
      password: "Ravi-AD-pass-1",
    });
    expect(unmapped.statusCode).toBe(403);
    expect(unmapped.json()).toMatchObject({ error: { code: "no_role" } });
    expect(app2.ctx.auth.findUserByName("ravi")).toBeUndefined();
    // Default role instead of deny.
    await admin2.put("/api/v1/settings/ldap", { config: { noMatchRole: "viewer" } });
    const viewer = await new TestClient(app2).post("/api/v1/auth/login", {
      username: "ravi",
      password: "Ravi-AD-pass-1",
    });
    expect(viewer.statusCode).toBe(200);
    expect(app2.ctx.auth.findUserByName("ravi")?.role).toBe("viewer");
  });

  it("refuses an LDAP user disabled in PitikaConsole", async () => {
    const { app, admin } = await setup();
    await new TestClient(app).post("/api/v1/auth/login", {
      username: "asha",
      password: "Asha-AD-pass-1",
    });
    const id = app.ctx.auth.findUserByName("asha")?.id ?? "";
    expect((await admin.patch(`/api/v1/users/${id}`, { disabled: true })).statusCode).toBe(200);
    const again = await new TestClient(app).post("/api/v1/auth/login", {
      username: "asha",
      password: "Asha-AD-pass-1",
    });
    expect(again.statusCode).toBe(403);
  });

  it("keeps local accounts working when the directory is down", async () => {
    const { app, dir } = await setup();
    dir.down = true;
    const local = new TestClient(app);
    const response = await local.post("/api/v1/auth/login", {
      username: ADMIN.username,
      password: ADMIN.password,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ state: "mfa_pending" });
    expect(dir.calls.filter((c) => c.includes(ADMIN.username))).toEqual([]);
    const ldap = await new TestClient(app).post("/api/v1/auth/login", {
      username: "asha",
      password: "Asha-AD-pass-1",
    });
    expect(ldap.statusCode).toBe(503);
    expect(ldap.json()).toMatchObject({ error: { code: "directory_unavailable" } });
  });

  it("never lets the directory take over a local username", async () => {
    const { app, dir } = await setup();
    dir.users.push({
      dn: "CN=Admin Impostor,OU=Staff,DC=corp,DC=local",
      password: "Impostor-pass-1",
      attrs: {
        sAMAccountName: ADMIN.username,
        memberOf: ["CN=Pitika Admins,OU=Groups,DC=corp,DC=local"],
      },
    });
    const response = await new TestClient(app).post("/api/v1/auth/login", {
      username: ADMIN.username,
      password: "Impostor-pass-1",
    });
    expect(response.statusCode).toBe(401);
  });

  it("protects the last local admin and directory users' passwords", async () => {
    const { app, admin, clock } = await setup();
    // Ravi signs in as an (LDAP) admin and enrols TOTP.
    const ravi = new TestClient(app);
    await ravi.post("/api/v1/auth/login", { username: "ravi", password: "Ravi-AD-pass-1" });
    const enroll = await ravi.post("/api/v1/auth/mfa/enroll");
    const { secret } = enroll.json<{ secret: string }>();
    await ravi.post("/api/v1/auth/mfa/verify", { code: totpCode(secret, clock.now()) });
    clock.advance(30_000);
    const localAdmin = app.ctx.auth.findUserByName(ADMIN.username)?.id ?? "";
    // Ravi (LDAP admin) cannot disable the only local admin.
    const blocked = await ravi.patch(`/api/v1/users/${localAdmin}`, { disabled: true });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json()).toMatchObject({ error: { code: "last_local_admin" } });
    // Setting a local password on a directory user is refused.
    const raviId = app.ctx.auth.findUserByName("ravi")?.id ?? "";
    const pw = await admin.patch(`/api/v1/users/${raviId}`, { password: "Some-Local-Pass-99!" });
    expect(pw.statusCode).toBe(400);
    expect(pw.json()).toMatchObject({ error: { code: "directory_user" } });
    const list = await admin.get("/api/v1/users");
    expect(list.json<{ items: { username: string; source?: string }[] }>().items).toContainEqual(
      expect.objectContaining({ username: "ravi", source: "ldap" }),
    );
  });

  it("deletes a directory user locally; they come back as a new account at their next sign-in", async () => {
    const { app, admin, clock } = await setup();
    const asha = "Asha-AD-pass-1";
    const first = new TestClient(app);
    expect(
      (await first.post("/api/v1/auth/login", { username: "asha", password: asha })).statusCode,
    ).toBe(200);
    const oldId = app.ctx.auth.findUserByName("asha")?.id ?? "";
    // An LDAP admin still cannot delete the only local admin.
    const ravi = new TestClient(app);
    await ravi.post("/api/v1/auth/login", { username: "ravi", password: "Ravi-AD-pass-1" });
    const enroll = await ravi.post("/api/v1/auth/mfa/enroll");
    const { secret } = enroll.json<{ secret: string }>();
    await ravi.post("/api/v1/auth/mfa/verify", { code: totpCode(secret, clock.now()) });
    clock.advance(30_000);
    const localAdmin = app.ctx.auth.findUserByName(ADMIN.username)?.id ?? "";
    const blocked = await ravi.delete(`/api/v1/users/${localAdmin}`);
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json()).toMatchObject({ error: { code: "last_local_admin" } });

    expect((await admin.delete(`/api/v1/users/${oldId}`)).statusCode).toBe(204);
    expect(app.ctx.auth.findUserByName("asha")).toBeUndefined();
    expect((await first.get("/api/v1/auth/me")).statusCode).toBe(401);
    const entry = app.ctx.audit.list({ limit: 5, action: "user.delete" }).items[0];
    expect(entry?.detail).toMatchObject({ username: "asha", source: "ldap" });
    // The directory still maps her group, so signing in again creates a fresh account.
    const again = new TestClient(app);
    expect(
      (await again.post("/api/v1/auth/login", { username: "asha", password: asha })).statusCode,
    ).toBe(200);
    const recreated = app.ctx.auth.findUserByName("asha");
    expect(recreated?.source).toBe("ldap");
    expect(recreated?.id).not.toBe(oldId);
  });

  it("does not try the directory with an empty password", async () => {
    const { app, dir } = await setup();
    dir.calls = [];
    const result = await app.ctx.directory.authenticate("asha", "");
    expect(result).toMatchObject({ ok: false, reason: "invalid" });
    expect(dir.calls).toEqual([]);
  });

  it("uses StartTLS and certificate options as configured", async () => {
    const { admin, dir } = await setup();
    await admin.put("/api/v1/settings/ldap", {
      config: {
        url: "ldap://dc1.corp.local:389",
        startTls: true,
        verifyCertificate: false,
        caCertificate: "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n",
      },
    });
    dir.calls = [];
    dir.options = [];
    const test = await admin.post("/api/v1/settings/ldap/test", {});
    const result = LdapTestResultSchema.parse(test.json());
    expect(result.ok).toBe(true);
    expect(dir.calls[0]).toBe("starttls");
    expect(dir.options[0]?.tlsOptions).toMatchObject({
      rejectUnauthorized: false,
      servername: "dc1.corp.local",
    });
    expect(dir.options[0]?.timeout).toBe(10_000);
    // ldaps:// together with StartTLS is refused.
    const both = await admin.put("/api/v1/settings/ldap", {
      config: { url: "ldaps://dc1.corp.local:636", startTls: true },
    });
    expect(both.statusCode).toBe(400);
  });

  it("tests a user login without creating the user", async () => {
    const { app, admin } = await setup();
    const response = await admin.post("/api/v1/settings/ldap/test-user", {
      username: "ravi",
      password: "Ravi-AD-pass-1",
    });
    const result = LdapTestResultSchema.parse(response.json());
    expect(result).toMatchObject({
      ok: true,
      user: {
        username: "ravi",
        role: "admin",
        matchedGroup: "CN=Pitika Admins,OU=Groups,DC=corp,DC=local",
      },
    });
    expect(result.steps.map((s) => s.step)).toEqual([
      "Connect",
      "Service bind",
      "Find user",
      "Groups",
      "User bind",
    ]);
    expect(app.ctx.auth.findUserByName("ravi")).toBeUndefined();
    const failed = LdapTestResultSchema.parse(
      (
        await admin.post("/api/v1/settings/ldap/test-user", {
          username: "ravi",
          password: "wrong-wrong",
        })
      ).json(),
    );
    expect(failed.ok).toBe(false);
  });

  it("is admin-only", async () => {
    const { app } = await setup();
    const anonymous = await app.inject({ method: "GET", url: "/api/v1/settings/ldap" });
    expect(anonymous.statusCode).toBe(401);
  });

  it("applies the lockout to directory users too", async () => {
    const { app } = await setup();
    await new TestClient(app).post("/api/v1/auth/login", {
      username: "asha",
      password: "Asha-AD-pass-1",
    });
    for (let i = 0; i < 5; i++) {
      await new TestClient(app).post("/api/v1/auth/login", {
        username: "asha",
        password: "bad-bad",
      });
    }
    const locked = await new TestClient(app).post("/api/v1/auth/login", {
      username: "asha",
      password: "Asha-AD-pass-1",
    });
    expect(locked.statusCode).toBe(423);
  });

  it("follows the 2FA policy, and lets a directory user turn 2FA off with their AD password", async () => {
    const { app, admin, clock } = await setup();
    // The 2FA policy is the superuser's: make the first admin the superuser.
    const me = (await admin.get("/api/v1/auth/me")).json<{ user: { id: string } }>();
    const designate = await admin.post("/api/v1/superuser", {
      userId: me.user.id,
      email: "head@example.test",
    });
    expect(designate.statusCode, designate.body).toBe(200);
    const asha = new TestClient(app);
    const first = await asha.post("/api/v1/auth/login", {
      username: "asha",
      password: "Asha-AD-pass-1",
    });
    expect(first.json()).toMatchObject({ state: "authenticated" });
    const enroll = await asha.post("/api/v1/auth/mfa/enroll");
    const { secret } = enroll.json<{ secret: string }>();
    expect(
      (await asha.post("/api/v1/auth/mfa/verify", { code: totpCode(secret, clock.now()) }))
        .statusCode,
    ).toBe(200);
    clock.advance(30_000);
    const wrong = await asha.post("/api/v1/me/mfa/disable", {
      password: "not-her-password",
      code: totpCode(secret, clock.now()),
    });
    expect(wrong.statusCode).toBe(401);
    const off = await asha.post("/api/v1/me/mfa/disable", {
      password: "Asha-AD-pass-1",
      code: totpCode(secret, clock.now()),
    });
    expect(off.statusCode, off.body).toBe(200);
    clock.advance(30_000);
    // Now the superuser requires 2FA for her: forced enrolment at the next sign-in.
    const ashaId = app.ctx.auth.findUserByName("asha")?.id ?? "";
    const saved = await admin.put("/api/v1/settings/mfa-policy", {
      mode: "custom",
      defaultRequirement: "optional",
      roles: {},
      groups: [],
      users: [{ userId: ashaId, requirement: "required" }],
    });
    expect(saved.statusCode, saved.body).toBe(200);
    const again = await new TestClient(app).post("/api/v1/auth/login", {
      username: "asha",
      password: "Asha-AD-pass-1",
    });
    expect(again.json()).toMatchObject({ state: "mfa_enrollment_required" });
  });
  it("2FA off: a directory user with an authenticator goes straight in", async () => {
    const { app, admin, clock } = await setup();
    const me = (await admin.get("/api/v1/auth/me")).json<{ user: { id: string } }>();
    const designate = await admin.post("/api/v1/superuser", {
      userId: me.user.id,
      email: "head@example.test",
    });
    expect(designate.statusCode, designate.body).toBe(200);
    const asha = new TestClient(app);
    await asha.post("/api/v1/auth/login", { username: "asha", password: "Asha-AD-pass-1" });
    const enroll = await asha.post("/api/v1/auth/mfa/enroll");
    const { secret } = enroll.json<{ secret: string }>();
    expect(
      (await asha.post("/api/v1/auth/mfa/verify", { code: totpCode(secret, clock.now()) }))
        .statusCode,
    ).toBe(200);
    clock.advance(30_000);
    const pending = await new TestClient(app).post("/api/v1/auth/login", {
      username: "asha",
      password: "Asha-AD-pass-1",
    });
    expect(pending.json()).toMatchObject({ state: "mfa_pending" });
    const saved = await admin.put("/api/v1/settings/mfa-policy", {
      mode: "off",
      defaultRequirement: "required",
      roles: {},
      groups: [],
      users: [],
    });
    expect(saved.statusCode, saved.body).toBe(200);
    const off = await new TestClient(app).post("/api/v1/auth/login", {
      username: "asha",
      password: "Asha-AD-pass-1",
    });
    expect(off.json()).toMatchObject({ state: "authenticated" });
  });
});

describe('AD pass-through for "Sign in with: AD password" (fake directory)', () => {
  it("keeps the AD password in memory only for that session and formats it per connection", async () => {
    const { app, admin } = await setup();
    const created = await admin.post("/api/v1/devices", {
      name: "win-1",
      host: "192.0.2.20",
      osType: "windows",
      connections: [
        { protocol: "rdp", port: 3389, signIn: "ad", adUsernameFormat: "down_level" },
        {
          protocol: "ssh",
          port: 22,
          signIn: "ad",
          adUsernameFormat: "upn",
          adDomain: "corp.local",
        },
      ],
    });
    expect(created.statusCode, created.body).toBe(201);
    const connections = created.json<{ connections: Connection[] }>().connections;
    const asha = new TestClient(app);
    expect(
      (await asha.post("/api/v1/auth/login", { username: "asha", password: "Asha-AD-pass-1" }))
        .statusCode,
    ).toBe(200);
    expect(app.ctx.signin.sizeForTests().passthrough).toBe(1);
    const user = app.ctx.auth.findUserByName("asha");
    if (user === undefined) throw new Error("asha");
    const sessionId =
      [
        ...(app.ctx.signin as unknown as { passthrough: Map<string, unknown> }).passthrough.keys(),
      ][0] ?? "";
    const actor = {
      userId: user.id,
      sessionId,
      username: "asha",
      source: "ldap" as const,
      externalDn: user.externalDn ?? null,
    };
    // RDP, DOMAIN\user: the user name alone, the NetBIOS domain from the DN as its own field.
    const rdp = connections[0];
    const ssh = connections[1];
    if (rdp === undefined || ssh === undefined) throw new Error("connections");
    const rdpId = app.ctx.signinResolver.resolve(actor, rdp) ?? "";
    expect(app.ctx.signin.get(rdpId)?.credential.username).toBe("asha");
    expect(app.ctx.signin.domainFor(rdpId)).toBe("CORP");
    expect(app.ctx.signin.get(rdpId)?.reveal().secret).toBe("Asha-AD-pass-1");
    // SSH, user@domain with the connection's own domain.
    const sshId = app.ctx.signinResolver.resolve(actor, ssh) ?? "";
    expect(app.ctx.signin.get(sshId)?.credential.username).toBe("asha@corp.local");
    // Through the API, without the vault unlocked: opens.
    const opened = await asha.post("/api/v1/sessions", { connectionId: ssh.id });
    expect(opened.statusCode, opened.body).toBe(201);
    // Never on disk, never in the audit log.
    expect(JSON.stringify(app.ctx.audit.list({ limit: 500 }).items)).not.toContain(
      "Asha-AD-pass-1",
    );
    const dbDump = JSON.stringify(app.ctx.db.$client.prepare("SELECT * FROM sessions").all());
    expect(dbDump).not.toContain("Asha-AD-pass-1");
    // Sign-out forgets it; the next sign-in captures it again.
    await asha.post("/api/v1/auth/logout");
    expect(app.ctx.signin.sizeForTests().passthrough).toBe(0);
    expect(app.ctx.signin.get(sshId)).toBeUndefined();
  });

  it("asks for the AD password again when the server no longer holds it", async () => {
    const { app, admin } = await setup();
    const created = await admin.post("/api/v1/devices", {
      name: "win-2",
      host: "192.0.2.21",
      osType: "windows",
      connections: [{ protocol: "ssh", port: 22, signIn: "ad", adUsernameFormat: "down_level" }],
    });
    const connectionId = created.json<{ connections: { id: string }[] }>().connections[0]?.id;
    const asha = new TestClient(app);
    await asha.post("/api/v1/auth/login", { username: "asha", password: "Asha-AD-pass-1" });
    // As after a restart: the in-memory copy is gone.
    const memory = app.ctx.signin as unknown as { passthrough: Map<string, unknown> };
    memory.passthrough.clear();
    const needs = await asha.post("/api/v1/sessions", { connectionId });
    expect(needs.statusCode).toBe(409);
    expect(needs.json()).toMatchObject({
      error: {
        code: "login_required",
        details: { reason: "ad_password_missing", username: "CORP\\asha" },
      },
    });
    const typed = await asha.post("/api/v1/sessions", {
      connectionId,
      login: { username: "asha", password: "Asha-AD-pass-1" },
    });
    expect(typed.statusCode, typed.body).toBe(201);
    // Typed once, held again for this session: the next AD connection opens without a prompt.
    expect(app.ctx.signin.sizeForTests().passthrough).toBe(1);
    const again = await asha.post("/api/v1/sessions", { connectionId });
    expect(again.statusCode, again.body).toBe(201);
    // Still never in the audit log; sign-out forgets it.
    expect(JSON.stringify(app.ctx.audit.list({ limit: 500 }).items)).not.toContain(
      "Asha-AD-pass-1",
    );
    await asha.post("/api/v1/auth/logout");
    expect(app.ctx.signin.sizeForTests().passthrough).toBe(0);
  });

  it("holds an AD login typed by a local account for the rest of its session", async () => {
    const { admin } = await setup();
    const created = await admin.post("/api/v1/devices", {
      name: "win-4",
      host: "192.0.2.23",
      osType: "windows",
      connections: [{ protocol: "ssh", port: 22, signIn: "ad", adUsernameFormat: "plain" }],
    });
    const connectionId = created.json<{ connections: { id: string }[] }>().connections[0]?.id;
    const first = await admin.post("/api/v1/sessions", { connectionId });
    expect(first.statusCode).toBe(409);
    expect(first.json()).toMatchObject({
      error: { details: { reason: "ad_not_directory_user" } },
    });
    const typed = await admin.post("/api/v1/sessions", {
      connectionId,
      login: { username: "CORP\\asha", password: "Asha-AD-pass-1" },
    });
    expect(typed.statusCode, typed.body).toBe(201);
    const again = await admin.post("/api/v1/sessions", { connectionId });
    expect(again.statusCode, again.body).toBe(201);
  });

  it("does not hold a different account typed by an AD user", async () => {
    const { app, admin } = await setup();
    const created = await admin.post("/api/v1/devices", {
      name: "win-3",
      host: "192.0.2.22",
      osType: "windows",
      connections: [{ protocol: "ssh", port: 22, signIn: "ad", adUsernameFormat: "down_level" }],
    });
    const connectionId = created.json<{ connections: { id: string }[] }>().connections[0]?.id;
    const asha = new TestClient(app);
    await asha.post("/api/v1/auth/login", { username: "asha", password: "Asha-AD-pass-1" });
    const memory = app.ctx.signin as unknown as { passthrough: Map<string, unknown> };
    memory.passthrough.clear();
    const typed = await asha.post("/api/v1/sessions", {
      connectionId,
      login: { username: "CORP\\someone-else", password: "Other-pass-1" },
    });
    expect(typed.statusCode, typed.body).toBe(201);
    expect(app.ctx.signin.sizeForTests().passthrough).toBe(0);
    const again = await asha.post("/api/v1/sessions", { connectionId });
    expect(again.statusCode).toBe(409);
  });
});
