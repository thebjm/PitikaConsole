import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { FakeSmtp } from "./test/fake-smtp.js";
import { startFakeSmtp } from "./test/fake-smtp.js";
import type { Probe } from "./status/monitor.js";
import { ADMIN, FakeClock, TestClient, login, testApp } from "./test/helpers.js";
import { totpCode } from "./auth/totp.js";

let app: FastifyInstance | undefined;
let smtp: FakeSmtp | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
  await smtp?.close();
  smtp = undefined;
});

const HEAD_EMAIL = "head@example.test";
const EVERYONE_GRANT_ID = "00000000-0000-7000-8000-000000000002";

interface NotificationBody {
  items: {
    id: string;
    message: string;
    kind: string;
    read: boolean;
    ignored: boolean;
    connectionId: string | null;
  }[];
  unread: number;
}

async function start(options: { smtpCa?: string } = {}) {
  const clock = new FakeClock();
  const up = new Map<string, boolean>();
  const probe: Probe = (host, port) =>
    Promise.resolve({ online: up.get(`${host}:${String(port)}`) ?? false, latencyMs: 1 });
  app = await testApp({
    now: clock.now,
    probe,
    ...(options.smtpCa ? { smtpCa: options.smtpCa } : {}),
  });
  const head = new TestClient(app);
  const setup = await head.post("/api/v1/setup", { ...ADMIN, email: HEAD_EMAIL });
  expect(setup.statusCode, setup.body).toBe(200);
  const enroll = await head.post("/api/v1/auth/mfa/enroll");
  const { secret } = enroll.json<{ secret: string }>();
  const verify = await head.post("/api/v1/auth/mfa/verify", {
    code: totpCode(secret, clock.now()),
  });
  expect(verify.statusCode, verify.body).toBe(200);
  const me = await head.get("/api/v1/auth/me");
  const headId = me.json<{ user: { id: string } }>().user.id;
  const sweep = async () => {
    if (app === undefined) throw new Error("no app");
    await app.ctx.monitor.checkAll();
  };
  return { app, clock, head, headId, up, sweep };
}

async function addUser(
  instance: FastifyInstance,
  admin: TestClient,
  clock: FakeClock,
  username: string,
  role: "operator" | "viewer",
) {
  const password = "Strong-Pass-42!-alerts";
  const created = await admin.post("/api/v1/users", { username, password, role });
  expect(created.statusCode, created.body).toBe(201);
  return {
    id: created.json<{ id: string }>().id,
    client: await login(instance, username, password, clock),
  };
}

async function addDevice(admin: TestClient, name: string, host: string, protocols: string[]) {
  const created = await admin.post("/api/v1/devices", {
    name,
    host,
    groupId: null,
    connections: protocols.map((protocol) => ({ protocol })),
  });
  expect(created.statusCode, created.body).toBe(201);
  const device = created.json<{ id: string; connections: { id: string; protocol: string }[] }>();
  const conn = (protocol: string) => device.connections.find((c) => c.protocol === protocol)?.id;
  return { id: device.id, conn };
}

const notifications = async (client: TestClient): Promise<NotificationBody> => {
  const response = await client.get("/api/v1/notifications");
  expect(response.statusCode, response.body).toBe(200);
  return response.json<NotificationBody>();
};

