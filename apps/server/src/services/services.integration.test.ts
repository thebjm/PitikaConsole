// End-to-end Services tests: the real app, a real WebSocket client, and an in-process ssh2 server
// whose exec handler answers like systemctl / journalctl / powershell, plus a fake Docker Engine
// API reached through SSH socket forwarding.
import type { AddressInfo } from "node:net";
import { Writable } from "node:stream";
import { loggerOptions } from "../logger.js";
import type { FastifyInstance } from "fastify";
import { WebSocket } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { parseServiceLogMessage } from "@pitikaconsole/shared";
import type {
  ServiceDetails,
  ServiceListResponse,
  ServiceLogServerMessage,
} from "@pitikaconsole/shared";
import type { TestClient } from "../test/helpers.js";
import { FakeClock, login, setupAdmin, testApp, giveVaultAccess } from "../test/helpers.js";
import { generateKeyPair, startTestSshServer } from "../test/ssh-server.js";
import type { TestSshServer } from "../test/ssh-server.js";
import {
  dockerStreamlocal,
  fakeExec,
  fakeSystemState,
  startFakeDocker,
} from "../test/fake-services.js";
import type { FakeDocker, FakeSystemState } from "../test/fake-services.js";

const PASSWORD = "device-pass-123";
const DEPLOY_KEY = generateKeyPair();
const cleanup: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

interface Harness {
  app: FastifyInstance;
  clock: FakeClock;
  admin: TestClient;
  base: string;
  device: TestSshServer;
  state: FakeSystemState;
  docker: FakeDocker;
}

async function harness(overrides: Parameters<typeof testApp>[0] = {}): Promise<Harness> {
  const state = fakeSystemState();
  const docker = await startFakeDocker();
  cleanup.push(() => docker.close());
  const device = await startTestSshServer(
    [
      { username: "alice", password: PASSWORD },
      { username: "deploy", publicKey: DEPLOY_KEY.publicKey },
    ],
    {
      exec: fakeExec(state),
      streamlocal: dockerStreamlocal(docker),
    },
  );
  cleanup.push(() => device.close());
  const clock = new FakeClock();
  const app = await testApp({ now: clock.now, ...overrides });
  cleanup.push(() => app.close());
  await app.listen({ host: "127.0.0.1", port: 0 });
  const port = (app.server.address() as AddressInfo).port;
  const { client: admin } = await setupAdmin(app, clock);
  return { app, clock, admin, base: `127.0.0.1:${String(port)}`, device, state, docker };
}

async function addDevice(
  h: Harness,
  options: {
    osType?: string;
    ssh?: Record<string, unknown>;
    docker?: Record<string, unknown> | null;
    trust?: boolean;
  } = {},
): Promise<{ deviceId: string; ssh: string; docker: string | null }> {
  const cred = await h.admin.post("/api/v1/credentials", {
    label: "alice",
    username: "alice",
    secretType: "password",
    secret: PASSWORD,
  });
  expect(cred.statusCode).toBe(201);
  const credentialId = cred.json<{ id: string }>().id;
  const connections: Record<string, unknown>[] = [
    { protocol: "ssh", port: h.device.port, credentialId, options: options.ssh ?? {} },
  ];
  if (options.docker !== null && options.docker !== undefined) {
    connections.push({ protocol: "docker", options: options.docker });
  }
  const response = await h.admin.post("/api/v1/devices", {
    name: "pitika-host",
    host: "127.0.0.1",
    osType: options.osType ?? "linux",
    connections,
  });
  expect(response.statusCode, response.body).toBe(201);
  const device = response.json<{ id: string; connections: { id: string; protocol: string }[] }>();
  if (options.trust !== false) {
    h.app.ctx.hostKeys.trust("127.0.0.1", h.device.port, h.device.hostKey, device.id);
  }
  return {
    deviceId: device.id,
    ssh: device.connections.find((c) => c.protocol === "ssh")?.id ?? "",
    docker: device.connections.find((c) => c.protocol === "docker")?.id ?? null,
  };
}

