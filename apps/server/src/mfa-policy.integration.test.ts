import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import {
  AuditPageSchema,
  MeResponseSchema,
  MfaPolicyResponseSchema,
  UserSchema,
  resolveMfaRequirement,
} from "@pitikaconsole/shared";
import type { MfaPolicy } from "@pitikaconsole/shared";
import { totpCode } from "./auth/totp.js";
import { ADMIN, FakeClock, TestClient, enrollMfa, login, testApp } from "./test/helpers.js";

let app: FastifyInstance | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
});

const HEAD_EMAIL = "head@example.test";
/** Bound beyond loopback, as under Docker Compose / LAN mode. */
const LAN = { PITIKA_HOST: "0.0.0.0", PITIKA_ALLOW_NON_LOOPBACK: "true" };

async function start(env: Record<string, string> = LAN) {
  const clock = new FakeClock();
  app = await testApp({ now: clock.now, env });
  return { app, clock };
}

async function setupHead(instance: FastifyInstance, clock: FakeClock) {
  const client = new TestClient(instance);
  const setup = await client.post("/api/v1/setup", { ...ADMIN, email: HEAD_EMAIL });
  expect(setup.statusCode, setup.body).toBe(200);
  const totpSecret = await enrollMfa(client, clock);
  return { client, totpSecret };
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

function policy(patch: Partial<MfaPolicy>): MfaPolicy {
  return {
    mode: "custom",
    defaultRequirement: "required",
    roles: {},
    groups: [],
    users: [],
    ...patch,
  };
}

async function setPolicy(client: TestClient, body: MfaPolicy) {
  const response = await client.put("/api/v1/settings/mfa-policy", body);
  expect(response.statusCode, response.body).toBe(200);
  return MfaPolicyResponseSchema.parse(response.json());
}

async function signInState(instance: FastifyInstance, username: string, password: string) {
  const client = new TestClient(instance);
  const response = await client.post("/api/v1/auth/login", { username, password });
  expect(response.statusCode, response.body).toBe(200);
  return { client, state: response.json<{ state: string }>().state };
}

describe("2FA policy resolver (shared)", () => {
  const subject = { userId: "u1", role: "operator" as const, groupIds: ["g-opt", "g-req"] };

  it("required / optional ignore every rule", () => {
    const rules = { users: [{ userId: "u1", requirement: "optional" as const }] };
    expect(resolveMfaRequirement(policy({ ...rules, mode: "required" }), subject)).toMatchObject({
      required: true,
      source: "everyone",
    });
    expect(
      resolveMfaRequirement(
        policy({ users: [{ userId: "u1", requirement: "required" }], mode: "optional" }),
        subject,
      ).required,
    ).toBe(false);
  });

  it("user rule > group or role 'required' > group or role 'optional' > default", () => {
    const optionalGroup = { groupId: "g-opt", requirement: "optional" as const };
    const groups = [optionalGroup, { groupId: "g-req", requirement: "required" as const }];
    // A required group beats an optional one.
    expect(
      resolveMfaRequirement(policy({ groups, defaultRequirement: "optional" }), subject),
    ).toMatchObject({ required: true, source: "group", groupId: "g-req" });
    // The user's own rule beats every group.
    expect(
      resolveMfaRequirement(
        policy({ groups, users: [{ userId: "u1", requirement: "optional" }] }),
        subject,
      ),
    ).toMatchObject({ required: false, source: "user" });
    // Optional group beats the default.
    expect(
      resolveMfaRequirement(
        policy({ groups: [optionalGroup], defaultRequirement: "required" }),
        subject,
      ),
    ).toMatchObject({ required: false, source: "group", groupId: "g-opt" });
    // A required role beats an optional group; an optional role beats the default.
    expect(
      resolveMfaRequirement(
        policy({ groups: [optionalGroup], roles: { operator: "required" } }),
        subject,
      ).required,
    ).toBe(true);
    expect(
      resolveMfaRequirement(policy({ roles: { operator: "optional" } }), subject),
    ).toMatchObject({
      required: false,
      source: "role",
    });
    expect(
      resolveMfaRequirement(policy({ defaultRequirement: "optional" }), subject),
    ).toMatchObject({
      required: false,
      source: "default",
    });
  });
  it("off: nobody is asked; precedence is required > optional > off for groups and roles", () => {
    expect(resolveMfaRequirement(policy({ mode: "off" }), subject)).toEqual({
      requirement: "off",
      required: false,
      source: "everyone",
    });
    const offGroup = { groupId: "g-opt", requirement: "off" as const };
    // An off group beats the default...
    expect(resolveMfaRequirement(policy({ groups: [offGroup] }), subject)).toEqual({
      requirement: "off",
      required: false,
      source: "group",
      groupId: "g-opt",
    });
    // ...but an optional (or required) group or role beats off.
    expect(
      resolveMfaRequirement(
        policy({ groups: [offGroup, { groupId: "g-req", requirement: "optional" }] }),
        subject,
      ),
    ).toMatchObject({ requirement: "optional", source: "group", groupId: "g-req" });
    expect(
      resolveMfaRequirement(
        policy({ groups: [offGroup], roles: { operator: "optional" } }),
        subject,
      ),
    ).toMatchObject({ requirement: "optional", source: "role" });
    expect(resolveMfaRequirement(policy({ roles: { operator: "off" } }), subject)).toMatchObject({
      requirement: "off",
      source: "role",
    });
    // The user's own rule beats everything, both ways.
    expect(
      resolveMfaRequirement(
        policy({
          groups: [{ groupId: "g-req", requirement: "required" }],
          users: [{ userId: "u1", requirement: "off" }],
        }),
        subject,
      ),
    ).toMatchObject({ requirement: "off", source: "user" });
    expect(
      resolveMfaRequirement(
        policy({ groups: [offGroup], users: [{ userId: "u1", requirement: "required" }] }),
        subject,
      ),
    ).toMatchObject({ requirement: "required", source: "user" });
  });
});

describe("2FA policy (Settings → Two-factor authentication)", () => {
  it("starts as 'required for everyone' in LAN mode, and 'admins only' on loopback", async () => {
    const lan = await start();
    const { client } = await setupHead(lan.app, lan.clock);
    const initial = MfaPolicyResponseSchema.parse(
      (await client.get("/api/v1/settings/mfa-policy")).json(),
    );
    expect(initial.source).toBe("initial");
    expect(initial.policy.mode).toBe("required");
    expect(
      MeResponseSchema.parse((await client.get("/api/v1/auth/me")).json()).mfaRequiredForAll,
    ).toBe(true);
    await lan.app.close();
    app = undefined;

    const local = await start({});
    const head = await setupHead(local.app, local.clock);
    const loopback = MfaPolicyResponseSchema.parse(
      (await head.client.get("/api/v1/settings/mfa-policy")).json(),
    );
    expect(loopback.policy).toMatchObject({
      mode: "custom",
      defaultRequirement: "optional",
      roles: { admin: "required" },
    });
    expect(loopback.lanExposed).toBe(false);
    const op = await createUser(head.client, "op1", "operator");
    expect((await signInState(local.app, "op1", op.password)).state).toBe("authenticated");
  });

  it("PITIKA_REQUIRE_MFA_FOR_ALL on loopback is a starting default too, not exposure", async () => {
    const { app, clock } = await start({ PITIKA_REQUIRE_MFA_FOR_ALL: "true" });
    const { client: head } = await setupHead(app, clock);
    const initial = MfaPolicyResponseSchema.parse(
      (await head.get("/api/v1/settings/mfa-policy")).json(),
    );
    expect(initial).toMatchObject({
      source: "initial",
      lanExposed: false,
      policy: { mode: "required" },
    });
    await setPolicy(head, policy({ mode: "optional" }));
    const op = await createUser(head, "op1", "operator");
    expect((await signInState(app, "op1", op.password)).state).toBe("authenticated");
  });

  it("only the superuser can change it; admins can read it", async () => {
    const { app, clock } = await start();
    const { client: head } = await setupHead(app, clock);
    const second = await createUser(head, "admin2", "admin");
    const admin2 = await login(app, "admin2", second.password, clock);
    await enrollMfa(admin2, clock);
    expect((await admin2.get("/api/v1/settings/mfa-policy")).statusCode).toBe(200);
    const denied = await admin2.put("/api/v1/settings/mfa-policy", policy({ mode: "optional" }));
    expect(denied.statusCode).toBe(403);
    expect(denied.json()).toMatchObject({ error: { code: "superuser_required" } });
    const op = await createUser(head, "op1", "operator");
    const opClient = await login(app, "op1", op.password, clock);
    await enrollMfa(opClient, clock);
    expect((await opClient.get("/api/v1/settings/mfa-policy")).statusCode).toBe(403);
    // Unknown user / group ids and duplicates are rejected.
    const unknown = await head.put(
      "/api/v1/settings/mfa-policy",
      policy({
        users: [{ userId: "0190a3b4-0000-7000-8000-000000000000", requirement: "optional" }],
      }),
    );
    expect(unknown.statusCode).toBe(400);
    const dup = await head.put(
      "/api/v1/settings/mfa-policy",
      policy({
        users: [
          { userId: op.id, requirement: "optional" },
          { userId: op.id, requirement: "required" },
        ],
      }),
    );
    expect(dup.statusCode).toBe(400);
  });

  it("optional for everyone: password-only sign-in without an authenticator, audited", async () => {
    const { app, clock } = await start();
    const { client: head } = await setupHead(app, clock);
    const op = await createUser(head, "op1", "operator");
    expect((await signInState(app, "op1", op.password)).state).toBe("mfa_enrollment_required");
    const saved = await setPolicy(head, policy({ mode: "optional" }));
    expect(saved.source).toBe("saved");
    expect(saved.lanExposed).toBe(true);
    expect(saved.effective.find((e) => e.userId === op.id)).toMatchObject({ required: false });
    const { client, state } = await signInState(app, "op1", op.password);
    expect(state).toBe("authenticated");
    const me = MeResponseSchema.parse((await client.get("/api/v1/auth/me")).json());
    expect(me.user).toMatchObject({ mfaEnabled: false, mfaRequired: false });
    expect(me.mfaRequiredForAll).toBe(false);
    // The superuser still has an authenticator, so is still asked for it.
    expect((await signInState(app, ADMIN.username, ADMIN.password)).state).toBe("mfa_pending");
    const audit = AuditPageSchema.parse((await head.get("/api/v1/audit?limit=200")).json());
    const change = audit.items.find((e) => e.action === "settings.mfa_policy.update");
    expect(change?.detail).toMatchObject({
      before: { mode: "required", source: "initial" },
      after: { mode: "optional" },
      allowsSignInWithoutMfa: true,
    });
  });

  it("releases people waiting at 'set up 2FA' once they no longer have to", async () => {
    const { app, clock } = await start();
    const { client: head } = await setupHead(app, clock);
    const op = await createUser(head, "op1", "operator");
    const { client } = await signInState(app, "op1", op.password);
    expect((await client.get("/api/v1/devices")).statusCode).toBe(403);
    await setPolicy(head, policy({ mode: "optional" }));
    expect((await client.get("/api/v1/devices")).statusCode).toBe(200);
  });

  it("custom: per-user and per-group rules decide at sign-in; required forces enrolment", async () => {
    const { app, clock } = await start();
    const { client: head } = await setupHead(app, clock);
    const opA = await createUser(head, "opa", "operator");
    const opB = await createUser(head, "opb", "operator");
    const viewer = await createUser(head, "viewer1", "viewer");
    const group = await head.post("/api/v1/user-groups", {
      name: "Night shift",
      memberIds: [opA.id, opB.id],
    });
    expect(group.statusCode, group.body).toBe(201);
    const groupId = group.json<{ id: string }>().id;
    const saved = await setPolicy(
      head,
      policy({
        defaultRequirement: "required",
        groups: [{ groupId, requirement: "optional" }],
        users: [{ userId: opB.id, requirement: "required" }],
      }),
    );
    const of = (id: string) => saved.effective.find((e) => e.userId === id);
    expect(of(opA.id)).toMatchObject({ required: false, source: "group", groupId });
    expect(of(opB.id)).toMatchObject({ required: true, source: "user" });
    expect(of(viewer.id)).toMatchObject({ required: true, source: "default" });
    expect((await signInState(app, "opa", opA.password)).state).toBe("authenticated");
    expect((await signInState(app, "opb", opB.password)).state).toBe("mfa_enrollment_required");
    expect((await signInState(app, "viewer1", viewer.password)).state).toBe(
      "mfa_enrollment_required",
    );
    // The Users list shows the effective rule.
    const list = (await head.get("/api/v1/users"))
      .json<{ items: unknown[] }>()
      .items.map((u) => UserSchema.parse(u));
    expect(list.find((u) => u.id === opA.id)?.mfaRequired).toBe(false);
    expect(list.find((u) => u.id === opB.id)?.mfaRequired).toBe(true);
    // Deleting the group removes its rule; opA falls back to the default.
    expect((await head.delete(`/api/v1/user-groups/${groupId}`)).statusCode).toBeLessThan(300);
    const after = MfaPolicyResponseSchema.parse(
      (await head.get("/api/v1/settings/mfa-policy")).json(),
    );
    expect(after.policy.groups).toEqual([]);
    expect((await signInState(app, "opa", opA.password)).state).toBe("mfa_enrollment_required");
  });

  it("someone with optional 2FA can turn it on, then off with password + code (audited)", async () => {
    const { app, clock } = await start();
    const { client: head } = await setupHead(app, clock);
    const op = await createUser(head, "op1", "operator");
    await setPolicy(head, policy({ mode: "optional" }));
    const { client } = await signInState(app, "op1", op.password);
    const secret = await enrollMfa(client, clock);
    // From now on they are asked for a code.
    expect((await signInState(app, "op1", op.password)).state).toBe("mfa_pending");
    // Wrong password, wrong code: refused, nothing changes.
    const wrongPassword = await client.post("/api/v1/me/mfa/disable", {
      password: "nope-nope",
      code: totpCode(secret, clock.now()),
    });
    expect(wrongPassword.statusCode).toBe(401);
    const wrongCode = await client.post("/api/v1/me/mfa/disable", {
      password: op.password,
      code: "000000",
    });
    expect(wrongCode.statusCode).toBe(401);
    const off = await client.post("/api/v1/me/mfa/disable", {
      password: op.password,
      code: totpCode(secret, clock.now()),
    });
    expect(off.statusCode, off.body).toBe(200);
    expect(UserSchema.parse(off.json())).toMatchObject({
      mfaEnabled: false,
      recoveryCodesRemaining: 0,
    });
    expect((await signInState(app, "op1", op.password)).state).toBe("authenticated");
    const audit = AuditPageSchema.parse((await head.get("/api/v1/audit?limit=200")).json());
    const actions = audit.items
      .filter((e) => e.username === "op1")
      .map((e) => `${e.action}:${e.result}`);
    expect(actions).toEqual(
      expect.arrayContaining(["mfa.enroll:success", "mfa.disable:failure", "mfa.disable:success"]),
    );
  });

  it("turning it off with a recovery code works; refused while the policy requires 2FA", async () => {
    const { app, clock } = await start();
    const { client: head } = await setupHead(app, clock);
    const op = await createUser(head, "op1", "operator");
    const opClient = new TestClient(app);
    await opClient.post("/api/v1/auth/login", { username: "op1", password: op.password });
    const enroll = await opClient.post("/api/v1/auth/mfa/enroll");
    const { secret } = enroll.json<{ secret: string }>();
    const verify = await opClient.post("/api/v1/auth/mfa/verify", {
      code: totpCode(secret, clock.now()),
    });
    const recoveryCodes = verify.json<{ recoveryCodes: string[] }>().recoveryCodes;
    clock.advance(30_000);
    // Required for everyone (the starting default): cannot turn it off.
    const refused = await opClient.post("/api/v1/me/mfa/disable", {
      password: op.password,
      recoveryCode: recoveryCodes[0],
    });
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toMatchObject({ error: { code: "mfa_required_by_policy" } });
    // The refused attempt did not use up the recovery code.
    await setPolicy(head, policy({ users: [{ userId: op.id, requirement: "optional" }] }));
    const off = await opClient.post("/api/v1/me/mfa/disable", {
      password: op.password,
      recoveryCode: recoveryCodes[0],
    });
    expect(off.statusCode, off.body).toBe(200);
    expect(
      (
        await opClient.post("/api/v1/me/mfa/disable", {
          password: op.password,
          code: totpCode(secret, clock.now()),
        })
      ).statusCode,
    ).toBe(409);
  });

  it("superuser reset of someone's 2FA still works under each policy", async () => {
    for (const mode of ["required", "optional", "custom"] as const) {
      const { app, clock } = await start();
      const { client: head } = await setupHead(app, clock);
      const op = await createUser(head, "op1", "operator");
      await setPolicy(head, policy({ mode, defaultRequirement: "optional" }));
      const first = new TestClient(app);
      await first.post("/api/v1/auth/login", { username: "op1", password: op.password });
      await enrollMfa(first, clock);
      expect((await signInState(app, "op1", op.password)).state).toBe("mfa_pending");
      expect((await head.patch(`/api/v1/users/${op.id}`, { resetMfa: true })).statusCode).toBe(200);
      const expected = mode === "required" ? "mfa_enrollment_required" : "authenticated";
      expect((await signInState(app, "op1", op.password)).state, mode).toBe(expected);
      await app.close();
    }
    app = undefined;
  });
  it("off for everyone: enrolled people go straight in; back on, the same authenticator works", async () => {
    const { app, clock } = await start();
    const { client: head, totpSecret } = await setupHead(app, clock);
    expect((await signInState(app, ADMIN.username, ADMIN.password)).state).toBe("mfa_pending");
    const saved = await setPolicy(head, policy({ mode: "off" }));
    expect(saved.effective.every((e) => e.requirement === "off" && !e.required)).toBe(true);
    const { client, state } = await signInState(app, ADMIN.username, ADMIN.password);
    expect(state).toBe("authenticated");
    // The authenticator and recovery codes are kept, just not asked for.
    const me = MeResponseSchema.parse((await client.get("/api/v1/auth/me")).json());
    expect(me.user).toMatchObject({
      mfaEnabled: true,
      mfaRequired: false,
      mfaRequirement: "off",
      recoveryCodesRemaining: 10,
    });
    expect(me.mfaRequiredForAll).toBe(false);
    // Nobody is forced to enrol either.
    const op = await createUser(head, "op1", "operator");
    expect((await signInState(app, "op1", op.password)).state).toBe("authenticated");
    // Back to required: asked for a code again, and the same authenticator still works.
    await setPolicy(client, policy({ mode: "required" }));
    const again = await signInState(app, ADMIN.username, ADMIN.password);
    expect(again.state).toBe("mfa_pending");
    const code = await again.client.post("/api/v1/auth/mfa", {
      code: totpCode(totpSecret, clock.now()),
    });
    expect(code.statusCode, code.body).toBe(200);
    expect(code.json()).toMatchObject({ state: "authenticated" });
    const audit = AuditPageSchema.parse((await again.client.get("/api/v1/audit?limit=200")).json());
    const update = audit.items.find(
      (e) =>
        e.action === "settings.mfa_policy.update" &&
        (e.detail as { after?: { mode?: string } } | null)?.after?.mode === "off",
    );
    expect(update?.detail).toMatchObject({ turnsMfaOff: true, allowsSignInWithoutMfa: true });
    // Sign-ins that skipped a saved authenticator say so.
    const skipped = audit.items.filter(
      (e) =>
        e.action === "login" &&
        e.username === ADMIN.username &&
        (e.detail as { mfa?: unknown } | null)?.mfa === "skipped_by_policy",
    );
    expect(skipped).toHaveLength(1);
    const opLogin = audit.items.find((e) => e.action === "login" && e.username === "op1");
    expect(opLogin?.detail).toMatchObject({ mfa: "off_by_policy" });
  });

  it("off for one group only; an optional role beats an off group", async () => {
    const { app, clock } = await start();
    const { client: head } = await setupHead(app, clock);
    const opA = await createUser(head, "opa", "operator");
    const viewer = await createUser(head, "viewer1", "viewer");
    // opa sets up an authenticator while 2FA is optional.
    await setPolicy(head, policy({ mode: "optional" }));
    await enrollMfa((await signInState(app, "opa", opA.password)).client, clock);
    const group = await head.post("/api/v1/user-groups", {
      name: "Kiosk",
      memberIds: [opA.id],
    });
    expect(group.statusCode, group.body).toBe(201);
    const groupId = group.json<{ id: string }>().id;
    const saved = await setPolicy(
      head,
      policy({ defaultRequirement: "required", groups: [{ groupId, requirement: "off" }] }),
    );
    const of = (id: string) => saved.effective.find((e) => e.userId === id);
    expect(of(opA.id)).toMatchObject({ requirement: "off", source: "group", groupId });
    expect(of(viewer.id)).toMatchObject({ requirement: "required", source: "default" });
    expect((await signInState(app, "opa", opA.password)).state).toBe("authenticated");
    expect((await signInState(app, "viewer1", viewer.password)).state).toBe(
      "mfa_enrollment_required",
    );
    // The superuser (not in the group) still has to give a code.
    expect((await signInState(app, ADMIN.username, ADMIN.password)).state).toBe("mfa_pending");
    const list = (await head.get("/api/v1/users"))
      .json<{ items: unknown[] }>()
      .items.map((u) => UserSchema.parse(u));
    expect(list.find((u) => u.id === opA.id)).toMatchObject({
      mfaRequirement: "off",
      mfaEnabled: true,
    });
    // Operators optional: optional beats off, so opa's authenticator is asked for again.
    await setPolicy(
      head,
      policy({
        defaultRequirement: "required",
        roles: { operator: "optional" },
        groups: [{ groupId, requirement: "off" }],
      }),
    );
    expect((await signInState(app, "opa", opA.password)).state).toBe("mfa_pending");
  });

  it("people at the code prompt when 2FA goes off sign in again and go straight in", async () => {
    const { app, clock } = await start();
    const { client: head } = await setupHead(app, clock);
    const waiting = await signInState(app, ADMIN.username, ADMIN.password);
    expect(waiting.state).toBe("mfa_pending");
    await setPolicy(head, policy({ mode: "off" }));
    // That half-finished sign-in is gone (it never got past the password)...
    expect((await waiting.client.get("/api/v1/auth/me")).statusCode).toBe(401);
    // ...the superuser's own full session is untouched...
    expect((await head.get("/api/v1/auth/me")).statusCode).toBe(200);
    // ...and signing in again goes straight in.
    expect((await signInState(app, ADMIN.username, ADMIN.password)).state).toBe("authenticated");
    const audit = AuditPageSchema.parse((await head.get("/api/v1/audit?limit=200")).json());
    const change = audit.items.find((e) => e.action === "settings.mfa_policy.update");
    expect(change?.detail).toMatchObject({ endedCodePromptSessions: 1 });
  });

  it("superuser reset still works when 2FA is off", async () => {
    const { app, clock } = await start();
    const { client: head } = await setupHead(app, clock);
    const op = await createUser(head, "op1", "operator");
    await enrollMfa((await signInState(app, "op1", op.password)).client, clock);
    await setPolicy(head, policy({ mode: "off" }));
    expect((await head.patch(`/api/v1/users/${op.id}`, { resetMfa: true })).statusCode).toBe(200);
    const { client, state } = await signInState(app, "op1", op.password);
    expect(state).toBe("authenticated");
    const me = MeResponseSchema.parse((await client.get("/api/v1/auth/me")).json());
    expect(me.user).toMatchObject({ mfaEnabled: false, mfaRequirement: "off" });
  });
});