describe("per-service status and alerts", () => {
  it("shows each service's state and raises confirmed alerts only for devices a user can see", async () => {
    const { app, clock, head, up, sweep } = await start();
    up.set("10.0.0.5:22", true);
    up.set("10.0.0.5:3389", true);
    const pc = await addDevice(head, "testPC", "10.0.0.5", ["ssh", "rdp"]);
    const other = await addDevice(head, "nas", "10.0.0.6", ["telnet"]);
    const op = await addUser(app, head, clock, "noc.op", "operator");
    const viewer = await addUser(app, head, clock, "noc.viewer", "viewer");
    // The viewer only gets the NAS; the operator only testPC.
    await head.delete(`/api/v1/access-grants/${EVERYONE_GRANT_ID}`);
    for (const [principalId, targetId] of [
      [op.id, pc.id],
      [viewer.id, other.id],
    ]) {
      const grant = await head.post("/api/v1/access-grants", {
        principalType: "user",
        principalId,
        targetType: "device",
        targetId,
      });
      expect(grant.statusCode, grant.body).toBe(201);
    }
    clock.advance(5000);

    await sweep(); // baseline: no alert for the NAS that was already down
    expect((await notifications(head)).items).toEqual([]);

    up.set("10.0.0.5:3389", false);
    await sweep();
    expect((await notifications(head)).items).toEqual([]); // one failure is not enough
    await sweep();

    const status = await head.get("/api/v1/devices/status");
    const pcStatus = status
      .json<{
        items: {
          deviceId: string;
          status: string;
          services: { label: string; status: string }[];
        }[];
      }>()
      .items.find((s) => s.deviceId === pc.id);
    expect(pcStatus?.status).toBe("degraded");
    expect(pcStatus?.services.map((s) => [s.label, s.status])).toEqual([
      ["SSH", "online"],
      ["RDP", "offline"],
    ]);

    const forHead = await notifications(head);
    expect(forHead.unread).toBe(1);
    expect(forHead.items[0]).toMatchObject({
      message: "testPC · RDP is down",
      kind: "down",
      read: false,
      ignored: false,
      connectionId: pc.conn("rdp"),
    });
    expect((await notifications(op.client)).items).toHaveLength(1);
    expect((await notifications(viewer.client)).items).toEqual([]);

    // Mark read is per user.
    const read = await op.client.post("/api/v1/notifications/read", { all: true });
    expect(read.json<NotificationBody>().unread).toBe(0);
    expect((await notifications(head)).unread).toBe(1);
    const one = await head.post("/api/v1/notifications/read", { ids: [forHead.items[0]?.id] });
    expect(one.json<NotificationBody>().items[0]?.read).toBe(true);
  });

  it("Ignore: operators stop a service's alerts, only admins see and resume them", async () => {
    const { app, clock, head, up, sweep } = await start();
    up.set("10.0.0.5:22", true);
    up.set("10.0.0.5:3389", true);
    const pc = await addDevice(head, "testPC", "10.0.0.5", ["ssh", "rdp"]);
    const op = await addUser(app, head, clock, "noc.op", "operator");
    const viewer = await addUser(app, head, clock, "noc.viewer", "viewer");
    await sweep();

    const body = { deviceId: pc.id, connectionId: pc.conn("rdp") };
    expect((await viewer.client.post("/api/v1/alerts/ignored", body)).statusCode).toBe(403);
    const ignored = await op.client.post("/api/v1/alerts/ignored", body);
    expect(ignored.statusCode, ignored.body).toBe(201);
    expect(ignored.json()).toMatchObject({
      deviceName: "testPC",
      serviceLabel: "RDP",
      ignoredBy: "noc.op",
    });
    // Ignoring again is harmless.
    expect((await op.client.post("/api/v1/alerts/ignored", body)).statusCode).toBe(200);
    // A connection of another device is refused.
    const nas = await addDevice(head, "nas", "10.0.0.6", ["telnet"]);
    const wrong = await op.client.post("/api/v1/alerts/ignored", {
      deviceId: pc.id,
      connectionId: nas.conn("telnet"),
    });
    expect(wrong.statusCode).toBe(400);

    up.set("10.0.0.5:3389", false);
    await sweep();
    await sweep();
    expect((await notifications(head)).items).toEqual([]); // ignored: nothing
    const status = await head.get("/api/v1/devices/status");
    const rdp = status
      .json<{
        items: {
          deviceId: string;
          services: { label: string; status: string; alertsIgnored: boolean }[];
        }[];
      }>()
      .items.find((s) => s.deviceId === pc.id)
      ?.services.find((s) => s.label === "RDP");
    expect(rdp).toMatchObject({ status: "offline", alertsIgnored: true }); // dots stay real

    expect((await op.client.get("/api/v1/alerts/ignored")).statusCode).toBe(403);
    const list = await head.get("/api/v1/alerts/ignored");
    const items = list.json<{ items: { id: string; serviceLabel: string }[] }>().items;
    expect(items).toHaveLength(1);
    const id = items[0]?.id ?? "";
    expect((await op.client.delete(`/api/v1/alerts/ignored/${id}`)).statusCode).toBe(403);
    expect((await head.delete(`/api/v1/alerts/ignored/${id}`)).statusCode).toBe(204);
    expect((await head.delete(`/api/v1/alerts/ignored/${id}`)).statusCode).toBe(404);

    // Resumed: the next confirmed change alerts again.
    up.set("10.0.0.5:3389", true);
    await sweep();
    await sweep();
    expect((await notifications(head)).items[0]?.message).toBe("testPC · RDP is back up");

    // Ignoring the whole device silences every alert for it.
    const whole = await op.client.post("/api/v1/alerts/ignored", { deviceId: pc.id });
    expect(whole.statusCode).toBe(201);
    up.set("10.0.0.5:22", false);
    await sweep();
    await sweep();
    expect((await notifications(head)).items).toHaveLength(1);
    expect((await notifications(head)).items[0]?.ignored).toBe(true);

    const actions = app.ctx.audit
      .list({ limit: 20, action: "alerts.*" })
      .items.map((e) => e.action)
      .sort();
    expect(actions).toEqual(["alerts.ignore", "alerts.ignore", "alerts.resume"]);
  });

  it("e-mails the chosen recipients once per check, only when switched on", async () => {
    smtp = await startFakeSmtp({ mode: "starttls", username: "mailer", password: "smtp-pw" });
    const { app, clock, head, headId, up, sweep } = await start({ smtpCa: smtp.certPem });
    up.set("10.0.0.5:22", true);
    up.set("10.0.0.6:23", true);
    await addDevice(head, "testPC", "10.0.0.5", ["ssh"]);
    await addDevice(head, "nas", "10.0.0.6", ["telnet"]);
    const op = await addUser(app, head, clock, "noc.op", "operator");

    // Operators cannot read or change who gets alert e-mails.
    expect((await op.client.get("/api/v1/settings/alerts")).statusCode).toBe(403);
    const before = await head.get("/api/v1/settings/alerts");
    expect(before.json()).toMatchObject({
      email: { enabled: false, userIds: [], addresses: [] },
      mailReady: false,
      candidates: [{ id: headId, email: HEAD_EMAIL }],
    });
    const bad = await head.put("/api/v1/settings/alerts", {
      email: { enabled: true, userIds: [], addresses: ["not-an-address"] },
    });
    expect(bad.statusCode).toBe(400);
    const saved = await head.put("/api/v1/settings/alerts", {
      email: {
        enabled: true,
        userIds: [headId],
        addresses: ["noc@example.test", "NOC@example.test", HEAD_EMAIL],
      },
    });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json()).toMatchObject({
      email: { addresses: ["noc@example.test", HEAD_EMAIL] },
      recipients: [HEAD_EMAIL, "noc@example.test"],
    });

    // Without SMTP set up nothing is sent (the in-app alert still appears).
    await sweep();
    up.set("10.0.0.6:23", false);
    await sweep();
    await sweep();
    await app.ctx.alerts.flushMail();
    expect(smtp.messages).toHaveLength(0);
    expect((await notifications(head)).items[0]?.message).toBe("nas is down (Telnet)");

    const mail = await head.put("/api/v1/settings/mail", {
      config: {
        enabled: true,
        host: "127.0.0.1",
        port: smtp.port,
        security: "starttls",
        username: "mailer",
        from: "pitika@example.test",
        publicUrl: "https://192.168.77.129:8443",
      },
      password: "smtp-pw",
    });
    expect(mail.statusCode, mail.body).toBe(200);

    // Two devices change in one check: one e-mail per recipient covering both.
    up.set("10.0.0.6:23", true);
    up.set("10.0.0.5:22", false);
    await sweep();
    await sweep();
    await app.ctx.alerts.flushMail();
    expect(smtp.messages.map((m) => m.to).sort()).toEqual([HEAD_EMAIL, "noc@example.test"]);
    const message = smtp.messages[0];
    expect(message?.text).toContain("DOWN  testPC is down (SSH)");
    expect(message?.text).toContain("UP    nas is back up");
    expect(message?.text).not.toContain("smtp-pw");
    const header = /^Subject: (.*)$/m.exec(message?.data ?? "")?.[1]?.trim() ?? "";
    const encoded = /^=\?UTF-8\?B\?([^?]+)\?=$/.exec(header)?.[1];
    const subject =
      encoded === undefined ? header : Buffer.from(encoded, "base64").toString("utf8");
    expect(subject).toMatch(/^\[PitikaConsole\] 2 alerts: .+ and 1 more$/);

    // Switched off: no more e-mails.
    await head.put("/api/v1/settings/alerts", {
      email: { enabled: false, userIds: [headId], addresses: [] },
    });
    up.set("10.0.0.5:22", true);
    await sweep();
    await sweep();
    await app.ctx.alerts.flushMail();
    expect(smtp.messages).toHaveLength(2);
    expect(
      app.ctx.audit.list({ limit: 10, action: "settings.alerts.*" }).items.length,
    ).toBeGreaterThanOrEqual(2);
  });

  it("keeps notifications for 30 days at most", async () => {
    const { app, clock, head, headId, up, sweep } = await start();
    up.set("10.0.0.5:22", true);
    const pc = await addDevice(head, "testPC", "10.0.0.5", ["ssh"]);
    await sweep();
    up.set("10.0.0.5:22", false);
    await sweep();
    await sweep();
    expect((await notifications(head)).items).toHaveLength(1);
    clock.advance(31 * 24 * 60 * 60_000);
    app.ctx.alerts.handle([
      {
        kind: "up",
        deviceId: pc.id,
        deviceName: "testPC",
        connectionId: null,
        serviceLabel: null,
        services: [],
      },
    ]);
    // (The session has expired by now, so read straight from the service.)
    const after = app.ctx.alerts.list({ id: headId });
    expect(after.items.map((n) => n.message)).toEqual(["testPC is back up"]);
  });
});