class LogSocket {
  readonly messages: ServiceLogServerMessage[] = [];
  closeCode: number | null = null;
  constructor(readonly socket: WebSocket) {
    socket.on("message", (data) => {
      const parsed = parseServiceLogMessage((data as Buffer).toString("utf8"));
      if (parsed.ok) this.messages.push(parsed.message);
    });
    socket.on("close", (code) => {
      this.closeCode = code;
    });
  }
  get lines(): string[] {
    return this.messages.flatMap((m) => (m.type === "lines" ? m.lines : []));
  }
  async until(predicate: () => boolean, what: string, timeoutMs = 8000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() > deadline) {
        throw new Error(
          `Timed out waiting for ${what}: ${JSON.stringify(this.messages)} close=${String(this.closeCode)}`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}

function openLogs(
  h: Harness,
  token: string,
  origin = `http://${h.base}`,
): Promise<LogSocket | number> {
  return new Promise((resolve) => {
    const socket = new WebSocket(`ws://${h.base}/api/v1/tunnels/logs?token=${token}`, {
      headers: { origin },
    });
    const wrapped = new LogSocket(socket);
    socket.once("open", () => {
      resolve(wrapped);
    });
    socket.once("unexpected-response", (_req, res) => {
      resolve(res.statusCode ?? 0);
    });
  });
}

async function until(predicate: () => boolean, what: string, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const auditRows = (h: Harness, action?: string) =>
  h.app.ctx.audit.list({ limit: 200, ...(action ? { action } : {}) }).items;

describe("services: systemd over SSH", () => {
  it("lists units, shows details, and runs audited actions", async () => {
    const h = await harness();
    const { ssh, deviceId } = await addDevice(h);

    const list = await h.admin.get(`/api/v1/services/${ssh}`);
    expect(list.statusCode, list.body).toBe(200);
    const body = list.json<ServiceListResponse>();
    expect(body.kind).toBe("systemd");
    expect(body.deviceId).toBe(deviceId);
    const names = body.items.map((i) => i.name);
    expect(names).toEqual([
      "broken.service",
      "cron.service",
      "ghost.service",
      "nginx.service",
      "ssh.service",
    ]);
    expect(body.items.find((i) => i.name === "broken.service")).toMatchObject({
      status: "failed",
      startup: "disabled",
    });
    expect(body.items.find((i) => i.name === "cron.service")).toMatchObject({
      status: "stopped",
      startup: "disabled",
    });
    expect(names).not.toContain("getty@.service");

    const details = await h.admin.get(`/api/v1/services/${ssh}/items/nginx.service`);
    expect(details.statusCode, details.body).toBe(200);
    const d = details.json<ServiceDetails>();
    expect(d.item).toMatchObject({ id: "nginx.service", status: "running", startup: "enabled" });
    expect(d.properties.MainPID).toBe("1234");
    expect(d.statusText).toContain("Active: active");

    expect((await h.admin.get(`/api/v1/services/${ssh}/items/nope.service`)).statusCode).toBe(404);

    // Confirmation flag is mandatory.
    const noConfirm = await h.admin.post(`/api/v1/services/${ssh}/items/nginx.service/actions`, {
      action: "stop",
    });
    expect(noConfirm.statusCode).toBe(400);

    const stop = await h.admin.post(`/api/v1/services/${ssh}/items/nginx.service/actions`, {
      action: "stop",
      confirm: true,
    });
    expect(stop.statusCode, stop.body).toBe(200);
    expect(stop.json()).toMatchObject({ ok: true, action: "stop", item: { status: "stopped" } });
    expect(h.state.units["nginx.service"]?.active).toBe("inactive");
    const cmd = h.device.execs.find((e) => e.command.includes("--no-ask-password stop"));
    expect(cmd?.command).toContain("systemctl --no-ask-password stop -- 'nginx.service'");
    expect(cmd?.command).not.toContain("sudo");

    const rows = auditRows(h, "service.stop");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      result: "success",
      deviceId,
      protocol: "ssh",
      target: "systemd:nginx.service",
      username: "admin",
    });
    // Never output contents.
    expect(JSON.stringify(rows[0]?.detail)).not.toContain("Active");

    const missing = await h.admin.post(`/api/v1/services/${ssh}/items/nope.service/actions`, {
      action: "start",
      confirm: true,
    });
    expect(missing.statusCode).toBe(404);
    expect(auditRows(h, "service.start")[0]).toMatchObject({
      result: "failure",
      detail: { error: "not_found" },
    });
  });

  it("rejects injection attempts before anything runs", async () => {
    const h = await harness();
    const { ssh } = await addDevice(h);
    const before = h.device.execs.length;
    for (const name of [
      "nginx.service; rm -rf /",
      "$(reboot).service",
      "-H.service",
      "a'b.service",
      "nginx",
      "foo@.service",
      "x`id`.service",
    ]) {
      const encoded = encodeURIComponent(name);
      const action = await h.admin.post(`/api/v1/services/${ssh}/items/${encoded}/actions`, {
        action: "restart",
        confirm: true,
      });
      expect(action.statusCode, name).toBe(400);
      expect(action.json()).toMatchObject({ error: { code: "config_invalid" } });
      expect((await h.admin.get(`/api/v1/services/${ssh}/items/${encoded}`)).statusCode, name).toBe(
        400,
      );
      expect(
        (await h.admin.post(`/api/v1/services/${ssh}/items/${encoded}/logs`)).statusCode,
        name,
      ).toBe(400);
    }
    expect(h.device.execs.length).toBe(before);
    expect(auditRows(h, "service.restart").every((r) => r.result === "failure")).toBe(true);
    const bad = await h.admin.post(`/api/v1/services/${ssh}/items/nginx.service/actions`, {
      action: "rm",
      confirm: true,
    });
    expect(bad.statusCode).toBe(400);
  });

  it("uses sudo -n when asked and explains a password prompt", async () => {
    const h = await harness();
    const { ssh } = await addDevice(h, { ssh: { sudo: true } });
    h.state.sudoNeedsPassword = true;
    const failed = await h.admin.post(`/api/v1/services/${ssh}/items/nginx.service/actions`, {
      action: "restart",
      confirm: true,
    });
    expect(failed.statusCode).toBe(428);
    expect(failed.json()).toMatchObject({ error: { code: "sudo_password_required" } });
    expect(h.device.execs.at(-1)?.command).toContain("sudo -n systemctl --no-ask-password restart");
    expect(auditRows(h, "service.restart")[0]).toMatchObject({
      result: "failure",
      detail: { error: "sudo_password_required" },
    });

    h.state.sudoNeedsPassword = false;
    const ok = await h.admin.post(`/api/v1/services/${ssh}/items/nginx.service/actions`, {
      action: "restart",
      confirm: true,
    });
    expect(ok.statusCode, ok.body).toBe(200);
  });

  it("asks for the sudo password, uses it once over stdin, and never stores or logs it", async () => {
    const logs: string[] = [];
    const stream = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        logs.push(chunk.toString("utf8"));
        callback();
      },
    });
    const h = await harness({ logger: { ...loggerOptions({ logLevel: "debug" }), stream } });
    const { ssh } = await addDevice(h, { ssh: { sudo: true } });
    h.state.sudoNeedsPassword = true;
    const url = `/api/v1/services/${ssh}/items/cron.service/actions`;

    // 1) No password yet: sudo -n, 428, the UI shows the field.
    const first = await h.admin.post(url, { action: "start", confirm: true });
    expect(first.statusCode).toBe(428);
    expect(first.json()).toMatchObject({ error: { code: "sudo_password_required" } });
    expect(h.state.sudoStdin).toEqual([]);

    // 2) Wrong password: one attempt only, 422, sudo is not left waiting for a retry.
    const wrong = await h.admin.post(url, {
      action: "start",
      confirm: true,
      sudoPassword: "wrong-guess-789",
    });
    expect(wrong.statusCode, wrong.body).toBe(422);
    expect(wrong.json()).toMatchObject({ error: { code: "sudo_password_incorrect" } });
    expect(h.state.sudoStdin).toEqual(["wrong-guess-789"]);
    expect(h.state.units["cron.service"]?.active).toBe("inactive");

    // 3) Right password: piped to sudo -S, the command line never contains it.
    const ok = await h.admin.post(url, {
      action: "start",
      confirm: true,
      sudoPassword: h.state.sudoPassword,
    });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(h.state.units["cron.service"]?.active).toBe("active");
    expect(h.state.sudoStdin).toEqual(["wrong-guess-789", h.state.sudoPassword]);
    const command = h.device.execs.find((e) => e.command.includes("sudo -S"))?.command ?? "";
    expect(command).toContain("systemctl --no-ask-password start -- 'cron.service'");

    // Line breaks are refused before anything runs (no smuggled input).
    const smuggle = await h.admin.post(url, {
      action: "start",
      confirm: true,
      sudoPassword: "a\nreboot",
    });
    expect(smuggle.statusCode).toBe(400);

    const everything = [
      JSON.stringify(h.device.execs),
      JSON.stringify(auditRows(h)),
      first.body,
      wrong.body,
      ok.body,
      logs.join(""),
    ].join("\n");
    expect(logs.join("")).toContain("/actions");
    for (const secret of [h.state.sudoPassword, "wrong-guess-789", PASSWORD]) {
      expect(everything).not.toContain(secret);
    }
    expect(auditRows(h, "service.start").map((r) => r.detail)).toEqual([
      expect.objectContaining({ kind: "systemd" }),
      expect.objectContaining({ error: "sudo_password_incorrect" }),
      expect.objectContaining({ error: "sudo_password_required" }),
    ]);
  });

  it("does not send a typed password when sudo does not ask (NOPASSWD rules)", async () => {
    const h = await harness();
    const { ssh } = await addDevice(h, { ssh: { sudo: true } });
    h.state.sudoNeedsPassword = false;
    const ok = await h.admin.post(`/api/v1/services/${ssh}/items/cron.service/actions`, {
      action: "start",
      confirm: true,
      sudoPassword: "not-needed-000",
    });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(h.state.sudoStdin).toEqual([]);
  });

  it("ignores a typed password when the connection does not use sudo", async () => {
    const h = await harness();
    const { ssh } = await addDevice(h);
    const ok = await h.admin.post(`/api/v1/services/${ssh}/items/cron.service/actions`, {
      action: "start",
      confirm: true,
      sudoPassword: "ignored-111",
    });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(h.device.execs.some((e) => e.command.includes("sudo"))).toBe(false);
  });

  it("can give sudo the SSH credential's password, and falls back to the prompt", async () => {
    const h = await harness();
    const { ssh } = await addDevice(h, { ssh: { sudo: true, sudoUseCredential: true } });
    h.state.sudoNeedsPassword = true;
    const url = `/api/v1/services/${ssh}/items/cron.service/actions`;

    // The login password is also the sudo password (the usual case).
    h.state.sudoPassword = PASSWORD;
    const ok = await h.admin.post(url, { action: "start", confirm: true });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(h.state.sudoStdin).toEqual([PASSWORD]);
    expect(ok.body).not.toContain(PASSWORD);

    // sudo rejects it: ask the user instead (428, not "incorrect", since they typed nothing).
    h.state.sudoPassword = "different-sudo-pw";
    const rejected = await h.admin.post(url, { action: "stop", confirm: true });
    expect(rejected.statusCode).toBe(428);
    const rejectedError = rejected.json<{ error: { code: string; message: string } }>().error;
    expect(rejectedError.code).toBe("sudo_password_required");
    expect(rejectedError.message).toContain("SSH credential");
    // A typed password wins over the credential.
    const typed = await h.admin.post(url, {
      action: "stop",
      confirm: true,
      sudoPassword: "different-sudo-pw",
    });
    expect(typed.statusCode, typed.body).toBe(200);
    expect(h.state.sudoStdin.at(-1)).toBe("different-sudo-pw");
    expect(JSON.stringify(auditRows(h))).not.toContain(PASSWORD);

    // Locked vault: 423 as everywhere else.
    h.app.ctx.vault.lock("manual");
    const locked = await h.admin.post(url, { action: "start", confirm: true });
    expect(locked.statusCode).toBe(423);
  });

  it("falls back to the prompt for key credentials", async () => {
    const h = await harness();
    const cred = await h.admin.post("/api/v1/credentials", {
      label: "deploy key",
      username: "deploy",
      secretType: "key",
      secret: DEPLOY_KEY.privateKey,
    });
    expect(cred.statusCode, cred.body).toBe(201);
    const response = await h.admin.post("/api/v1/devices", {
      name: "keyed",
      host: "127.0.0.1",
      osType: "linux",
      connections: [
        {
          protocol: "ssh",
          port: h.device.port,
          credentialId: cred.json<{ id: string }>().id,
          options: { sudo: true, sudoUseCredential: true },
        },
      ],
    });
    expect(response.statusCode, response.body).toBe(201);
    const device = response.json<{ id: string; connections: { id: string }[] }>();
    h.app.ctx.hostKeys.trust("127.0.0.1", h.device.port, h.device.hostKey, device.id);
    h.state.sudoNeedsPassword = true;
    const failed = await h.admin.post(
      `/api/v1/services/${device.connections[0]?.id ?? ""}/items/cron.service/actions`,
      { action: "start", confirm: true },
    );
    expect(failed.statusCode, failed.body).toBe(428);
    expect(h.device.execs.at(-1)?.command).toContain("sudo -n systemctl");
    expect(h.state.sudoStdin).toEqual([]);
  });

  it("explains polkit refusals without sudo", async () => {
    const h = await harness();
    const { ssh } = await addDevice(h);
    h.state.allowWithoutSudo = false;
    const refused = await h.admin.post(`/api/v1/services/${ssh}/items/nginx.service/actions`, {
      action: "start",
      confirm: true,
    });
    expect(refused.statusCode).toBe(502);
    expect(refused.json()).toMatchObject({ error: { code: "permission_denied" } });
  });

  it("enforces roles, the vault lock and trusted host keys", async () => {
    const h = await harness();
    const { ssh } = await addDevice(h);
    const createdViewer = await h.admin.post("/api/v1/users", {
      username: "viewer1",
      password: "Viewer-Strong-Pass-42",
      role: "viewer",
    });
    const viewer = await login(h.app, "viewer1", "Viewer-Strong-Pass-42", h.clock);
    await giveVaultAccess(h.admin, createdViewer.json<{ id: string }>().id, viewer);
    // Viewers may read the list and status, nothing else.
    expect((await viewer.get(`/api/v1/services/${ssh}`)).statusCode).toBe(200);
    expect((await viewer.get(`/api/v1/services/${ssh}/items/nginx.service`)).statusCode).toBe(200);
    const denied = await viewer.post(`/api/v1/services/${ssh}/items/nginx.service/actions`, {
      action: "stop",
      confirm: true,
    });
    expect(denied.statusCode).toBe(403);
    expect((await viewer.post(`/api/v1/services/${ssh}/items/nginx.service/logs`)).statusCode).toBe(
      403,
    );
    expect(h.state.units["nginx.service"]?.active).toBe("active");
    expect(auditRows(h, "access.denied").length).toBeGreaterThanOrEqual(2);

    // Unknown host key: refused with the fingerprint, nothing trusted automatically.
    const untrusted = await addDevice(h, { trust: false });
    h.app.ctx.hostKeys.delete(h.app.ctx.hostKeys.list()[0]?.id ?? "");
    const unknown = await h.admin.get(`/api/v1/services/${untrusted.ssh}`);
    expect(unknown.statusCode).toBe(409);
    expect(unknown.json()).toMatchObject({ error: { code: "hostkey_unknown" } });
    expect(unknown.json<{ error: { message: string } }>().error.message).toContain("SHA256:");
    expect(h.app.ctx.hostKeys.list()).toHaveLength(0);

    h.app.ctx.hostKeys.trust("127.0.0.1", h.device.port, h.device.hostKey, null);
    await h.admin.post("/api/v1/vault/lock");
    const locked = await h.admin.get(`/api/v1/services/${ssh}`);
    expect(locked.statusCode).toBe(423);
    expect(locked.json()).toMatchObject({ error: { code: "vault_locked" } });
    expect(
      (await h.admin.post(`/api/v1/services/${ssh}/items/nginx.service/logs`)).statusCode,
    ).toBe(423);
  });

  it("streams journalctl over a single-use ticket and stops it on close", async () => {
    const h = await harness();
    const { ssh } = await addDevice(h, { ssh: { sudo: true } });
    const ticket = await h.admin.post(`/api/v1/services/${ssh}/items/nginx.service/logs`);
    expect(ticket.statusCode, ticket.body).toBe(201);
    const { token } = ticket.json<{ token: string }>();

    expect(await openLogs(h, token, "http://evil.example")).toBe(403);
    const logs = await openLogs(h, token);
    if (typeof logs === "number") throw new Error(`HTTP ${String(logs)}`);
    await logs.until(() => logs.lines.length >= 2, "two log lines");
    expect(logs.lines[0]).toBe("2026-11-28T10:00:00+0000 nginx[1]: started");
    const exec = h.device.execs.find((e) => e.command.includes("journalctl"));
    expect(exec?.pty).toBe(true);
    expect(exec?.command).toContain("sudo -n journalctl");
    expect(exec?.command).toContain("-f -u 'nginx.service'");

    // Reuse of the same ticket fails.
    expect(await openLogs(h, token)).toBe(401);
    expect(await openLogs(h, "x".repeat(43))).toBe(401);

    expect(h.state.openLogChannels.size).toBe(1);
    logs.socket.close();
    await until(() => h.state.openLogChannels.size === 0, "remote log command to stop");
    await until(() => h.app.ctx.services.streamCount === 0, "stream bookkeeping");
    expect(auditRows(h, "service.logs")[0]).toMatchObject({
      result: "success",
      target: "systemd:nginx.service",
    });
  });

  it("asks for the sudo password for journalctl and sends it in the ticket request, not the URL", async () => {
    const h = await harness();
    const { ssh } = await addDevice(h, { ssh: { sudo: true } });
    h.state.sudoNeedsPassword = true;
    const url = `/api/v1/services/${ssh}/items/nginx.service/logs`;
    const open = async (body?: Record<string, unknown>) => {
      const ticket = await h.admin.post(url, body);
      expect(ticket.statusCode, ticket.body).toBe(201);
      expect(ticket.body).not.toContain("pass");
      const socket = await openLogs(h, ticket.json<{ token: string }>().token);
      if (typeof socket === "number") throw new Error(`HTTP ${String(socket)}`);
      return socket;
    };

    const missing = await open();
    await missing.until(() => missing.messages.some((m) => m.type === "error"), "error");
    expect(missing.messages.find((m) => m.type === "error")).toMatchObject({
      code: "sudo_password_required",
    });

    const wrong = await open({ sudoPassword: "nope-nope-321" });
    await wrong.until(() => wrong.messages.some((m) => m.type === "error"), "error");
    expect(wrong.messages.find((m) => m.type === "error")).toMatchObject({
      code: "sudo_password_incorrect",
    });
    await until(() => h.state.openLogChannels.size === 0, "no log command left running");

    const good = await open({ sudoPassword: h.state.sudoPassword });
    await good.until(() => good.lines.length >= 2, "two log lines");
    expect(good.lines).toEqual([
      "2026-11-28T10:00:00+0000 nginx[1]: started",
      "2026-11-28T10:00:01+0000 nginx[1]: listening on :80",
    ]);
    expect(h.state.sudoStdin).toEqual(["nope-nope-321", h.state.sudoPassword]);
    const exec = h.device.execs.filter((e) => e.command.includes("journalctl")).at(-1);
    expect(exec?.pty).toBe(true);
    expect(exec?.command).toContain("sudo -S -p");
    const seen = JSON.stringify([missing.messages, wrong.messages, good.messages]);
    expect(seen).not.toContain("pitika-sudo");
    expect(seen).not.toContain("Sorry");
    for (const secret of [h.state.sudoPassword, "nope-nope-321"]) {
      expect(seen).not.toContain(secret);
      expect(JSON.stringify(h.device.execs)).not.toContain(secret);
      expect(JSON.stringify(auditRows(h))).not.toContain(secret);
    }
    good.socket.close();
    await until(() => h.state.openLogChannels.size === 0, "remote log command to stop");
  });

  it("limits log streams per user and ends them on sign-out", async () => {
    const h = await harness();
    const { ssh } = await addDevice(h);
    const sockets = [];
    for (let i = 0; i < 5; i += 1) {
      const t = await h.admin.post(`/api/v1/services/${ssh}/items/nginx.service/logs`);
      expect(t.statusCode).toBe(201);
      const s = await openLogs(h, t.json<{ token: string }>().token);
      if (typeof s === "number") throw new Error(String(s));
      await s.until(() => s.lines.length > 0, "lines");
      sockets.push(s);
    }
    const sixth = await h.admin.post(`/api/v1/services/${ssh}/items/nginx.service/logs`);
    expect(sixth.statusCode).toBe(429);
    expect(sixth.json()).toMatchObject({ error: { code: "limit_reached" } });

    await h.admin.post("/api/v1/auth/logout");
    for (const s of sockets) await s.until(() => s.closeCode !== null, "close on logout");
    expect(sockets[0]?.messages.some((m) => m.type === "end")).toBe(true);
    await until(() => h.state.openLogChannels.size === 0, "remote commands stopped");
  });
});

