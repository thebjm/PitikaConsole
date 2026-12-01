// End-to-end SSH tests: the real app on a loopback port, a real WebSocket client, and in-process
// ssh2 servers standing in for the device and the jump host.
import type { AddressInfo } from "node:net";
import { readFileSync, writeFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { FastifyInstance } from "fastify";
import { WebSocket } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { parseAsciicast, parseSshServerMessage } from "@pitikaconsole/shared";
import type { SshServerMessage } from "@pitikaconsole/shared";
import { sshHostKeys } from "../db/schema.js";
import type { TestClient } from "../test/helpers.js";
import { FakeClock, login, setupAdmin, testApp } from "../test/helpers.js";
import { generateKeyPair, startTestSshServer } from "../test/ssh-server.js";
import type { TestSshServer } from "../test/ssh-server.js";

const PASSWORD = "device-pass-123";
const cleanup: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

class Tunnel {
  readonly messages: SshServerMessage[] = [];
  output = "";
  closeCode: number | null = null;
  private waiters: (() => void)[] = [];

  constructor(readonly socket: WebSocket) {
    socket.on("message", (data, isBinary) => {
      const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      if (isBinary) this.output += buffer.toString("utf8");
      else {
        const parsed = parseSshServerMessage(buffer.toString("utf8"));
        if (parsed.ok) this.messages.push(parsed.message);
      }
      this.notify();
    });
    socket.on("close", (code) => {
      this.closeCode = code;
      this.notify();
    });
  }

  private notify(): void {
    for (const waiter of this.waiters.splice(0)) waiter();
  }

  async until(predicate: () => boolean, what: string, timeoutMs = 8000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() > deadline) {
        throw new Error(
          `Timed out waiting for ${what}; messages=${JSON.stringify(this.messages)} output=${JSON.stringify(this.output)} close=${String(this.closeCode)}`,
        );
      }
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
        setTimeout(resolve, 100);
      });
    }
  }

  message<T extends SshServerMessage["type"]>(
    type: T,
  ): Extract<SshServerMessage, { type: T }> | undefined {
    return this.messages.find((m) => m.type === type) as
      Extract<SshServerMessage, { type: T }> | undefined;
  }

  has(predicate: (m: SshServerMessage) => boolean): boolean {
    return this.messages.some(predicate);
  }

  sendJson(value: unknown): void {
    this.socket.send(JSON.stringify(value));
  }

  type(text: string): void {
    this.socket.send(Buffer.from(text), { binary: true });
  }
}

interface Harness {
  app: FastifyInstance;
  clock: FakeClock;
  admin: TestClient;
  base: string;
  device: TestSshServer;
}

async function harness(env: Record<string, string> = {}): Promise<Harness> {
  const device = await startTestSshServer([
    { username: "alice", password: PASSWORD },
    { username: "deploy", publicKey: keyPair.publicKey },
  ]);
  cleanup.push(() => device.close());
  const clock = new FakeClock();
  const app = await testApp({ now: clock.now, env });
  cleanup.push(() => app.close());
  await app.listen({ host: "127.0.0.1", port: 0 });
  const port = (app.server.address() as AddressInfo).port;
  const { client: admin } = await setupAdmin(app, clock);
  return { app, clock, admin, base: `127.0.0.1:${String(port)}`, device };
}

const keyPair = generateKeyPair();

async function credential(
  client: TestClient,
  body: { label: string; username: string; secretType: "password" | "key"; secret: string },
): Promise<string> {
  const response = await client.post("/api/v1/credentials", body);
  expect(response.statusCode).toBe(201);
  return response.json<{ id: string }>().id;
}

async function sshDevice(
  client: TestClient,
  name: string,
  port: number,
  credentialId: string,
  options: Record<string, unknown> = {},
): Promise<{ deviceId: string; connectionId: string }> {
  const response = await client.post("/api/v1/devices", {
    name,
    host: "127.0.0.1",
    osType: "linux",
    connections: [{ protocol: "ssh", port, credentialId, options }],
  });
  expect(response.statusCode, response.body).toBe(201);
  const device = response.json<{ id: string; connections: { id: string }[] }>();
  return { deviceId: device.id, connectionId: device.connections[0]?.id ?? "" };
}

