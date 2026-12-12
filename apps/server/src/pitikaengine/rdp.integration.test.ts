// PitikaEngine RDP (E3) through the whole server: POST /sessions → WebSocket → engine process.
// - "FAKE engine" cases use src/test/fake-pitika-engine.mjs (a Node script, not the real engine):
//   routing, what START carries, the notice, the refusal of Security mode "RDP", and (E4) the
//   screen recording, the shared drive's browser side and image clipboard relaying.
// - The "REAL" case runs the real pitika-engine binary against a REAL RDP server (xrdp on the
//   test machine). It runs only when PITIKA_TEST_RDP_PORT, PITIKA_TEST_RDP_USER and
//   PITIKA_TEST_RDP_PASSWORD are set (and the engine is built); otherwise it is skipped.
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import { WebSocket } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import {
  ENGINE_CLIPBOARD_PNG,
  ENGINE_CLIPBOARD_PNG_PART,
  ENGINE_SUBPROTOCOL,
  decodeEngineMessage,
  encodeEngineMessage,
} from "@pitikaconsole/shared";
import type { EngineMessage, EngineStatus } from "@pitikaconsole/shared";
import type { TestClient } from "../test/helpers.js";
import { FakeClock, setupAdmin, testApp } from "../test/helpers.js";
import { findEngine } from "./locate.js";

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

const posix = process.platform !== "win32";
const PASSWORD = "rdp-pw-42";

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanup.push(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function fakeEngineBinary(): string {
  const target = join(tempDir("pitika-fake-engine-"), "pitika-engine");
  copyFileSync(fileURLToPath(new URL("../test/fake-pitika-engine.mjs", import.meta.url)), target);
  chmodSync(target, 0o755);
  return target;
}

class Tunnel {
  readonly messages: EngineMessage[] = [];
  constructor(readonly socket: WebSocket) {
    socket.on("message", (data) => {
      this.messages.push(decodeEngineMessage(new Uint8Array(data as Buffer)));
    });
  }
  statuses(): EngineStatus[] {
    return this.messages.flatMap((m) => (m.type === "status" ? [m.status] : []));
  }
  count(type: EngineMessage["type"]): number {
    return this.messages.filter((m) => m.type === type).length;
  }
  clipboard(): string[] {
    return this.messages.flatMap((m) =>
      m.type === "clipboard" ? [new TextDecoder().decode(m.data)] : [],
    );
  }
  async until(predicate: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() > deadline) {
        throw new Error(
          `Timed out waiting for ${what}; statuses ${JSON.stringify(this.statuses())}`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  send(message: EngineMessage): void {
    this.socket.send(encodeEngineMessage(message));
  }
}

interface Harness {
  app: FastifyInstance;
  admin: TestClient;
  base: string;
}

async function harness(binary: string, env: Record<string, string> = {}): Promise<Harness> {
  const clock = new FakeClock();
  const app = await testApp({
    now: clock.now,
    env: { PITIKA_PITIKAENGINE_PATH: binary, ...env },
  });
  cleanup.push(() => app.close());
  await app.listen({ host: "127.0.0.1", port: 0 });
  const port = (app.server.address() as AddressInfo).port;
  const { client: admin } = await setupAdmin(app, clock);
  return { app, admin, base: `127.0.0.1:${String(port)}` };
}

async function rdpConnection(
  h: Harness,
  port: number,
  options: Record<string, unknown>,
  username = "CORP\\bob",
  password = PASSWORD,
): Promise<string> {
  const credential = await h.admin.post("/api/v1/credentials", {
    label: "rdp test",
    username,
    secretType: "password",
    secret: password,
  });
  expect(credential.statusCode, credential.body).toBe(201);
  const credentialId = credential.json<{ id: string }>().id;
  const response = await h.admin.post("/api/v1/devices", {
    name: "rdp-box",
    host: "127.0.0.1",
    osType: "windows",
    connections: [
      { protocol: "rdp", port, credentialId, options: { engine: "classic", ...options } },
    ],
  });
  expect(response.statusCode, response.body).toBe(201);
  return response.json<{ connections: { id: string }[] }>().connections[0]?.id ?? "";
}

function openTunnel(h: Harness, token: string, query: string): Promise<Tunnel> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(
      `ws://${h.base}/api/v1/tunnels/engine?token=${encodeURIComponent(token)}${query}`,
      ENGINE_SUBPROTOCOL,
      { headers: { origin: `http://${h.base}` } },
    );
    const tunnel = new Tunnel(socket);
    cleanup.push(() => {
      socket.close();
    });
    socket.once("open", () => {
      resolve(tunnel);
    });
    socket.once("unexpected-response", (_req, res) => {
      reject(new Error(`HTTP ${String(res.statusCode)}`));
    });
    socket.once("error", reject);
  });
}

