// PitikaEngine VNC (E2) through the whole server: POST /sessions → WebSocket → engine process.
// - "FAKE engine" cases use src/test/fake-pitika-engine.mjs (a Node script, not the real engine):
//   routing, what START carries, view-only filtering, the recording refusal.
// - "REAL" cases run the real pitika-engine binary against a REAL TigerVNC Xvnc on localhost (and
//   x11vnc for VNC Authentication when installed). They need the engine built (engine/target or
//   PITIKA_TEST_ENGINE_BIN) and Xvnc (on PATH or PITIKA_TEST_XVNC); otherwise they are skipped.
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { chmodSync, copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { connect, createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import { WebSocket } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import {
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
const PASSWORD = "vnc-pw-42";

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

async function vncConnection(
  h: Harness,
  port: number,
  options: Record<string, unknown>,
  withCredential = true,
): Promise<string> {
  let credentialId: string | null = null;
  if (withCredential) {
    const credential = await h.admin.post("/api/v1/credentials", {
      label: "vnc test",
      username: "",
      secretType: "password",
      secret: PASSWORD,
    });
    expect(credential.statusCode, credential.body).toBe(201);
    credentialId = credential.json<{ id: string }>().id;
  }
  const response = await h.admin.post("/api/v1/devices", {
    name: "vnc-box",
    host: "127.0.0.1",
    osType: "linux",
    connections: [
      { protocol: "vnc", port, credentialId, options: { engine: "classic", ...options } },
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

async function openVnc(h: Harness, connectionId: string, width = 1000, height = 700) {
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

function neverLeaksPassword(tunnel: Tunnel): void {
  for (const message of tunnel.messages) {
    expect(new TextDecoder().decode(encodeEngineMessage(message))).not.toContain(PASSWORD);
  }
}

describe.runIf(posix)("VNC via PitikaEngine with a FAKE engine", () => {
  it("routes VNC set to PitikaEngine, and START carries the viewport and options", async () => {
    const h = await harness(fakeEngineBinary());
    const classic = await vncConnection(h, 5900, {});
    const classicSession = await h.admin.post("/api/v1/sessions", { connectionId: classic });
    expect(classicSession.statusCode, classicSession.body).toBe(201);
    expect(classicSession.json<{ session: { engine?: string } }>().session.engine).toBeUndefined();

    const pitika = await vncConnection(h, 5901, {
      engine: "pitika",
      colorDepth: 16,
      jpegQuality: 5,
      remoteResize: true,
      clipboardEncoding: "UTF-8",
    });
    const { created, tunnel } = await openVnc(h, pitika, 1111, 777);
    expect(created.session).toMatchObject({ protocol: "vnc", engine: "pitika" });
    await tunnel.until(() => tunnel.clipboard().length > 0, "fake START summary");
    const summary = tunnel.clipboard()[0] ?? "";
    expect(summary).toContain("FAKE vnc 127.0.0.1:5901 password=received size=1111x777");
    expect(summary).toContain('"colorDepth":16');
    expect(summary).toContain('"jpegQuality":5');
    expect(summary).toContain('"remoteResize":true');
    expect(summary).toContain('"clipboardEncoding":"UTF-8"');
    expect(tunnel.statuses()).toContainEqual(
      expect.objectContaining({ state: "ready", kind: "display" }),
    );
    // Keys reach the engine (the fake answers a key with FRAME_END).
    tunnel.send({ type: "key", down: true, keysym: 0x61, code: "KeyA" });
    await tunnel.until(() => tunnel.count("frameEnd") > 0, "key forwarded");
    neverLeaksPassword(tunnel);
  });

  it("drops keyboard, mouse and clipboard from the browser when the connection is view-only", async () => {
    const h = await harness(fakeEngineBinary());
    const pitika = await vncConnection(h, 5901, { engine: "pitika", readOnly: true });
    const { tunnel } = await openVnc(h, pitika);
    await tunnel.until(() => tunnel.clipboard().length > 0, "fake START summary");
    expect(tunnel.clipboard()[0]).toContain('"readOnly":true');
    // The fake's own first frame (E4) arrives on its own; a forwarded key would add another.
    await tunnel.until(() => tunnel.count("frameEnd") === 1, "first frame");
    tunnel.send({ type: "key", down: true, keysym: 0x61, code: "KeyA" });
    tunnel.send({ type: "clipboard", kind: 0, data: new TextEncoder().encode("echo me") });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(tunnel.count("frameEnd")).toBe(1);
    expect(tunnel.clipboard()).toHaveLength(1);
  });

  it("records a VNC session when Recordings is All sessions (E3 refused it)", async () => {
    const h = await harness(fakeEngineBinary(), {
      PITIKA_RECORDING_DIR: tempDir("pitika-recordings-"),
    });
    const settings = await h.admin.put("/api/v1/settings", { recordings: { mode: "all" } });
    expect(settings.statusCode, settings.body).toBe(200);
    const pitika = await vncConnection(h, 5901, { engine: "pitika" });
    const response = await h.admin.post("/api/v1/sessions", { connectionId: pitika });
    expect(response.statusCode, response.body).toBe(201);
    expect(response.json<{ session: { recording: boolean } }>().session.recording).toBe(true);
  });

  it("rejects out-of-range JPEG quality", async () => {
    const h = await harness(fakeEngineBinary());
    const response = await h.admin.post("/api/v1/devices", {
      name: "vnc-bad",
      host: "127.0.0.1",
      osType: "linux",
      connections: [{ protocol: "vnc", options: { engine: "pitika", jpegQuality: 10 } }],
    });
    expect(response.statusCode).toBe(400);
  });
});

// ───────────── REAL engine + REAL TigerVNC Xvnc (and x11vnc) ─────────────

const realEngine = process.env.PITIKA_TEST_ENGINE_BIN ?? findEngine(undefined);

function findProgram(envName: string, fallback: string, probeArgs: string[]): string | null {
  const candidates = [process.env[envName], fallback].filter(
    (c): c is string => typeof c === "string" && c !== "",
  );
  for (const candidate of candidates) {
    const probe = spawnSync(candidate, probeArgs, { encoding: "utf8", timeout: 5000 });
    if (probe.error === undefined) return candidate;
  }
  return null;
}
const xvnc = posix ? findProgram("PITIKA_TEST_XVNC", "Xvnc", ["-version"]) : null;
const x11vnc = posix ? findProgram("PITIKA_TEST_X11VNC", "x11vnc", ["-version"]) : null;

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as AddressInfo).port;
      server.close(() => {
        resolve(port);
      });
    });
  });
}

async function waitForPort(port: number, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const up = await new Promise<boolean>((resolve) => {
      const probe = connect(port, "127.0.0.1");
      probe.once("connect", () => {
        probe.destroy();
        resolve(true);
      });
      probe.once("error", () => {
        resolve(false);
      });
    });
    if (up) return;
    if (Date.now() > deadline) throw new Error(`${what} did not start`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

function startProcess(program: string, args: string[]): ChildProcess {
  const child = spawn(program, args, { stdio: "ignore" });
  cleanup.push(() => {
    child.kill("SIGTERM");
  });
  return child;
}

/** Starts Xvnc (no password) on a free port; returns the port and X display. */
async function startXvnc(): Promise<{ port: number; display: string }> {
  const port = await freePort();
  const display = `:${String(50 + (port % 400))}`;
  startProcess(xvnc ?? "Xvnc", [
    display,
    "-geometry",
    "800x600",
    "-depth",
    "24",
    "-rfbport",
    String(port),
    "-SecurityTypes",
    "None",
    "-localhost=1",
    "-nolisten",
    "tcp",
  ]);
  await waitForPort(port, "Xvnc");
  return { port, display };
}

describe.runIf(realEngine !== null && xvnc !== null)(
  "REAL pitika-engine + REAL TigerVNC Xvnc",
  () => {
    it("shows the desktop, follows frame acks and takes input", async () => {
      const { port } = await startXvnc();
      const h = await harness(realEngine ?? "");
      const connection = await vncConnection(h, port, { engine: "pitika" }, false);
      const { tunnel } = await openVnc(h, connection);
      await tunnel.until(() => tunnel.statuses().some((s) => s.state === "ready"), "ready");
      expect(tunnel.statuses()).toContainEqual(
        expect.objectContaining({ state: "ready", kind: "display" }),
      );
      await tunnel.until(() => tunnel.count("frameEnd") > 0, "first frame");
      const size = tunnel.messages.find((m) => m.type === "size");
      expect(size).toMatchObject({ width: 800, height: 600 });
      // Acknowledge, move the mouse and type: the session keeps running.
      tunnel.send({ type: "frameAck", frame: 1 });
      tunnel.send({ type: "mouse", x: 10, y: 10, buttons: 0, wheelY: 0, wheelX: 0 });
      tunnel.send({ type: "key", down: true, keysym: 0x61, code: "KeyA" });
      tunnel.send({ type: "key", down: false, keysym: 0x61, code: "KeyA" });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(tunnel.statuses().some((s) => s.state === "closed")).toBe(false);
    });

    it("asks for a password when the server needs one and none is saved", async () => {
      const port = await freePort();
      const display = `:${String(50 + (port % 400))}`;
      startProcess(xvnc ?? "Xvnc", [
        display,
        "-geometry",
        "640x480",
        "-rfbport",
        String(port),
        "-SecurityTypes",
        "VncAuth",
        "-PasswordFile",
        "/nonexistent",
        "-localhost=1",
        "-nolisten",
        "tcp",
      ]);
      await waitForPort(port, "Xvnc");
      const h = await harness(realEngine ?? "");
      const connection = await vncConnection(h, port, { engine: "pitika" }, false);
      const { tunnel } = await openVnc(h, connection);
      await tunnel.until(() => tunnel.statuses().some((s) => s.state === "closed"), "closed");
      expect(tunnel.statuses().at(-1)).toMatchObject({ code: "password_required" });
    });

    it.runIf(x11vnc !== null)(
      "signs in with VNC Authentication from the vault (x11vnc)",
      async () => {
        const { display } = await startXvnc();
        const port = await freePort();
        startProcess(x11vnc ?? "x11vnc", [
          "-display",
          display,
          "-rfbport",
          String(port),
          "-localhost",
          "-passwd",
          PASSWORD,
          "-forever",
          "-shared",
          "-quiet",
        ]);
        await waitForPort(port, "x11vnc");
        const h = await harness(realEngine ?? "");
        const connection = await vncConnection(h, port, { engine: "pitika" });
        const { tunnel } = await openVnc(h, connection);
        await tunnel.until(() => tunnel.count("frameEnd") > 0, "first frame", 15_000);
        neverLeaksPassword(tunnel);
      },
    );
  },
);