describe('services: Sign in with "Ask every time"', () => {
  it("asks for a login, keeps it in memory for this session only, then lists", async () => {
    const h = await harness();
    const { ssh } = await addDevice(h, { ssh: {} });
    const patched = await h.admin.patch(`/api/v1/connections/${ssh}`, { signIn: "ask" });
    expect(patched.statusCode, patched.body).toBe(200);
    const needs = await h.admin.get(`/api/v1/services/${ssh}`);
    expect(needs.statusCode).toBe(409);
    expect(needs.json()).toMatchObject({
      error: { code: "login_required", details: { reason: "ask" } },
    });
    const wrong = await h.admin.post(`/api/v1/me/connection-sign-in/${ssh}`, {
      username: "alice",
      password: "not-the-password",
    });
    expect(wrong.statusCode).toBe(204);
    expect((await h.admin.get(`/api/v1/services/${ssh}`)).statusCode).toBeGreaterThanOrEqual(400);
    expect(
      (
        await h.admin.post(`/api/v1/me/connection-sign-in/${ssh}`, {
          username: "alice",
          password: PASSWORD,
        })
      ).statusCode,
    ).toBe(204);
    const list = await h.admin.get(`/api/v1/services/${ssh}`);
    expect(list.statusCode, list.body).toBe(200);
    // Cleared: asks again.
    expect((await h.admin.delete(`/api/v1/me/connection-sign-in/${ssh}`)).statusCode).toBe(204);
    expect((await h.admin.get(`/api/v1/services/${ssh}`)).statusCode).toBe(409);
    expect(JSON.stringify(h.app.ctx.audit.list({ limit: 500 }).items)).not.toContain(PASSWORD);
  });
});