async function openSession(h: Harness, client: TestClient, connectionId: string) {
  const response = await client.post("/api/v1/sessions", { connectionId });
  expect(response.statusCode, response.body).toBe(201);
  return response.json<{ session: { id: string }; token: string }>();
}

function tunnel(h: Harness, token: string, size = "&cols=100&rows=30"): Promise<Tunnel> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://${h.base}/api/v1/tunnels/ssh?token=${token}${size}`, {
      headers: { origin: `http://${h.base}` },
    });
    const t = new Tunnel(socket);
    socket.once("open", () => {
      resolve(t);
    });
    socket.once("unexpected-response", (_req, res) => {
      reject(new Error(`HTTP ${String(res.statusCode)}`));
    });
    socket.once("error", reject);
  });
}

/** Open a session and accept every host key prompt; resolves when the shell is ready. */
async function connectReady(h: Harness, client: TestClient, connectionId: string) {
  const opened = await openSession(h, client, connectionId);
  const t = await tunnel(h, opened.token);
  const answered = new Set<string>();
  await t.until(() => {
    for (const m of t.messages) {
      if (m.type === "hostkey.prompt" && !answered.has(`${m.role}:${m.fingerprint}`)) {
        answered.add(`${m.role}:${m.fingerprint}`);
        t.sendJson({ type: "hostkey.answer", accept: true });
      }
    }
    return t.has((m) => m.type === "status" && m.state === "ready") || t.closeCode !== null;
  }, "ready");
  expect(t.closeCode, JSON.stringify(t.messages)).toBeNull();
  await t.until(() => t.output.includes("welcome"), "banner");
  return { t, sessionId: opened.session.id, token: opened.token };
}

async function auditActions(
  client: TestClient,
): Promise<{ action: string; result: string; detail: unknown }[]> {
  const response = await client.get("/api/v1/audit?limit=200");
  return response.json<{ items: { action: string; result: string; detail: unknown }[] }>().items;
}

