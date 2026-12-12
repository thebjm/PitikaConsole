// End-to-end engine tests: the real app on a loopback port, a real WebSocket client speaking the
// remote display protocol like @pitikaconsole/remote-client, and an in-process fake engine (no Docker needed).
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import type { FastifyInstance } from "fastify";
import { WebSocket } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { REMOTE_STATUS } from "@pitikaconsole/shared";
import type { TestClient } from "../test/helpers.js";
import { FakeClock, login, setupAdmin, testApp } from "../test/helpers.js";
import { startFakeEngine } from "../test/fake-engine.js";
import type { FakeEngine, FakeEngineConnection, FakeEngineOptions } from "../test/fake-engine.js";
import { RemoteParser, encodeInstruction } from "./protocol.js";
import type { RemoteInstruction } from "./protocol.js";

const PASSWORD = "Rdp-Device-Pass-1";
const cleanup: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

class RemoteTunnel {
  readonly instructions: RemoteInstruction[] = [];
  readonly frames: string[] = [];
  closeCode: number | null = null;
  closeReason = "";
  private readonly parser = new RemoteParser();

  constructor(readonly socket: WebSocket) {
    socket.on("message", (data) => {
      const text = (Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer)).toString(
        "utf8",
      );
      this.frames.push(text);
      this.instructions.push(...this.parser.receive(text));
    });
    socket.on("close", (code, reason) => {
      this.closeCode = code;
      this.closeReason = reason.toString("utf8");
    });
  }

  async until(predicate: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() > deadline) {
        throw new Error(
          `Timed out waiting for ${what}; got ${JSON.stringify(this.instructions.map((i) => [i.opcode, ...i.args]))} close=${String(this.closeCode)}`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  find(opcode: string): RemoteInstruction | undefined {
    return this.instructions.find((i) => i.opcode === opcode);
  }

  send(opcode: string, ...args: (string | number)[]): void {
    this.socket.send(encodeInstruction(opcode, ...args));
  }
}

interface Harness {
  app: FastifyInstance;
  clock: FakeClock;
  admin: TestClient;
  base: string;
  engine: FakeEngine;
}

async function harness(
  env: Record<string, string> = {},
  engineOptions: FakeEngineOptions = {},
): Promise<Harness> {
  const engine = await startFakeEngine(engineOptions);
  cleanup.push(() => engine.close());
  const clock = new FakeClock();
  const app = await testApp({
    now: clock.now,
    env: { PITIKA_ENGINE_HOST: "127.0.0.1", PITIKA_ENGINE_PORT: String(engine.port), ...env },
  });
  cleanup.push(() => app.close());
  await app.listen({ host: "127.0.0.1", port: 0 });
  const port = (app.server.address() as AddressInfo).port;
  const { client: admin } = await setupAdmin(app, clock);
  return { app, clock, admin, base: `127.0.0.1:${String(port)}`, engine };
}

async function passwordCredential(client: TestClient, username = "Administrator") {
  const response = await client.post("/api/v1/credentials", {
    label: `${username} pw`,
    username,
    secretType: "password",
    secret: PASSWORD,
  });
  expect(response.statusCode, response.body).toBe(201);
  return response.json<{ id: string }>().id;
}

async function remoteDevice(
  client: TestClient,
  protocol: "rdp" | "vnc" | "telnet",
  credentialId: string | null,
  options: Record<string, unknown> = {},
): Promise<string> {
  const response = await client.post("/api/v1/devices", {
    name: `${protocol}-box`,
    host: "192.168.1.50",
    osType: protocol === "rdp" ? "windows" : "linux",
    connections: [{ protocol, credentialId, options: { engine: "classic", ...options } }],
  });
  expect(response.statusCode, response.body).toBe(201);
  return response.json<{ connections: { id: string }[] }>().connections[0]?.id ?? "";
}

async function openSession(client: TestClient, connectionId: string) {
  const response = await client.post("/api/v1/sessions", { connectionId });
  expect(response.statusCode, response.body).toBe(201);
  return response.json<{ session: { id: string; protocol: string }; token: string }>();
}

function tunnel(
  h: Harness,
  token: string,
  data = "&width=1600&height=900&dpi=120&timezone=Asia%2FKolkata",
  origin = `http://${h.base}`,
): Promise<RemoteTunnel> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(
      `ws://${h.base}/api/v1/tunnels/remote?token=${token}${data}`,
      "guacamole",
      { headers: { origin } },
    );
    const t = new RemoteTunnel(socket);
    socket.once("open", () => {
      resolve(t);
    });
    socket.once("unexpected-response", (_req, res) => {
      reject(new Error(`HTTP ${String(res.statusCode)}`));
    });
    socket.once("error", reject);
  });
}