describe("services: Windows over OpenSSH", () => {
  it("lists services, acts with PowerShell and follows events", async () => {
    const h = await harness();
    const { ssh } = await addDevice(h, { osType: "windows" });
    const list = await h.admin.get(`/api/v1/services/${ssh}`);
    expect(list.statusCode, list.body).toBe(200);
    const body = list.json<ServiceListResponse>();
    expect(body.kind).toBe("windows");
    expect(body.items).toEqual([
      expect.objectContaining({ id: "MSSQL$SQLEXPRESS", status: "stopped", startup: "Manual" }),
      expect.objectContaining({ id: "Spooler", description: "Print Spooler", status: "running" }),
    ]);
    expect(h.device.execs.at(-1)?.command).toMatch(
      /^powershell .*-EncodedCommand [A-Za-z0-9+/=]+$/,
    );

    const start = await h.admin.post(
      `/api/v1/services/${ssh}/items/${encodeURIComponent("MSSQL$SQLEXPRESS")}/actions`,
      { action: "start", confirm: true },
    );
    expect(start.statusCode, start.body).toBe(200);
    expect(start.json()).toMatchObject({ item: { id: "MSSQL$SQLEXPRESS", status: "running" } });
    expect(auditRows(h, "service.start")[0]).toMatchObject({ target: "windows:MSSQL$SQLEXPRESS" });

    const details = await h.admin.get(`/api/v1/services/${ssh}/items/Spooler`);
    expect(details.json<ServiceDetails>().properties.StartName).toBe("LocalSystem");

    const t = await h.admin.post(`/api/v1/services/${ssh}/items/Spooler/logs`);
    const logs = await openLogs(h, t.json<{ token: string }>().token);
    if (typeof logs === "number") throw new Error(String(logs));
    await logs.until(() => logs.lines.length >= 1, "event line");
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(logs.lines).toEqual([
      "2026-11-28T10:00:00+00:00 [Information] The Print Spooler service entered the running state.",
    ]);
    logs.socket.close();
    await until(() => h.state.openLogChannels.size === 0, "windows log loop stopped");

    const bad = await h.admin.post(
      `/api/v1/services/${ssh}/items/${encodeURIComponent("Spooler'; Stop-Computer; '")}/actions`,
      {
        action: "stop",
        confirm: true,
      },
    );
    expect(bad.statusCode).toBe(400);
  });
});