async function openRdp(h: Harness, connectionId: string, width = 1000, height = 700) {
  const response = await h.admin.post("/api/v1/sessions", { connectionId });
  expect(response.statusCode, response.body).toBe(201);
  const created = response.json<{
    session: { id: string; protocol: string; engine?: string };
    token: string;
  }>();
  const tunnel = await openTunnel(
    h,
    created.token,
    `&width=${String(width)}&height=${String(height)}&dpi=96`,
  );
  return { created, tunnel };
}

function neverLeaksPassword(tunnel: Tunnel, password = PASSWORD): void {
  for (const message of tunnel.messages) {
    expect(new TextDecoder().decode(encodeEngineMessage(message))).not.toContain(password);
  }
}

async function refusal(
  h: Harness,
  connectionId: string,
): Promise<{ code: string; message: string }> {
  const response = await h.admin.post("/api/v1/sessions", { connectionId });
  expect(response.statusCode, response.body).toBe(400);
  return response.json<{ error: { code: string; message: string } }>().error;
}

describe.runIf(posix)("RDP via PitikaEngine with a FAKE engine", () => {
  it("routes RDP set to PitikaEngine, and START carries the viewport, user and options", async () => {
    const h = await harness(fakeEngineBinary());
    const classic = await rdpConnection(h, 3389, {});
    const classicSession = await h.admin.post("/api/v1/sessions", { connectionId: classic });
    expect(classicSession.statusCode, classicSession.body).toBe(201);
    expect(classicSession.json<{ session: { engine?: string } }>().session.engine).toBeUndefined();

    const pitika = await rdpConnection(h, 3390, {
      engine: "pitika",
      security: "nla",
      ignoreCert: true,
      colorDepth: 16,
      enableWallpaper: true,
      audio: false,
    });
    const { created, tunnel } = await openRdp(h, pitika, 1111, 777);
    expect(created.session).toMatchObject({ protocol: "rdp", engine: "pitika" });
    await tunnel.until(() => tunnel.clipboard().length > 0, "fake START summary");
    const summary = tunnel.clipboard()[0] ?? "";
    expect(summary).toContain("FAKE rdp 127.0.0.1:3390 password=received size=1111x777");
    expect(summary).toContain('"security":"nla"');
    expect(summary).toContain('"ignoreCert":true');
    expect(summary).toContain('"colorDepth":16');
    expect(summary).toContain('"resize":true');
    expect(summary).toContain('"enableWallpaper":true');
    expect(summary).toContain('"console":false');
    expect(summary).toContain("user=CORP\\bob");
    const ready = tunnel.statuses().find((s) => s.state === "ready");
    expect(ready).toMatchObject({ kind: "display", clipboard: true });
    // Sound is off on this connection, so nothing is missing: no notice.
    expect(ready?.notice).toBeUndefined();
    tunnel.send({ type: "key", down: true, keysym: 0xffe3, code: "ControlLeft" });
    await tunnel.until(() => tunnel.count("frameEnd") > 0, "key forwarded");
    neverLeaksPassword(tunnel);
  });

  it("passes a separate domain, a fixed size and the console session, with no notice", async () => {
    const h = await harness(fakeEngineBinary());
    const pitika = await rdpConnection(
      h,
      3390,
      { engine: "pitika", domain: "NRC", width: 1280, height: 720, console: true },
      "bob",
    );
    const { tunnel } = await openRdp(h, pitika);
    await tunnel.until(() => tunnel.clipboard().length > 0, "fake START summary");
    const summary = tunnel.clipboard()[0] ?? "";
    expect(summary).toContain('"domain":"NRC"');
    expect(summary).toContain('"width":1280');
    expect(summary).toContain('"height":720');
    expect(summary).toContain('"resize":false');
    expect(summary).toContain("user=bob");
    const ready = tunnel.statuses().find((s) => s.state === "ready");
    // The console (admin) session goes to the engine now, so nothing is left out: no notice.
    expect(summary).toContain('"console":true');
    expect(ready?.notice).toBeUndefined();
    expect(summary).toContain('"audio":true');
    expect(summary).toContain("compress=on");
  });

  it("records the screen (Per connection and All sessions) into a PitikaEngine recording", async () => {
    const dir = tempDir("pitika-recordings-");
    const h = await harness(fakeEngineBinary(), { PITIKA_RECORDING_DIR: dir });
    const perConnection = await h.admin.put("/api/v1/settings", {
      recordings: { mode: "per-connection" },
    });
    expect(perConnection.statusCode, perConnection.body).toBe(200);
    const ticked = await rdpConnection(h, 3390, { engine: "pitika", record: true });
    const { created, tunnel } = await openRdp(h, ticked);
    expect(created.session).toMatchObject({ recording: true, engine: "pitika" });
    await tunnel.until(() => tunnel.count("frameEnd") > 0, "first frame");
    tunnel.socket.close();
    const list = async () =>
      (await h.admin.get("/api/v1/recordings")).json<{
        items: { id: string; format: string; status: string; protocol: string }[];
      }>().items;
    const deadline = Date.now() + 10_000;
    while ((await list()).some((r) => r.status !== "complete") || (await list()).length === 0) {
      if (Date.now() > deadline) throw new Error(JSON.stringify(await list()));
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const [recording] = await list();
    expect(recording).toMatchObject({ format: "pitika", protocol: "rdp", status: "complete" });
    const file = await h.admin.get(`/api/v1/recordings/${recording?.id ?? ""}/file`);
    expect(file.statusCode, file.body).toBe(200);
    const bytes = file.rawPayload;
    expect(bytes.subarray(0, 11).toString()).toBe("PITIKAREC1\n");
    // Display messages only: the clipboard summary (it carries START details) is never recorded.
    expect(bytes.toString("latin1")).not.toContain("FAKE rdp");
    expect(bytes.toString("latin1")).not.toContain(PASSWORD);

    // "All sessions" records a connection without the tick, instead of refusing it (E3 refused).
    const plain = await rdpConnection(h, 3391, { engine: "pitika" });
    const all = await h.admin.put("/api/v1/settings", { recordings: { mode: "all" } });
    expect(all.statusCode, all.body).toBe(200);
    const second = await openRdp(h, plain);
    expect(second.created.session).toMatchObject({ recording: true });
  });

  it("shares a drive: uploads land in the folder, Download files reach the browser, folder removed", async () => {
    const root = tempDir("pitika-drive-");
    const h = await harness(fakeEngineBinary(), { PITIKA_ENGINE_DRIVE_ROOT: root });
    const drive = await rdpConnection(h, 3390, { engine: "pitika", driveRedirection: true });
    const { created, tunnel } = await openRdp(h, drive);
    await tunnel.until(() => tunnel.clipboard().length > 0, "fake START summary");
    const summary = tunnel.clipboard()[0] ?? "";
    const folder = join(root, `pitika-${created.session.id}`);
    expect(summary).toContain(`"drive":{"path":"${folder}","name":"PitikaConsole"}`);
    const ready = tunnel.statuses().find((s) => s.state === "ready");
    expect(ready).toMatchObject({ drive: true });
    expect(ready?.maxUploadBytes).toBeGreaterThan(0);

    tunnel.send({ type: "fileBegin", id: 7, size: 11, name: "../notes.txt" });
    tunnel.send({ type: "fileData", id: 7, data: new TextEncoder().encode("hello ") });
    tunnel.send({ type: "fileData", id: 7, data: new TextEncoder().encode("drive") });
    tunnel.send({ type: "fileEnd", id: 7 });
    await tunnel.until(
      () => tunnel.messages.some((m) => m.type === "fileStatus" && m.id === 7),
      "upload status",
    );
    const status = tunnel.messages.find((m) => m.type === "fileStatus" && m.id === 7);
    expect(status).toMatchObject({ code: 0 });
    // The name was made safe: no way out of the folder.
    expect(readdirSync(folder).sort()).toEqual(["Download", ".._notes.txt"].sort());
    expect(readFileSync(join(folder, ".._notes.txt"), "utf8")).toBe("hello drive");

    await tunnel.until(() => tunnel.count("fileEnd") > 0, "download from the Download folder");
    const begin = tunnel.messages.find((m) => m.type === "fileBegin");
    expect(begin).toMatchObject({ name: "from-windows.txt" });
    const data = tunnel.messages.flatMap((m) => (m.type === "fileData" ? [m.data] : []));
    expect(new TextDecoder().decode(Buffer.concat(data))).toBe("hello from the fake RDP server\n");
    await tunnel.until(
      () => !existsSync(join(folder, "Download", "from-windows.txt")),
      "sent file removed",
    );

    tunnel.socket.close();
    await tunnel.until(() => !existsSync(folder), "drive folder removed");
    const audit = await h.admin.get("/api/v1/audit");
    expect(audit.body).toContain("file.upload");
    expect(audit.body).toContain("file.download");
  });

  it("joins image clipboard parts into one PNG for the engine", async () => {
    const h = await harness(fakeEngineBinary());
    const pitika = await rdpConnection(h, 3390, { engine: "pitika" });
    const { tunnel } = await openRdp(h, pitika);
    await tunnel.until(() => tunnel.statuses().some((s) => s.state === "ready"), "ready");
    const png = new Uint8Array(150_000).map((_, i) => i % 251);
    tunnel.send({
      type: "clipboard",
      kind: ENGINE_CLIPBOARD_PNG_PART,
      data: png.subarray(0, 60_000),
    });
    tunnel.send({
      type: "clipboard",
      kind: ENGINE_CLIPBOARD_PNG_PART,
      data: png.subarray(60_000, 120_000),
    });
    tunnel.send({ type: "clipboard", kind: ENGINE_CLIPBOARD_PNG, data: png.subarray(120_000) });
    // The fake engine echoes clipboard messages: one whole image comes back.
    await tunnel.until(
      () => tunnel.messages.some((m) => m.type === "clipboard" && m.kind === ENGINE_CLIPBOARD_PNG),
      "image echo",
    );
    const echoed = tunnel.messages.find(
      (m) => m.type === "clipboard" && m.kind === ENGINE_CLIPBOARD_PNG,
    );
    expect(
      echoed?.type === "clipboard" ? Buffer.from(echoed.data).equals(Buffer.from(png)) : false,
    ).toBe(true);
  });

  it("drops images and files when the clipboard is off / the drive is off", async () => {
    const h = await harness(fakeEngineBinary());
    const pitika = await rdpConnection(h, 3390, { engine: "pitika", clipboard: false });
    const { tunnel } = await openRdp(h, pitika);
    await tunnel.until(() => tunnel.statuses().some((s) => s.state === "ready"), "ready");
    tunnel.send({ type: "clipboard", kind: ENGINE_CLIPBOARD_PNG, data: new Uint8Array(10) });
    tunnel.send({ type: "fileBegin", id: 1, size: 1, name: "x" });
    tunnel.send({ type: "key", down: true, keysym: 0xffe3, code: "ControlLeft" });
    await tunnel.until(() => tunnel.count("frameEnd") > 1, "key forwarded");
    expect(tunnel.messages.some((m) => m.type === "clipboard" && m.kind === 1)).toBe(false);
    expect(tunnel.count("fileStatus")).toBe(0);
  });

  it("refuses Security mode RDP with a clear message", async () => {
    const h = await harness(fakeEngineBinary());
    const legacy = await rdpConnection(h, 3391, { engine: "pitika", security: "rdp" });
    expect((await refusal(h, legacy)).code).toBe("security_unsupported");
  });
});

// ───────────── REAL engine + REAL RDP server (xrdp), opt-in ─────────────

const realEngine = process.env.PITIKA_TEST_ENGINE_BIN ?? findEngine(undefined);
const rdpPort = Number(process.env.PITIKA_TEST_RDP_PORT ?? "0");
const rdpUser = process.env.PITIKA_TEST_RDP_USER ?? "";
const rdpPassword = process.env.PITIKA_TEST_RDP_PASSWORD ?? "";

describe.runIf(posix && realEngine !== null && rdpPort > 0 && rdpUser !== "" && rdpPassword !== "")(
  "REAL pitika-engine + REAL RDP server",
  () => {
    it("signs in, shows the desktop and follows frame acks", async () => {
      const h = await harness(realEngine ?? "");
      const connection = await rdpConnection(
        h,
        rdpPort,
        { engine: "pitika", ignoreCert: true, audio: false },
        rdpUser,
        rdpPassword,
      );
      const { tunnel } = await openRdp(h, connection, 1024, 768);
      await tunnel.until(() => tunnel.statuses().some((s) => s.state === "ready"), "ready", 30_000);
      await tunnel.until(() => tunnel.count("frameEnd") > 0, "first frame", 30_000);
      for (const m of tunnel.messages) {
        if (m.type === "frameEnd") tunnel.send({ type: "frameAck", frame: m.frame });
      }
      // E4: pictures come compressed (RECT_ZLIB) when that is smaller, raw otherwise.
      expect(tunnel.count("rectRaw") + tunnel.count("rectZlib")).toBeGreaterThan(0);
      neverLeaksPassword(tunnel, rdpPassword);
    }, 60_000);

    it("still signs in with the admin console session ticked (mstsc /admin)", async () => {
      const h = await harness(realEngine ?? "");
      const connection = await rdpConnection(
        h,
        rdpPort,
        { engine: "pitika", ignoreCert: true, audio: false, console: true },
        rdpUser,
        rdpPassword,
      );
      const { tunnel } = await openRdp(h, connection, 1024, 768);
      await tunnel.until(() => tunnel.statuses().some((s) => s.state === "ready"), "ready", 30_000);
      await tunnel.until(() => tunnel.count("frameEnd") > 0, "first frame", 30_000);
      const ready = tunnel.statuses().find((s) => s.state === "ready");
      expect(ready?.notice).toBeUndefined();
      neverLeaksPassword(tunnel, rdpPassword);
    }, 60_000);

    it("reports a refused sign-in (wrong password) as a closed session, not a hang", async () => {
      const h = await harness(realEngine ?? "");
      const connection = await rdpConnection(
        h,
        rdpPort,
        { engine: "pitika", ignoreCert: true, audio: false, security: "nla" },
        rdpUser,
        "definitely-wrong",
      );
      const { tunnel } = await openRdp(h, connection);
      await tunnel.until(
        () => tunnel.statuses().some((s) => s.state === "closed"),
        "closed",
        30_000,
      );
    }, 60_000);
  },
);