async function connectReady(h: Harness, client: TestClient, connectionId: string) {
  const opened = await openSession(client, connectionId);
  const before = h.engine.connections.length;
  const t = await tunnel(h, opened.token);
  await t.until(() => t.find("sync") !== undefined, "first sync");
  const engine = h.engine.connections[before] as FakeEngineConnection;
  return { t, engine, sessionId: opened.session.id, token: opened.token };
}

async function auditItems(client: TestClient) {
  const response = await client.get("/api/v1/audit?limit=200");
  return response.json<{
    items: { action: string; result: string; protocol: string | null; detail: unknown }[];
  }>().items;
}

describe("engine tunnel: handshake and relay", () => {
  it("performs the handshake server-side with vault credentials and relays both ways", async () => {
    const h = await harness();
    const cred = await passwordCredential(h.admin);
    const connectionId = await remoteDevice(h.admin, "rdp", cred, {
      domain: "CORP",
      security: "nla",
      ignoreCert: true,
    });
    const opened = await openSession(h.admin, connectionId);
    expect(opened.session.protocol).toBe("rdp");
    expect(JSON.stringify(opened)).not.toContain(PASSWORD);

    const t = await tunnel(h, opened.token);
    expect(t.socket.protocol).toBe("guacamole");
    await t.until(() => t.find("sync") !== undefined, "first sync");

    // First instruction: the tunnel UUID (internal opcode), as @pitikaconsole/remote-client expects.
    expect(t.instructions[0]).toMatchObject({ opcode: "", args: [opened.session.id] });
    // engine's "ready" stays on the server; display instructions come through.
    expect(t.find("ready")).toBeUndefined();
    expect(t.find("size")?.args).toEqual(["0", "1024", "768"]);
    // The browser never sees the password.
    expect(t.frames.join("")).not.toContain(PASSWORD);

    const engine = h.engine.connections[0] as FakeEngineConnection;
    expect(engine.protocol).toBe("rdp");
    expect(engine.handshake.map((i) => i.opcode)).toEqual([
      "size",
      "audio",
      "video",
      "image",
      "timezone",
      "name",
      "connect",
    ]);
    expect(engine.handshake[0]?.args).toEqual(["1600", "900", "120"]);
    expect(engine.handshake[4]?.args).toEqual(["Asia/Kolkata"]);
    expect(engine.handshake[5]?.args).toEqual(["admin"]);
    expect(engine.handshake.at(-1)?.args[0]).toBe("VERSION_1_5_0");
    expect(Object.fromEntries(engine.params)).toMatchObject({
      hostname: "192.168.1.50",
      port: "3389",
      username: "Administrator",
      password: PASSWORD,
      domain: "CORP",
      security: "nla",
      "ignore-cert": "true",
      width: "1600",
      height: "900",
      dpi: "120",
      "resize-method": "display-update",
      timezone: "Asia/Kolkata",
      "recording-path": "",
      "drive-path": "",
      "enable-drive": "",
    });

    // Browser → engine: input and resize pass; pings are answered locally; handshake and other
    // unexpected opcodes are dropped.
    t.send("", "ping", "1764331200000");
    t.send("select", "vnc");
    t.send("connect", "VERSION_1_5_0", "evil");
    t.send("get", "0", "text/plain", "/etc/passwd");
    t.send("key", "65507", "1");
    t.send("mouse", "10", "20", "1");
    t.send("size", "1280", "720");
    t.send("size", "99999", "1");
    t.send("sync", "42");
    await t.until(() => t.find("") !== undefined && t.instructions.length > 4, "ping reply");
    await h.engine.waitFor(() => engine.received.some((i) => i.opcode === "sync"), "sync relay");
    expect(engine.received.map((i) => [i.opcode, ...i.args])).toEqual([
      ["key", "65507", "1"],
      ["mouse", "10", "20", "1"],
      ["size", "1280", "720"],
      ["sync", "42"],
    ]);
    const pong = t.instructions.filter((i) => i.opcode === "" && i.args[0] === "ping");
    expect(pong[0]?.args).toEqual(["ping", "1764331200000"]);

    // engine → browser keeps flowing after the handshake.
    engine.send("name", "Windows 11");
    await t.until(() => t.find("name") !== undefined, "relayed name");

    // Listed with its protocol; closing the tab closes engine and audits open/close.
    const list = await h.admin.get("/api/v1/sessions");
    expect(list.json<{ items: { protocol: string; state: string }[] }>().items).toEqual([
      expect.objectContaining({ protocol: "rdp", state: "ready" }),
    ]);
    t.socket.close();
    await h.engine.waitFor(() => engine.closed, "engine closed");
    await h.engine.waitFor(
      () => engine.received.some((i) => i.opcode === "disconnect"),
      "disconnect to engine",
    );
    const audit = await auditItems(h.admin);
    const open = audit.find((a) => a.action === "session.open");
    expect(open).toMatchObject({ result: "success", protocol: "rdp" });
    expect(JSON.stringify(audit)).not.toContain(PASSWORD);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await auditItems(h.admin)).some((a) => a.action === "session.close")).toBe(true);
  });

  it("maps VNC and Telnet connections, with or without a saved credential", async () => {
    const h = await harness();
    const cred = await passwordCredential(h.admin, "pi");
    const vnc = await remoteDevice(h.admin, "vnc", cred, { readOnly: true, clipboard: false });
    const telnet = await remoteDevice(h.admin, "telnet", null, { terminalType: "vt100" });

    const a = await connectReady(h, h.admin, vnc);
    expect(a.engine.protocol).toBe("vnc");
    expect(Object.fromEntries(a.engine.params)).toMatchObject({
      hostname: "192.168.1.50",
      port: "5900",
      username: "pi",
      password: PASSWORD,
      "read-only": "true",
      "disable-copy": "true",
      "disable-paste": "true",
    });
    // Clipboard is off for this connection: the browser's clipboard stream is dropped.
    a.t.send("clipboard", "0", "text/plain");
    a.t.send("blob", "0", Buffer.from("secret clipboard").toString("base64"));
    a.t.send("end", "0");
    a.t.send("sync", "7");
    await h.engine.waitFor(() => a.engine.received.some((i) => i.opcode === "sync"), "sync");
    expect(a.engine.received.map((i) => i.opcode)).toEqual(["sync"]);
    a.t.socket.close();

    const b = await connectReady(h, h.admin, telnet);
    expect(b.engine.protocol).toBe("telnet");
    expect(b.engine.params.get("username")).toBe("");
    expect(b.engine.params.get("password")).toBe("");
    expect(b.engine.params.get("terminal-type")).toBe("vt100");
    expect(b.engine.params.get("typescript-path")).toBe("");
    b.t.socket.close();
  });

  it("relays the clipboard both ways when enabled and lets the login prompt answer argv", async () => {
    const h = await harness();
    const connectionId = await remoteDevice(h.admin, "rdp", null);
    const { t, engine } = await connectReady(h, h.admin, connectionId);
    const text = Buffer.from("copied text").toString("base64");
    t.send("clipboard", "1", "text/plain");
    t.send("blob", "1", text);
    t.send("end", "1");
    // engine asked for credentials ("required"); the browser answers username/password only.
    t.send("argv", "2", "text/plain", "password");
    t.send("blob", "2", Buffer.from("typed").toString("base64"));
    t.send("end", "2");
    t.send("argv", "3", "text/plain", "drive-path");
    t.send("blob", "3", Buffer.from("/etc").toString("base64"));
    t.send("end", "3");
    t.send("sync", "9");
    await h.engine.waitFor(() => engine.received.some((i) => i.opcode === "sync"), "sync");
    expect(engine.received.map((i) => [i.opcode, i.args[0]])).toEqual([
      ["clipboard", "1"],
      ["blob", "1"],
      ["end", "1"],
      ["argv", "2"],
      ["blob", "2"],
      ["end", "2"],
      ["sync", "9"],
    ]);
    engine.send("clipboard", "5", "text/plain");
    engine.send("blob", "5", text);
    engine.send("end", "5");
    await t.until(() => t.find("end") !== undefined, "clipboard to browser");
    expect(t.find("clipboard")?.args).toEqual(["5", "text/plain"]);
    const audit = JSON.stringify(await auditItems(h.admin));
    expect(audit).not.toContain(text);
    expect(audit).not.toContain("copied text");
    t.socket.close();
  });
});