describe("SSH terminal tunnel", () => {
  it("asks about an unknown host key, connects with a password and bridges the shell", async () => {
    const h = await harness();
    const cred = await credential(h.admin, {
      label: "alice",
      username: "alice",
      secretType: "password",
      secret: PASSWORD,
    });
    const { connectionId } = await sshDevice(h.admin, "box", h.device.port, cred);

    const opened = await openSession(h, h.admin, connectionId);
    expect(JSON.stringify(opened)).not.toContain(PASSWORD);
    const t = await tunnel(h, opened.token);
    await t.until(() => t.message("hostkey.prompt") !== undefined, "host key prompt");
    const prompt = t.message("hostkey.prompt");
    expect(prompt).toMatchObject({
      role: "target",
      host: "127.0.0.1",
      port: h.device.port,
      algorithm: "ssh-ed25519",
    });
    expect(prompt?.fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
    t.sendJson({ type: "hostkey.answer", accept: true });
    await t.until(() => t.has((m) => m.type === "status" && m.state === "ready"), "ready");
    await t.until(() => t.output.includes("welcome to the test shell"), "banner");
    expect(h.device.sizes[0]).toEqual({ cols: 100, rows: 30 });

    t.type("hello\r");
    await t.until(() => t.output.includes("you typed: hello"), "echo");
    t.sendJson({ type: "resize", cols: 132, rows: 40 });
    await t.until(() => h.device.sizes.some((s) => s.cols === 132 && s.rows === 40), "resize");
    t.type("size\r");
    await t.until(() => t.output.includes("size 132x40"), "size");
    t.sendJson({ type: "ping" });
    await t.until(() => t.message("pong") !== undefined, "pong");

    // The token was single-use.
    await expect(tunnel(h, opened.token)).rejects.toThrow("HTTP 401");

    // The session is listed, then the shell exits and the tunnel closes cleanly.
    const listed = (await h.admin.get("/api/v1/sessions")).json<{
      items: { id: string; state: string }[];
    }>();
    expect(listed.items).toEqual([
      expect.objectContaining({ id: opened.session.id, state: "ready" }),
    ]);
    t.type("exit\r");
    await t.until(() => t.closeCode !== null, "close");
    expect(t.message("exit")).toMatchObject({ code: 0 });
    expect(t.closeCode).toBe(1000);
    expect((await h.admin.get("/api/v1/sessions")).json<{ items: unknown[] }>().items).toEqual([]);

    // Host key stored, second connection does not prompt.
    const keys = (await h.admin.get("/api/v1/host-keys")).json<{
      items: { fingerprint: string }[];
    }>();
    expect(keys.items).toHaveLength(1);
    expect(keys.items[0]?.fingerprint).toBe(prompt?.fingerprint);
    const again = await connectReady(h, h.admin, connectionId);
    expect(again.t.message("hostkey.prompt")).toBeUndefined();
    again.t.socket.close();
    await again.t.until(() => again.t.closeCode !== null, "closed");

    const actions = await auditActions(h.admin);
    const names = actions.map((a) => `${a.action}:${a.result}`);
    expect(names).toEqual(
      expect.arrayContaining([
        "hostkey.trust:success",
        "session.open:success",
        "session.close:success",
      ]),
    );
    const closes = actions.filter((a) => a.action === "session.close").map((a) => a.detail);
    expect(closes).toContainEqual(expect.objectContaining({ reason: "shell exited" }));
    expect(closes).toContainEqual(expect.objectContaining({ reason: "browser closed the tab" }));
    // Nothing typed into the terminal and no secret ends up in the audit log.
    const auditText = JSON.stringify(actions);
    expect(auditText).not.toContain(PASSWORD);
    expect(auditText).not.toContain("hello");
  });

  it("refuses a changed host key, and a rejected prompt does not store the key", async () => {
    const h = await harness();
    const cred = await credential(h.admin, {
      label: "alice",
      username: "alice",
      secretType: "password",
      secret: PASSWORD,
    });
    const { connectionId } = await sshDevice(h.admin, "box", h.device.port, cred);

    // Rejecting the prompt ends the attempt and stores nothing.
    const first = await openSession(h, h.admin, connectionId);
    const t1 = await tunnel(h, first.token);
    await t1.until(() => t1.message("hostkey.prompt") !== undefined, "prompt");
    t1.sendJson({ type: "hostkey.answer", accept: false });
    await t1.until(() => t1.closeCode !== null, "close");
    expect(t1.message("error")).toMatchObject({ code: "hostkey_rejected" });
    expect((await h.admin.get("/api/v1/host-keys")).json<{ items: unknown[] }>().items).toEqual([]);

    // Trust it, then pretend the device's key changed.
    const ok = await connectReady(h, h.admin, connectionId);
    ok.t.socket.close();
    h.app.ctx.db
      .update(sshHostKeys)
      .set({
        keyBase64: Buffer.from("not the real key").toString("base64"),
        fingerprint: "SHA256:previously-trusted",
      })
      .run();
    const second = await openSession(h, h.admin, connectionId);
    const t2 = await tunnel(h, second.token);
    await t2.until(() => t2.closeCode !== null, "close");
    const error = t2.message("error");
    expect(error).toMatchObject({ code: "hostkey_mismatch" });
    expect(error?.message).toContain("CHANGED");
    expect(error?.received).toMatch(/^SHA256:/);
    expect(error?.expected).toBe("SHA256:previously-trusted");
    expect(t2.message("hostkey.prompt")).toBeUndefined();
    expect(h.device.authAttempts.filter((a) => a.ok)).toHaveLength(1);

    // Only an admin can forget the key; afterwards the prompt comes back.
    const keys = (await h.admin.get("/api/v1/host-keys")).json<{ items: { id: string }[] }>();
    const keyId = keys.items[0]?.id ?? "";
    expect((await h.admin.delete(`/api/v1/host-keys/${keyId}`)).statusCode).toBe(204);
    const third = await openSession(h, h.admin, connectionId);
    const t3 = await tunnel(h, third.token);
    await t3.until(() => t3.message("hostkey.prompt") !== undefined, "prompt again");
    t3.socket.close();

    const names = (await auditActions(h.admin)).map((a) => `${a.action}:${a.result}`);
    expect(names).toEqual(
      expect.arrayContaining([
        "hostkey.reject:denied",
        "hostkey.mismatch:failure",
        "session.open:failure",
        "hostkey.delete:success",
      ]),
    );
  });

  it("authenticates with a private key and reports wrong passwords", async () => {
    const h = await harness();
    const keyCred = await credential(h.admin, {
      label: "deploy key",
      username: "deploy",
      secretType: "key",
      secret: keyPair.privateKey,
    });
    const { connectionId } = await sshDevice(h.admin, "keybox", h.device.port, keyCred);
    const ready = await connectReady(h, h.admin, connectionId);
    expect(h.device.authAttempts).toContainEqual({
      method: "publickey",
      username: "deploy",
      ok: true,
    });
    ready.t.socket.close();

    const badCred = await credential(h.admin, {
      label: "bad",
      username: "alice",
      secretType: "password",
      secret: "wrong",
    });
    const bad = await sshDevice(h.admin, "badbox", h.device.port, badCred);
    const opened = await openSession(h, h.admin, bad.connectionId);
    const t = await tunnel(h, opened.token);
    await t.until(() => t.closeCode !== null, "close");
    expect(t.message("error")).toMatchObject({ code: "auth_failed" });
    expect(t.message("error")?.message).toContain('user "alice"');
  });

  it("goes through a jump host (ProxyJump) and verifies both host keys", async () => {
    const h = await harness();
    const jump = await startTestSshServer([{ username: "jumper", password: "jump-pass-1" }]);
    cleanup.push(() => jump.close());
    const jumpCred = await credential(h.admin, {
      label: "jumper",
      username: "jumper",
      secretType: "password",
      secret: "jump-pass-1",
    });
    const targetCred = await credential(h.admin, {
      label: "alice",
      username: "alice",
      secretType: "password",
      secret: PASSWORD,
    });
    const bastion = await sshDevice(h.admin, "bastion", jump.port, jumpCred);
    const target = await sshDevice(h.admin, "inner", h.device.port, targetCred, {
      jumpHost: { connectionId: bastion.connectionId },
    });

    const opened = await openSession(h, h.admin, target.connectionId);
    const t = await tunnel(h, opened.token);
    await t.until(() => t.message("hostkey.prompt") !== undefined, "jump prompt");
    expect(t.message("hostkey.prompt")).toMatchObject({ role: "jump", port: jump.port });
    t.sendJson({ type: "hostkey.answer", accept: true });
    await t.until(
      () => t.messages.filter((m) => m.type === "hostkey.prompt").length === 2,
      "target prompt",
    );
    expect(t.messages.filter((m) => m.type === "hostkey.prompt")[1]).toMatchObject({
      role: "target",
      port: h.device.port,
    });
    t.sendJson({ type: "hostkey.answer", accept: true });
    await t.until(() => t.output.includes("welcome"), "banner");
    expect(jump.forwards).toEqual([{ host: "127.0.0.1", port: h.device.port }]);
    const listed = (await h.admin.get("/api/v1/sessions")).json<{
      items: { jumpHost: string | null }[];
    }>();
    expect(listed.items[0]?.jumpHost).toContain("bastion");
    t.socket.close();

    // Inline jump host with a credential.
    const inline = await sshDevice(h.admin, "inner2", h.device.port, targetCred, {
      jumpHost: { host: "127.0.0.1", port: jump.port, credentialId: jumpCred },
    });
    const second = await connectReady(h, h.admin, inline.connectionId);
    expect(second.t.message("hostkey.prompt")).toBeUndefined();
    second.t.socket.close();
  });
});

describe('SSH with "Sign in with" modes', () => {
  it("connects with a typed login (Ask every time) and a personal-vault login", async () => {
    const h = await harness();
    const created = await h.admin.post("/api/v1/devices", {
      name: "ask-box",
      host: "127.0.0.1",
      osType: "linux",
      connections: [
        { protocol: "ssh", port: h.device.port, signIn: "ask" },
        { protocol: "ssh", port: h.device.port, signIn: "personal" },
      ],
    });
    expect(created.statusCode, created.body).toBe(201);
    const [ask, personal] = created.json<{ connections: { id: string }[] }>().connections;
    if (ask === undefined || personal === undefined) throw new Error("connections");
    expect((await h.admin.post("/api/v1/sessions", { connectionId: ask.id })).statusCode).toBe(409);
    const opened = await h.admin.post("/api/v1/sessions", {
      connectionId: ask.id,
      login: { username: "alice", password: PASSWORD },
    });
    expect(opened.statusCode, opened.body).toBe(201);
    const t = await tunnel(h, opened.json<{ token: string }>().token);
    await t.until(() => t.message("hostkey.prompt") !== undefined, "host key prompt");
    t.sendJson({ type: "hostkey.answer", accept: true });
    await t.until(() => t.has((m) => m.type === "status" && m.state === "ready"), "ready");
    t.socket.close();
    await t.until(() => t.closeCode !== null, "closed");

    const mine = await h.admin.post("/api/v1/me/credentials", {
      label: "my alice",
      username: "alice",
      secretType: "password",
      secret: PASSWORD,
    });
    expect(mine.statusCode, mine.body).toBe(201);
    const pick = await h.admin.post("/api/v1/sessions", {
      connectionId: personal.id,
      personalCredentialId: mine.json<{ id: string }>().id,
    });
    expect(pick.statusCode, pick.body).toBe(201);
    const t2 = await tunnel(h, pick.json<{ token: string }>().token);
    await t2.until(() => t2.has((m) => m.type === "status" && m.state === "ready"), "ready 2");
    await t2.until(() => t2.output.includes("welcome"), "banner");
    t2.socket.close();
    await t2.until(() => t2.closeCode !== null, "closed 2");

    const actions = await auditActions(h.admin);
    const opens = actions.filter((a) => a.action === "session.open" && a.result === "success");
    expect(opens.map((a) => (a.detail as { signIn?: string }).signIn)).toEqual(
      expect.arrayContaining(["ask", "personal"]),
    );
    expect(JSON.stringify(actions)).not.toContain(PASSWORD);
  });
});

describe("SSH sessions: roles, limits and lifecycle", () => {
  it("lets viewers read nothing session-related and checks config and vault before connecting", async () => {
    const h = await harness({ PITIKA_SSH_MAX_SESSIONS_PER_USER: "2" });
    const cred = await credential(h.admin, {
      label: "alice",
      username: "alice",
      secretType: "password",
      secret: PASSWORD,
    });
    const { connectionId } = await sshDevice(h.admin, "box", h.device.port, cred);

    await h.admin.post("/api/v1/users", {
      username: "viewer1",
      password: "Viewer-Strong-Pass-42",
      role: "viewer",
    });
    const viewer = await login(h.app, "viewer1", "Viewer-Strong-Pass-42", h.clock);
    expect((await viewer.post("/api/v1/sessions", { connectionId })).statusCode).toBe(403);
    expect((await viewer.get("/api/v1/sessions")).statusCode).toBe(403);
    expect((await viewer.get("/api/v1/host-keys")).statusCode).toBe(403);

    // Connection without a credential: refused before any network traffic.
    const device = await h.admin.post("/api/v1/devices", {
      name: "nocred",
      host: "127.0.0.1",
      osType: "linux",
      connections: [{ protocol: "ssh", port: h.device.port }],
    });
    const noCred = device.json<{ connections: { id: string }[] }>().connections[0]?.id ?? "";
    const refused = await h.admin.post("/api/v1/sessions", { connectionId: noCred });
    expect(refused.statusCode).toBe(400);
    expect(refused.json()).toMatchObject({ error: { code: "config_invalid" } });

    // Per-user limit.
    await openSession(h, h.admin, connectionId);
    await openSession(h, h.admin, connectionId);
    expect((await h.admin.post("/api/v1/sessions", { connectionId })).statusCode).toBe(429);
    for (const s of (await h.admin.get("/api/v1/sessions")).json<{ items: { id: string }[] }>()
      .items) {
      expect((await h.admin.delete(`/api/v1/sessions/${s.id}`)).statusCode).toBe(204);
    }

    // Locked vault: 423.
    await h.admin.post("/api/v1/vault/lock");
    const locked = await h.admin.post("/api/v1/sessions", { connectionId });
    expect(locked.statusCode).toBe(423);
  });

  it("closes the tunnel when the user signs out, and rejects foreign origins", async () => {
    const h = await harness();
    const cred = await credential(h.admin, {
      label: "alice",
      username: "alice",
      secretType: "password",
      secret: PASSWORD,
    });
    const { connectionId } = await sshDevice(h.admin, "box", h.device.port, cred);

    const opened = await openSession(h, h.admin, connectionId);
    const foreign = new WebSocket(`ws://${h.base}/api/v1/tunnels/ssh?token=${opened.token}`, {
      headers: { origin: "http://evil.example" },
    });
    const status = await new Promise<number>((resolve) => {
      foreign.once("unexpected-response", (_req, res) => {
        resolve(res.statusCode ?? 0);
      });
    });
    expect(status).toBe(403);

    const ready = await connectReady(h, h.admin, connectionId);
    await h.admin.post("/api/v1/auth/logout");
    await ready.t.until(() => ready.t.closeCode !== null, "close on logout");
    expect(ready.t.closeCode).toBe(4401);
  });
});

describe("SFTP browser", () => {
  it("lists, uploads, downloads, renames and deletes with limits and ownership", async () => {
    const h = await harness({ PITIKA_SFTP_MAX_UPLOAD_MB: "1" });
    const cred = await credential(h.admin, {
      label: "alice",
      username: "alice",
      secretType: "password",
      secret: PASSWORD,
    });
    const { connectionId } = await sshDevice(h.admin, "box", h.device.port, cred);
    const home = join(h.device.root, "home", "alice");
    mkdirSync(join(home, "docs"));
    writeFileSync(join(home, "notes.txt"), "hello from the device\n");

    // No ready session yet.
    const pending = await openSession(h, h.admin, connectionId);
    expect((await h.admin.get(`/api/v1/sftp/${pending.session.id}/list`)).statusCode).toBe(409);
    await h.admin.delete(`/api/v1/sessions/${pending.session.id}`);

    const { sessionId, t } = await connectReady(h, h.admin, connectionId);
    const sftp = `/api/v1/sftp/${sessionId}`;

    expect((await h.admin.get("/api/v1/sftp/limits")).json()).toEqual({
      maxUploadBytes: 1024 * 1024,
      maxDownloadBytes: 2048 * 1024 * 1024,
    });
    const list = (await h.admin.get(`${sftp}/list`)).json<{
      path: string;
      parent: string;
      entries: { name: string; type: string; size: number; permissions: string }[];
    }>();
    expect(list.path).toBe("/home/alice");
    expect(list.parent).toBe("/home");
    expect(list.entries.map((e) => `${e.type}:${e.name}`)).toEqual([
      "directory:docs",
      "file:notes.txt",
    ]);
    expect(list.entries[1]).toMatchObject({ size: 22 });

    // Upload, refuse to overwrite unless asked, download the same bytes.
    const payload = Buffer.from("uploaded \u00e9 bytes\n");
    const upload = (name: string, body: Buffer, extra = "") =>
      h.admin.request({
        method: "POST",
        url: `${sftp}/upload?path=${encodeURIComponent("~/docs")}&name=${encodeURIComponent(name)}${extra}`,
        headers: { "content-type": "application/octet-stream" },
        payload: body,
      });
    const up = await upload("up.txt", payload);
    expect(up.statusCode, up.body).toBe(200);
    expect(up.json()).toEqual({ ok: true, path: "/home/alice/docs/up.txt" });
    expect(readFileSync(join(home, "docs", "up.txt"))).toEqual(payload);
    expect((await upload("up.txt", payload)).statusCode).toBe(409);
    expect((await upload("up.txt", Buffer.from("v2"), "&overwrite=true")).statusCode).toBe(200);
    expect(readFileSync(join(home, "docs", "up.txt"), "utf8")).toBe("v2");
    expect((await upload("../escape.txt", payload)).statusCode).toBe(400);
    expect((await upload("big.bin", Buffer.alloc(1024 * 1024 + 10))).statusCode).toBe(413);
    expect(existsSync(join(home, "docs", "big.bin"))).toBe(false);
    // Without a Content-Length the limit is enforced while streaming, and the partial file goes.
    const streamed = await h.admin.request({
      method: "POST",
      url: `${sftp}/upload?path=~/docs&name=streamed.bin`,
      headers: { "content-type": "application/octet-stream" },
      payload: Readable.from(
        (function* () {
          for (let i = 0; i < 20; i += 1) yield Buffer.alloc(64 * 1024, i);
        })(),
      ),
    });
    expect(streamed.statusCode, streamed.body).toBe(413);
    expect(existsSync(join(home, "docs", "streamed.bin"))).toBe(false);
    const wrongType = await h.admin.request({
      method: "POST",
      url: `${sftp}/upload?path=~&name=x.txt`,
      headers: { "content-type": "application/json" },
      payload: { a: 1 },
    });
    expect(wrongType.statusCode).toBe(415);

    const download = await h.admin.get(
      `${sftp}/download?path=${encodeURIComponent("/home/alice/notes.txt")}`,
    );
    expect(download.statusCode).toBe(200);
    expect(download.body).toBe("hello from the device\n");
    expect(download.headers["content-disposition"]).toContain('filename="notes.txt"');
    expect(download.headers["cache-control"]).toBe("no-store");
    expect((await h.admin.get(`${sftp}/download?path=~/docs`)).statusCode).toBe(400);
    expect((await h.admin.get(`${sftp}/download?path=~/missing`)).statusCode).toBe(404);

    // mkdir, rename, delete (with confirm only, folders must be empty).
    expect((await h.admin.post(`${sftp}/mkdir`, { path: "~/new folder" })).json()).toEqual({
      ok: true,
      path: "/home/alice/new folder",
    });
    expect((await h.admin.post(`${sftp}/mkdir`, { path: "~/new folder" })).statusCode).toBe(409);
    expect(
      (await h.admin.post(`${sftp}/rename`, { from: "~/notes.txt", to: "~/docs/notes.md" }))
        .statusCode,
    ).toBe(200);
    expect(existsSync(join(home, "docs", "notes.md"))).toBe(true);
    expect(
      (await h.admin.post(`${sftp}/rename`, { from: "~/docs/up.txt", to: "~/docs/notes.md" }))
        .statusCode,
    ).toBe(409);
    expect((await h.admin.post(`${sftp}/delete`, { path: "~/docs/notes.md" })).statusCode).toBe(
      400,
    );
    expect(
      (await h.admin.post(`${sftp}/delete`, { path: "~/docs/notes.md", confirm: true })).statusCode,
    ).toBe(200);
    expect(
      (await h.admin.post(`${sftp}/delete`, { path: "~/docs", confirm: true })).statusCode,
    ).toBe(409);
    expect(
      (await h.admin.post(`${sftp}/delete`, { path: "~/new folder", confirm: true })).statusCode,
    ).toBe(200);
    expect((await h.admin.post(`${sftp}/delete`, { path: "/", confirm: true })).statusCode).toBe(
      400,
    );
    expect(
      (await h.admin.get(`${sftp}/list?path=${encodeURIComponent("/tmp/\u0001")}`)).statusCode,
    ).toBe(400);
    expect((await h.admin.get(`${sftp}/list?path=/nope`)).statusCode).toBe(404);

    // Another operator cannot use this session's SFTP channel.
    await h.admin.post("/api/v1/users", {
      username: "operator1",
      password: "Operator-Strong-Pass-42",
      role: "operator",
    });
    const operator = await login(h.app, "operator1", "Operator-Strong-Pass-42", h.clock);
    expect((await operator.get(`${sftp}/list`)).statusCode).toBe(404);
    expect((await operator.delete(`/api/v1/sessions/${sessionId}`)).statusCode).toBe(404);
    expect((await operator.get("/api/v1/sessions")).json<{ items: unknown[] }>().items).toEqual([]);
    // Admins see every session.
    expect(
      (await h.admin.get("/api/v1/sessions")).json<{ items: { sftpOpen: boolean }[] }>().items[0]
        ?.sftpOpen,
    ).toBe(true);

    const names = (await auditActions(h.admin)).map((a) => `${a.action}:${a.result}`);
    expect(names).toEqual(
      expect.arrayContaining([
        "sftp.upload:success",
        "sftp.upload:failure",
        "sftp.download:success",
        "sftp.mkdir:success",
        "sftp.rename:success",
        "sftp.delete:success",
      ]),
    );
    t.socket.close();
    await t.until(() => t.closeCode !== null, "closed");
    expect((await h.admin.get(`${sftp}/list`)).statusCode).toBe(404);
  });
});

describe("SSH session recording", () => {
  it("records output only (asciicast v2) when an admin turned it on, and shows REC", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pitika-ssh-rec-"));
    cleanup.push(() => {
      rmSync(dir, { recursive: true, force: true });
      return Promise.resolve();
    });
    const h = await harness({ PITIKA_RECORDING_DIR: dir });
    const cred = await credential(h.admin, {
      label: "alice",
      username: "alice",
      secretType: "password",
      secret: PASSWORD,
    });
    const plain = await sshDevice(h.admin, "plain", h.device.port, cred);
    const recorded = await sshDevice(h.admin, "rec", h.device.port, cred, { record: true });

    // Not recorded without the flag.
    const first = await connectReady(h, h.admin, plain.connectionId);
    expect(
      first.t.has((m) => m.type === "status" && m.state === "ready" && m.recording === true),
    ).toBe(false);
    first.t.socket.close();
    await first.t.until(() => first.t.closeCode !== null, "closed");

    const opened = await openSession(h, h.admin, recorded.connectionId);
    expect(opened.session).toMatchObject({ recording: true });
    const second = await connectReady(h, h.admin, recorded.connectionId);
    expect(
      second.t.has((m) => m.type === "status" && m.state === "ready" && m.recording === true),
    ).toBe(true);
    second.t.type("hello\r");
    await second.t.until(() => second.t.output.includes("you typed: hello"), "echo");
    second.t.sendJson({ type: "resize", cols: 120, rows: 40 });
    await second.t.until(() => h.device.sizes.some((s) => s.cols === 120), "resize");
    second.t.type("exit\r");
    await second.t.until(() => second.t.closeCode !== null, "close");
    await h.admin.delete(`/api/v1/sessions/${opened.session.id}`);

    const list = (await h.admin.get("/api/v1/recordings")).json<{
      items: {
        id: string;
        status: string;
        protocol: string;
        deviceName: string;
        sizeBytes: number;
      }[];
    }>().items;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ status: "complete", protocol: "ssh", deviceName: "rec" });
    const file = await h.admin.get(`/api/v1/recordings/${list[0]?.id ?? ""}/file`);
    const cast = parseAsciicast(file.body);
    expect(cast.header).toMatchObject({ width: 100, height: 30 });
    const output = cast.events
      .filter((e) => e.type === "o")
      .map((e) => e.data)
      .join("");
    expect(output).toContain("welcome to the test shell");
    expect(output).toContain("you typed: hello");
    expect(cast.events.some((e) => e.type === "i")).toBe(false);
    expect(cast.events).toContainEqual(expect.objectContaining({ type: "r", data: "120x40" }));
    expect(file.body).not.toContain(PASSWORD);

    const actions = await auditActions(h.admin);
    const opens = actions.filter((a) => a.action === "session.open").map((a) => a.detail);
    expect(opens).toContainEqual(expect.objectContaining({ recording: list[0]?.id }));
  });
});