describe("services: Docker over SSH", () => {
  it("lists containers, inspects without env, acts and streams demuxed logs", async () => {
    const h = await harness();
    const { docker } = await addDevice(h, { docker: { mode: "ssh" } });
    if (docker === null) throw new Error("no docker connection");

    const list = await h.admin.get(`/api/v1/services/${docker}`);
    expect(list.statusCode, list.body).toBe(200);
    const body = list.json<ServiceListResponse>();
    expect(body.kind).toBe("docker");
    expect(body.items.map((i) => i.name)).toEqual(["pitika-engine", "pitika-nginx"]);
    expect(body.items[0]).toMatchObject({ status: "running", health: "healthy" });
    expect(body.items[1]).toMatchObject({
      status: "stopped",
      subState: "Exited (0) 5 minutes ago",
    });
    expect(h.device.streamlocals).toContain("/var/run/docker.sock");

    const id = "a".repeat(64);
    const details = await h.admin.get(`/api/v1/services/${docker}/items/${id}`);
    expect(details.statusCode, details.body).toBe(200);
    expect(details.body).not.toContain("supersecret");
    expect(details.json<ServiceDetails>().properties).toMatchObject({
      RestartPolicy: "unless-stopped",
      Ports: "127.0.0.1:4822->4822/tcp",
    });

    const start = await h.admin.post(`/api/v1/services/${docker}/items/pitika-nginx/actions`, {
      action: "start",
      confirm: true,
    });
    expect(start.statusCode, start.body).toBe(200);
    expect(start.json()).toMatchObject({ item: { name: "pitika-nginx", status: "running" } });
    expect(h.docker.requests).toContain("POST /containers/pitika-nginx/start");
    // Already running: Docker's 304 is still a success.
    const again = await h.admin.post(`/api/v1/services/${docker}/items/pitika-nginx/actions`, {
      action: "start",
      confirm: true,
    });
    expect(again.statusCode).toBe(200);
    expect(auditRows(h, "service.start")[0]).toMatchObject({
      protocol: "docker",
      target: "docker:pitika-nginx",
    });

    const missing = await h.admin.get(`/api/v1/services/${docker}/items/nothere`);
    expect(missing.statusCode).toBe(404);

    const t = await h.admin.post(`/api/v1/services/${docker}/items/${id}/logs`);
    const logs = await openLogs(h, t.json<{ token: string }>().token);
    if (typeof logs === "number") throw new Error(String(logs));
    await logs.until(() => logs.lines.length >= 2, "docker log lines");
    expect(logs.lines[1]).toBe(
      "2026-11-28T10:00:01Z engine[1]: Listening on host 0.0.0.0, port 4822",
    );
    expect(h.docker.openLogs.size).toBe(1);
    logs.socket.close();
    await until(() => h.docker.openLogs.size === 0, "docker log request closed");
  });

  it("explains a refused socket forward", async () => {
    const h = await harness();
    const { docker } = await addDevice(h, {
      docker: { mode: "ssh", socketPath: "/run/other.sock" },
    });
    const list = await h.admin.get(`/api/v1/services/${docker ?? ""}`);
    expect(list.statusCode).toBe(502);
    expect(list.json()).toMatchObject({ error: { code: "docker_unavailable" } });
  });

  it("explains that a WinRM connection needs a credential", async () => {
    const h = await harness();
    const response = await h.admin.post("/api/v1/devices", {
      name: "win",
      host: "127.0.0.1",
      osType: "windows",
      connections: [{ protocol: "winrm" }],
    });
    const id = response.json<{ connections: { id: string }[] }>().connections[0]?.id ?? "";
    const list = await h.admin.get(`/api/v1/services/${id}`);
    expect(list.statusCode).toBe(400);
    expect(list.json<{ error: { message: string } }>().error.message).toContain(
      "WinRM needs a credential",
    );
  });
});