describe("engine tunnel: file transfer", () => {
  it("allows uploads into the per-session drive only, with a size limit and audit", async () => {
    const h = await harness({
      PITIKA_REMOTE_MAX_UPLOAD_MB: "1",
      PITIKA_REMOTE_MAX_DOWNLOAD_MB: "1",
    });
    const cred = await passwordCredential(h.admin);
    const noDrive = await remoteDevice(h.admin, "rdp", cred);
    const plain = await connectReady(h, h.admin, noDrive);
    plain.t.send("file", "0", "text/plain", "notes.txt");
    plain.t.send("blob", "0", Buffer.from("hi").toString("base64"));
    plain.t.send("end", "0");
    await plain.t.until(() => plain.t.find("ack") !== undefined, "upload refused");
    expect(plain.t.find("ack")?.args).toEqual([
      "0",
      "File transfer is off for this connection",
      String(REMOTE_STATUS.clientForbidden),
    ]);
    plain.t.send("sync", "1");
    await h.engine.waitFor(() => plain.engine.received.some((i) => i.opcode === "sync"), "sync");
    expect(plain.engine.received.map((i) => i.opcode)).toEqual(["sync"]);
    plain.t.socket.close();

    const withDrive = await remoteDevice(h.admin, "rdp", cred, { driveRedirection: true });
    const { t, engine, sessionId } = await connectReady(h, h.admin, withDrive);
    expect(engine.params.get("enable-drive")).toBe("true");
    expect(engine.params.get("drive-path")).toBe(`/tmp/pitika-${sessionId}`);
    expect(engine.params.get("create-drive-path")).toBe("true");

    // A small upload passes and is audited by name and size.
    t.send("file", "0", "text/plain", "small.txt");
    t.send("blob", "0", Buffer.alloc(1000, 1).toString("base64"));
    t.send("end", "0");
    // A big one is cut off at the limit: the browser gets an overrun ack, engine an end.
    // @pitikaconsole/remote-client sends 6048-byte blobs; 200 of them pass the 1 MiB limit.
    const chunk = Buffer.alloc(6048, 2).toString("base64");
    t.send("file", "1", "application/octet-stream", "big.iso");
    for (let i = 0; i < 200; i += 1) t.send("blob", "1", chunk);
    t.send("end", "1");
    await t.until(() => t.instructions.some((i) => i.opcode === "ack" && i.args[0] === "1"), "ack");
    expect(t.instructions.find((i) => i.opcode === "ack" && i.args[0] === "1")?.args[2]).toBe(
      String(REMOTE_STATUS.clientOverrun),
    );
    t.send("sync", "2");
    await h.engine.waitFor(() => engine.received.some((i) => i.opcode === "sync"), "sync");
    const bigBlobs = engine.received.filter((i) => i.opcode === "blob" && i.args[0] === "1");
    expect(bigBlobs.length).toBeLessThan(200);
    expect(bigBlobs.length).toBeGreaterThan(150);
    expect(engine.received.filter((i) => i.opcode === "end" && i.args[0] === "1")).toHaveLength(1);

    // Download from the drive's Download folder: engine streams it; the limit applies too.
    engine.send("file", "7", "application/octet-stream", "report.pdf");
    engine.send("blob", "7", Buffer.alloc(2000, 3).toString("base64"));
    engine.send("end", "7");
    engine.send("file", "8", "application/octet-stream", "huge.bin");
    for (let i = 0; i < 200; i += 1) engine.send("blob", "8", chunk);
    engine.send("end", "8");
    await h.engine.waitFor(
      () => engine.received.some((i) => i.opcode === "ack" && i.args[0] === "8"),
      "download abort",
    );
    await t.until(
      () => t.instructions.some((i) => i.opcode === "end" && i.args[0] === "8"),
      "download end",
    );
    const audit = await auditItems(h.admin);
    const files = audit
      .filter((a) => a.action.startsWith("file."))
      .map((a) => ({ action: a.action, result: a.result, detail: a.detail }));
    expect(files).toEqual(
      expect.arrayContaining([
        { action: "file.upload", result: "success", detail: { name: "small.txt", bytes: 1000 } },
        expect.objectContaining({ action: "file.upload", result: "failure" }),
        { action: "file.download", result: "success", detail: { name: "report.pdf", bytes: 2000 } },
        expect.objectContaining({ action: "file.download", result: "failure" }),
      ]),
    );
    t.socket.close();
  });
});

