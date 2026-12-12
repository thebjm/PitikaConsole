// PitikaEngine Telnet (E1) through the whole server: POST /sessions → WebSocket → engine process.
// - "FAKE engine" cases use src/test/fake-pitika-engine.mjs (a Node script, not the real engine):
//   routing, the Engine option, vault checks, what START carries.
// - "REAL" cases run the real pitika-engine binary against a REAL busybox telnetd on localhost.
//   They need the engine built (engine/target or PITIKA_TEST_ENGINE_BIN) and busybox with telnetd
//   (on PATH or PITIKA_TEST_BUSYBOX); otherwise they are skipped.
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { chmodSync, copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
const PASSWORD = "s3cret-pw";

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
  screen(): string {
    return this.messages
      .flatMap((m) => (m.type === "termOutput" ? [new TextDecoder().decode(m.data)] : []))
      .join("");
  }
  async until(predicate: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() > deadline) {
        throw new Error(
          `Timed out waiting for ${what}; statuses ${JSON.stringify(this.statuses())}; screen ${JSON.stringify(this.screen())}`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  type(text: string): void {
    this.socket.send(
      encodeEngineMessage({ type: "termInput", data: new TextEncoder().encode(text) }),
    );
  }
  resize(cols: number, rows: number): void {
    this.socket.send(encodeEngineMessage({ type: "termResize", cols, rows }));
  }
}

interface Harness {
  app: FastifyInstance;
  admin: TestClient;
  base: string;
}

async function harness(binary: string, env: Record<string, string> = {}): Promise<Harness> {
  const clock = new FakeClock();
  const app = await testApp({ now: clock.now, env: { PITIKA_PITIKAENGINE_PATH: binary, ...env } });
  cleanup.push(() => app.close());
  await app.listen({ host: "127.0.0.1", port: 0 });
  const port = (app.server.address() as AddressInfo).port;
  const { client: admin } = await setupAdmin(app, clock);
  return { app, admin, base: `127.0.0.1:${String(port)}` };
}

async function telnetConnection(
  h: Harness,
  port: number,
  options: Record<string, unknown>,
  withCredential = true,
): Promise<string> {
  let credentialId: string | null = null;
  if (withCredential) {
    const credential = await h.admin.post("/api/v1/credentials", {
      label: "telnet test",
      username: "tester",
      secretType: "password",
      secret: PASSWORD,
    });
    expect(credential.statusCode, credential.body).toBe(201);
    credentialId = credential.json<{ id: string }>().id;
  }
  const response = await h.admin.post("/api/v1/devices", {
    name: "telnet-box",
    host: "127.0.0.1",
    osType: "linux",
    connections: [
      { protocol: "telnet", port, credentialId, options: { engine: "classic", ...options } },
    ],
  });
  expect(response.statusCode, response.body).toBe(201);
  return response.json<{ connections: { id: string }[] }>().connections[0]?.id ?? "";
}

function openTunnel(h: Harness, path: string, token: string, query: string): Promise<Tunnel> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(
      `ws://${h.base}${path}?token=${encodeURIComponent(token)}${query}`,
      path.endsWith("/engine") ? ENGINE_SUBPROTOCOL : undefined,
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

async function openTelnet(h: Harness, connectionId: string, cols = 100, rows = 30) {
  const response = await h.admin.post("/api/v1/sessions", { connectionId });
  expect(response.statusCode, response.body).toBe(201);
  const created = response.json<{
    session: { id: string; protocol: string; engine?: string };
    token: string;
  }>();
  const tunnel = await openTunnel(
    h,
    "/api/v1/tunnels/engine",
    created.token,
    `&cols=${String(cols)}&rows=${String(rows)}`,
  );
  return { created, tunnel };
}

describe.runIf(posix)("Telnet via PitikaEngine with a FAKE engine", () => {
  it("routes only connections set to PitikaEngine, and START carries the vault credential", async () => {
    const h = await harness(fakeEngineBinary());
    // Classic still goes to the Classic engine path.
    const classic = await telnetConnection(h, 2323, {});
    const classicSession = await h.admin.post("/api/v1/sessions", { connectionId: classic });
    expect(classicSession.statusCode, classicSession.body).toBe(201);
    expect(classicSession.json<{ session: { engine?: string } }>().session.engine).toBeUndefined();

    const pitika = await telnetConnection(h, 2323, { engine: "pitika", terminalType: "vt220" });
    const { created, tunnel } = await openTelnet(h, pitika, 132, 43);
    expect(created.session).toMatchObject({ protocol: "telnet", engine: "pitika" });
    await tunnel.until(() => tunnel.screen().includes("FAKE telnet"), "fake output");
    expect(tunnel.screen()).toContain(
      "FAKE telnet 127.0.0.1:2323 user=tester password=received term=vt220 size=132x43",
    );
    expect(tunnel.statuses()).toContainEqual(
      expect.objectContaining({ state: "ready", kind: "terminal" }),
    );
    // The password itself never reaches the browser.
    for (const message of tunnel.messages) {
      expect(new TextDecoder().decode(encodeEngineMessage(message))).not.toContain(PASSWORD);
    }
    // Listed with the other sessions, and closable.
    const list = (await h.admin.get("/api/v1/sessions")).json<{
      items: { id: string; engine?: string; state: string }[];
    }>();
    expect(list.items.find((s) => s.id === created.session.id)).toMatchObject({
      engine: "pitika",
      state: "ready",
    });
    expect((await h.admin.delete(`/api/v1/sessions/${created.session.id}`)).statusCode).toBe(204);
    await tunnel.until(
      () => tunnel.statuses().some((s) => s.state === "closed"),
      "closed after DELETE",
    );
  });

  it("refuses with 423 while the vault is locked", async () => {
    const h = await harness(fakeEngineBinary());
    const pitika = await telnetConnection(h, 2323, { engine: "pitika" });
    await h.admin.post("/api/v1/vault/lock");
    const response = await h.admin.post("/api/v1/sessions", { connectionId: pitika });
    expect(response.statusCode).toBe(423);
    expect(response.json<{ error: { code: string } }>().error.code).toBe("vault_locked");
  });

  it("rejects the Engine option on protocols PitikaEngine cannot carry", async () => {
    const h = await harness(fakeEngineBinary());
    const response = await h.admin.post("/api/v1/devices", {
      name: "ssh-box",
      host: "127.0.0.1",
      osType: "linux",
      connections: [{ protocol: "ssh", options: { engine: "pitika" } }],
    });
    expect(response.statusCode).toBe(400);
  });
});

// ───────────── REAL engine + REAL busybox telnetd ─────────────

const realEngine = process.env.PITIKA_TEST_ENGINE_BIN ?? findEngine(undefined);

function findBusybox(): string | null {
  const candidates = [process.env.PITIKA_TEST_BUSYBOX, "busybox"].filter(
    (c): c is string => typeof c === "string" && c !== "",
  );
  for (const candidate of candidates) {
    const probe = spawnSync(candidate, ["--list"], { encoding: "utf8" });
    if (probe.status === 0 && probe.stdout.split("\n").includes("telnetd")) return candidate;
  }
  return null;
}
const busybox = posix ? findBusybox() : null;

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

/** Starts busybox telnetd on localhost with a small login program (user tester / s3cret-pw). */
async function startTelnetd(): Promise<number> {
  const dir = tempDir("pitika-telnetd-");
  const login = join(dir, "login.sh");
  writeFileSync(
    login,
    [
      "#!/bin/sh",
      "printf 'pitika-test login: '",
      "read -r u",
      // Like login(1): echo goes off before the prompt, so a fast answer is never echoed.
      "stty -echo 2>/dev/null",
      "printf 'Password: '",
      "read -r p",
      "stty echo 2>/dev/null",
      "echo",
      `if [ "$u" = "tester" ] && [ "$p" = "${PASSWORD}" ]; then`,
      '  echo "Welcome $u"',
      "  PS1='pitika$ ' exec /bin/sh -i",
      "fi",
      'echo "Login incorrect"',
      "",
    ].join("\n"),
  );
  chmodSync(login, 0o755);
  const port = await freePort();
  const child: ChildProcess = spawn(
    busybox ?? "busybox",
    ["telnetd", "-F", "-b", "127.0.0.1", "-p", String(port), "-l", login],
    { stdio: "ignore" },
  );
  cleanup.push(() => {
    child.kill("SIGTERM");
  });
  // Wait until it accepts connections.
  const deadline = Date.now() + 5000;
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
    if (up) return port;
    if (Date.now() > deadline) throw new Error("busybox telnetd did not start");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe.runIf(realEngine !== null && busybox !== null)(
  "REAL pitika-engine + REAL busybox telnetd",
  () => {
    it("signs in automatically from the vault, runs commands and follows resizes", async () => {
      const port = await startTelnetd();
      const h = await harness(realEngine ?? "");
      const connection = await telnetConnection(h, port, { engine: "pitika" });
      const { tunnel } = await openTelnet(h, connection, 100, 30);
      await tunnel.until(() => tunnel.screen().includes("pitika$ "), "shell prompt after sign-in");
      expect(tunnel.screen()).toContain("pitika-test login: tester");
      expect(tunnel.screen()).toContain("Welcome tester");
      expect(tunnel.screen()).not.toContain(PASSWORD);

      tunnel.resize(132, 40);
      tunnel.type("stty size; echo sum=$((6*7))\r");
      await tunnel.until(() => tunnel.screen().includes("sum=42"), "command output");
      expect(tunnel.screen()).toContain("40 132");

      tunnel.type("exit\r");
      await tunnel.until(
        () => tunnel.statuses().some((s) => s.state === "closed"),
        "closed by the remote side",
      );
      expect(tunnel.statuses().at(-1)?.message).toContain("closed the Telnet connection");
    });

    it('records the session as asciicast under Recordings "All sessions", without the password (E4)', async () => {
      const port = await startTelnetd();
      const recordingDir = tempDir("pitika-telnet-rec-");
      const h = await harness(realEngine ?? "", { PITIKA_RECORDING_DIR: recordingDir });
      const settings = await h.admin.put("/api/v1/settings", { recordings: { mode: "all" } });
      expect(settings.statusCode, settings.body).toBe(200);
      const connection = await telnetConnection(h, port, { engine: "pitika" });
      const { tunnel } = await openTelnet(h, connection, 100, 30);
      await tunnel.until(() => tunnel.screen().includes("pitika$ "), "shell prompt after sign-in");
      tunnel.type("echo rec=$((6*7))\r");
      await tunnel.until(() => tunnel.screen().includes("rec=42"), "command output");
      tunnel.type("exit\r");
      await tunnel.until(() => tunnel.statuses().some((s) => s.state === "closed"), "closed");
      let item: { id: string; format: string; status: string } | undefined;
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const list = await h.admin.get("/api/v1/recordings");
        item = list.json<{ items: { id: string; format: string; status: string }[] }>().items[0];
        if (item !== undefined && item.status !== "recording") break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(item).toMatchObject({ format: "asciicast", status: "complete" });
      const file = await h.admin.get(`/api/v1/recordings/${item?.id ?? ""}/file`);
      expect(file.statusCode).toBe(200);
      expect(file.body).toContain("rec=42");
      expect(file.body).not.toContain(PASSWORD);
    });

    it("leaves sign-in to the user when the connection has no credential", async () => {
      const port = await startTelnetd();
      const h = await harness(realEngine ?? "");
      const connection = await telnetConnection(h, port, { engine: "pitika" }, false);
      const { tunnel } = await openTelnet(h, connection);
      await tunnel.until(() => tunnel.screen().includes("login: "), "login prompt");
      tunnel.type("tester\r");
      await tunnel.until(() => tunnel.screen().includes("Password: "), "password prompt");
      tunnel.type(`${PASSWORD}\r`);
      await tunnel.until(() => tunnel.screen().includes("pitika$ "), "shell prompt");
      tunnel.type("echo typed-by-hand\r");
      await tunnel.until(() => tunnel.screen().includes("typed-by-hand\r\n"), "echo");
    });

    it("reports a refused connection in plain words", async () => {
      const h = await harness(realEngine ?? "");
      const connection = await telnetConnection(h, await freePort(), { engine: "pitika" });
      const { tunnel } = await openTelnet(h, connection);
      await tunnel.until(() => tunnel.statuses().some((s) => s.state === "closed"), "closed");
      expect(tunnel.statuses().at(-1)).toMatchObject({ code: "connect_failed" });
      expect(tunnel.statuses().at(-1)?.message).toContain("connection refused");
    });
  },
);