describe("audit log filters", () => {
  it("filters by result and date range", async () => {
    const h = await harness();
    const all = (await h.admin.get("/api/v1/audit?limit=200")).json<{
      items: { ts: string; result: string }[];
    }>();
    expect(all.items.length).toBeGreaterThan(0);
    const denied = await h.admin.get("/api/v1/audit?result=denied");
    expect(denied.statusCode).toBe(200);
    h.clock.advance(3_600_000);
    const cut = new Date(h.clock.now()).toISOString();
    h.app.ctx.audit.record({ action: "test.later", result: "failure" });
    const later = (await h.admin.get(`/api/v1/audit?from=${encodeURIComponent(cut)}`)).json<{
      items: { action: string }[];
    }>();
    expect(later.items.map((i) => i.action)).toContain("test.later");
    expect(
      later.items.every((i) => i.action === "test.later" || i.action === "access.denied"),
    ).toBe(true);
    const before = (
      await h.admin.get(`/api/v1/audit?to=${encodeURIComponent(cut)}&limit=200`)
    ).json<{
      items: { action: string }[];
    }>();
    expect(before.items.map((i) => i.action)).not.toContain("test.later");
    const failures = (await h.admin.get("/api/v1/audit?result=failure")).json<{
      items: { result: string }[];
    }>();
    expect(failures.items.every((i) => i.result === "failure")).toBe(true);
    expect((await h.admin.get("/api/v1/audit?result=maybe")).statusCode).toBe(400);
    h.app.ctx.audit.record({ action: "service.stop", result: "success" });
    h.app.ctx.audit.record({ action: "serviceXstop", result: "success" });
    const prefixed = (await h.admin.get("/api/v1/audit?action=service.*")).json<{
      items: { action: string }[];
    }>();
    expect(prefixed.items.map((i) => i.action)).toEqual(["service.stop"]);
    const underscore = (await h.admin.get("/api/v1/audit?action=service_*")).json<{
      items: unknown[];
    }>();
    expect(underscore.items).toHaveLength(0);
    expect((await h.admin.get("/api/v1/audit?from=yesterday")).statusCode).toBe(400);
  });
});