describe("engine tunnel: access control and failures", () => {
  it("rejects reused tokens, foreign origins and viewers; checks vault and limits", async () => {
    const h = await harness({ PITIKA_REMOTE_MAX_SESSIONS_PER_USER: "2" });
    const cred = await passwordCredential(h.admin);
    const connectionId = await remoteDevice(h.admin, "rdp", cred);

    const opened = await openSession(h.admin, connectionId);
    await expect(tunnel(h, opened.token, "", "http://evil.example")).rejects.toThrow("HTTP 403");
    const t = await tunnel(h, opened.token);
    await t.until(() => t.find("sync") !== undefined, "sync");
    await expect(tunnel(h, opened.token)).rejects.toThrow("HTTP 401");
    await expect(tunnel(h, "x".repeat(43))).rejects.toThrow("HTTP 401");

    // Per-user limit for remote desktop sessions.
    await openSession(h.admin, connectionId);
    const third = await h.admin.post("/api/v1/sessions", { connectionId });
    expect(third.statusCode).toBe(429);

    // Viewers cannot open sessions or list them.
    await h.admin.post("/api/v1/users", {
      username: "viewer1",
      password: "Viewer-Strong-Pass-42",
      role: "viewer",
    });
    const viewer = await login(h.app, "viewer1", "Viewer-Strong-Pass-42", h.clock);
    expect((await viewer.post("/api/v1/sessions", { connectionId })).statusCode).toBe(403);
    expect((await viewer.get("/api/v1/remote/info")).statusCode).toBe(403);

    // Admin ends the session from the list.
    const list = (await h.admin.get("/api/v1/sessions")).json<{ items: { id: string }[] }>();
    for (const s of list.items) {
      expect((await h.admin.delete(`/api/v1/sessions/${s.id}`)).statusCode).toBe(204);
    }
    await t.until(() => t.closeCode !== null, "closed by DELETE");
    expect(t.find("error")?.args[1]).toBe(String(REMOTE_STATUS.sessionClosed));
    expect(t.closeReason).toBe(String(REMOTE_STATUS.sessionClosed));

    // Locked vault: 423 for saved credentials; a connection without one still opens.
    await h.admin.post("/api/v1/vault/lock");
    expect((await h.admin.post("/api/v1/sessions", { connectionId })).statusCode).toBe(423);
    const noCred = await remoteDevice(h.admin, "vnc", null);
    expect((await h.admin.post("/api/v1/sessions", { connectionId: noCred })).statusCode).toBe(201);

    // Drive redirection with drives turned off on the server: 400 before any traffic.
    const info = (await h.admin.get("/api/v1/remote/info")).json<{ engine: string }>();
    expect(info.engine).toBe(`127.0.0.1:${String(h.engine.port)}`);
  });

  it("closes the tunnel on sign-out", async () => {
    const h = await harness();
    const connectionId = await remoteDevice(h.admin, "rdp", null);
    const { t, engine } = await connectReady(h, h.admin, connectionId);
    await h.admin.post("/api/v1/auth/logout");
    await t.until(() => t.closeCode !== null, "close on logout");
    expect(t.closeReason).toBe(String(REMOTE_STATUS.sessionClosed));
    await h.engine.waitFor(() => engine.closed, "engine closed");
  });

  it("refuses drive redirection when the server has drives off", async () => {
    const h = await harness({ PITIKA_ENGINE_DRIVE_ROOT: "" });
    const connectionId = await remoteDevice(h.admin, "rdp", null, { driveRedirection: true });
    const refused = await h.admin.post("/api/v1/sessions", { connectionId });
    expect(refused.statusCode).toBe(400);
    expect(refused.json()).toMatchObject({ error: { code: "config_invalid" } });
  });

  it("reports a clear error when engine is unreachable", async () => {
    // A port nothing listens on: bind, note it, close.
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const deadPort = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => {
      probe.close(() => {
        resolve();
      });
    });

    const h = await harness({ PITIKA_ENGINE_PORT: String(deadPort) });
    const connectionId = await remoteDevice(h.admin, "rdp", null);
    const opened = await openSession(h.admin, connectionId);
    const t = await tunnel(h, opened.token);
    await t.until(() => t.closeCode !== null, "close");
    const error = t.find("error");
    expect(error?.args[0]).toMatch(/Cannot reach engine at 127\.0\.0\.1:\d+ \(ECONNREFUSED\)/);
    expect(error?.args[1]).toBe(String(REMOTE_STATUS.upstreamUnavailable));
    expect(t.closeReason).toBe(String(REMOTE_STATUS.upstreamUnavailable));
    const audit = await auditItems(h.admin);
    expect(audit.find((a) => a.action === "session.open")).toMatchObject({
      result: "failure",
      detail: expect.objectContaining({ code: "engine_unreachable" }) as unknown,
    });
  });

  it("reports engine refusing the protocol or hanging up during the handshake", async () => {
    const refused = await harness({}, { behaviour: "error" });
    const a = await remoteDevice(refused.admin, "rdp", null);
    const ta = await tunnel(refused, (await openSession(refused.admin, a)).token);
    await ta.until(() => ta.closeCode !== null, "close");
    expect(ta.find("error")?.args[0]).toContain("engine refused the connection");

    const hangup = await harness({}, { behaviour: "hangup" });
    const b = await remoteDevice(hangup.admin, "vnc", null);
    const tb = await tunnel(hangup, (await openSession(hangup.admin, b)).token);
    await tb.until(() => tb.closeCode !== null, "close");
    expect(tb.find("error")?.args[0]).toContain("engine closed the connection");

    const silent = await harness(
      { PITIKA_ENGINE_CONNECT_TIMEOUT_SECONDS: "2" },
      { behaviour: "silent" },
    );
    const c = await remoteDevice(silent.admin, "telnet", null);
    const tc = await tunnel(silent, (await openSession(silent.admin, c)).token);
    await tc.until(() => tc.closeCode !== null, "close", 6000);
    expect(tc.find("error")?.args[0]).toContain("did not complete the handshake");
    expect(tc.find("error")?.args[1]).toBe(String(REMOTE_STATUS.upstreamTimeout));
  });

  it("speaks to an older engine without timezone/name", async () => {
    const h = await harness({}, { version: "VERSION_1_1_0" });
    const connectionId = await remoteDevice(h.admin, "rdp", null);
    const { t, engine } = await connectReady(h, h.admin, connectionId);
    expect(engine.handshake.map((i) => i.opcode)).toEqual([
      "size",
      "audio",
      "video",
      "image",
      "timezone",
      "connect",
    ]);
    t.socket.close();
  });
});

describe("engine tunnel: behaves like real engine 1.6.0 (clipboard/upload freeze follow-up)", () => {
  it("relays engine's acks for every upload step and keeps the display flowing", async () => {
    const h = await harness({}, { realistic: true, frameMs: 15 });
    const cred = await passwordCredential(h.admin);
    const id = await remoteDevice(h.admin, "rdp", cred, { driveRedirection: true });
    const { t, engine } = await connectReady(h, h.admin, id);
    const frames = () => t.instructions.filter((i) => i.opcode === "sync").length;

    // The browser sends one blob per ack, like PitikaConsole's uploader.
    const chunk = Buffer.alloc(6048, 5).toString("base64");
    const acks = () => t.instructions.filter((i) => i.opcode === "ack" && i.args[0] === "0");
    t.send("file", "0", "application/octet-stream", "setup.exe");
    await t.until(() => acks().length === 1, "STREAM BEGIN ack");
    for (let n = 1; n <= 4; n += 1) {
      t.send("blob", "0", chunk);
      await t.until(() => acks().length === n + 1, `ack for blob ${String(n)}`);
    }
    t.send("end", "0");
    await t.until(() => acks().length === 6, "STREAM END ack");
    expect(acks().map((i) => i.args[1])).toEqual([
      "OK (STREAM BEGIN)",
      "OK (DATA RECEIVED)",
      "OK (DATA RECEIVED)",
      "OK (DATA RECEIVED)",
      "OK (DATA RECEIVED)",
      "OK (STREAM END)",
    ]);
    const before = frames();
    await t.until(() => frames() > before + 3, "display keeps updating after the upload");
    await h.engine.waitFor(() => engine.received.some((i) => i.opcode === "end"), "end");
    expect(engine.received.filter((i) => i.opcode === "blob")).toHaveLength(4);
    t.socket.close();
  });

  it("passes non-ASCII clipboard text both ways with code-point lengths intact", async () => {
    const h = await harness({}, { realistic: true, frameMs: 15 });
    const id = await remoteDevice(h.admin, "rdp", null);
    const { t, engine } = await connectReady(h, h.admin, id);
    const text = "héllo € 🙂 नमस्ते";
    const data = Buffer.from(text, "utf8").toString("base64");
    t.send("clipboard", "1", "text/plain");
    t.send("blob", "1", data);
    t.send("end", "1");
    await h.engine.waitFor(() => engine.received.some((i) => i.opcode === "end"), "clipboard end");
    expect(engine.received.find((i) => i.opcode === "blob")?.args[1]).toBe(data);
    // A mimetype argument with non-ASCII characters still parses (lengths are code points).
    engine.send("clipboard", "6", "text/plain;note=é🙂");
    engine.send("blob", "6", data);
    engine.send("end", "6");
    await t.until(() => t.instructions.some((i) => i.opcode === "end"), "clipboard to browser");
    expect(t.find("clipboard")?.args).toEqual(["6", "text/plain;note=é🙂"]);
    const before = t.instructions.filter((i) => i.opcode === "sync").length;
    await t.until(
      () => t.instructions.filter((i) => i.opcode === "sync").length > before + 3,
      "display keeps updating after the clipboard",
    );
    expect(t.closeCode).toBeNull();
    t.socket.close();
  });

  it("reports engine hanging up mid-session instead of closing the tab as a success", async () => {
    const h = await harness();
    const id = await remoteDevice(h.admin, "rdp", null);
    const { t, engine } = await connectReady(h, h.admin, id);
    engine.socket.destroy(); // e.g. engine's RDP process crashed
    await t.until(() => t.closeCode !== null, "tunnel close");
    const error = t.find("error");
    expect(error?.args[0]).toMatch(/remote engine dropped the connection unexpectedly/);
    expect(error?.args[1]).toBe(String(REMOTE_STATUS.upstreamError));
    expect(t.closeReason).toBe(String(REMOTE_STATUS.upstreamError));
    const audit = await auditItems(h.admin);
    expect(audit.find((a) => a.action === "session.close")?.detail).toMatchObject({
      reason: expect.stringMatching(/dropped the connection unexpectedly/) as unknown,
    });
  });

  it("closes normally when engine ends the session itself", async () => {
    const h = await harness();
    const id = await remoteDevice(h.admin, "rdp", null);
    const { t, engine } = await connectReady(h, h.admin, id);
    engine.send("disconnect");
    engine.socket.end();
    await t.until(() => t.closeCode !== null, "tunnel close");
    expect(t.find("disconnect")).toBeDefined();
    expect(t.find("error")).toBeUndefined();
    expect(t.closeReason).toBe(String(REMOTE_STATUS.success));
  });
});

describe("engine session recording", () => {
  it("asks engine to record only when configured and enabled, never keystrokes", async () => {
    const local = mkdtempSync(join(tmpdir(), "pitika-remote-rec-"));
    cleanup.push(() => {
      rmSync(local, { recursive: true, force: true });
      return Promise.resolve();
    });
    // Not configured: the flag alone does nothing.
    const off = await harness();
    const offCred = await passwordCredential(off.admin);
    const offRdp = await remoteDevice(off.admin, "rdp", offCred, { record: true });
    const plain = await connectReady(off, off.admin, offRdp);
    expect(plain.engine.params.get("recording-path")).toBe("");
    expect(plain.engine.params.get("recording-name")).toBe("");
    plain.t.socket.close();

    const h = await harness({
      PITIKA_RECORDING_DIR: join(local, "ssh"),
      PITIKA_ENGINE_RECORDING_DIR: "/recordings",
      PITIKA_RECORDING_LOCAL_DIR: local,
    });
    const cred = await passwordCredential(h.admin);
    const rdp = await remoteDevice(h.admin, "rdp", cred, { record: true });
    const opened = await openSession(h.admin, rdp);
    expect(opened.session).toMatchObject({ recording: true });
    const a = await connectReady(h, h.admin, rdp);
    const name = a.engine.params.get("recording-name") ?? "";
    expect(a.engine.params.get("recording-path")).toBe("/recordings");
    expect(name).toMatch(/^[0-9a-f-]{36}\.remote$/);
    expect(a.engine.params.get("create-recording-path")).toBe("true");
    expect(a.engine.params.get("recording-include-keys")).toBe("");
    // engine would write the file into the shared folder.
    writeFileSync(join(local, name), "4.size,1.0,4.1024,3.768;");
    a.t.socket.close();
    await h.admin.delete(`/api/v1/sessions/${opened.session.id}`);

    // Finalised a few seconds after the session ends.
    const deadline = Date.now() + 8000;
    let items: { status: string; protocol: string; sizeBytes: number }[] = [];
    while (Date.now() < deadline) {
      items = (await h.admin.get("/api/v1/recordings")).json<{ items: typeof items }>().items;
      if (items[0]?.status !== "recording") break;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    expect(items[0]).toMatchObject({ status: "complete", protocol: "rdp", sizeBytes: 24 });

    // Global mode "off" wins over the flag.
    await h.admin.put("/api/v1/settings", { recordings: { mode: "off" } });
    const b = await connectReady(h, h.admin, rdp);
    expect(b.engine.params.get("recording-path")).toBe("");
    b.t.socket.close();
  });
});
