// PitikaEngine manager tests: the real app on a loopback port and a real WebSocket client.
// Most cases use a FAKE engine (src/test/fake-pitika-engine.mjs, a small Node script), so they run
// without Rust. The "real engine" block runs the actual pitika-engine binary when it has been built
// (engine/target/{release,debug}) or PITIKA_TEST_ENGINE_BIN points at one; otherwise it is skipped.
import { chmodSync, copyFileSync, mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import { WebSocket } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import {
  ENGINE_OP,
  ENGINE_SUBPROTOCOL,
  decodeEngineMessage,
  encodeEngineMessage,
} from "@pitikaconsole/shared";
import type { EngineMessage, EngineStatus } from "@pitikaconsole/shared";
import type { TestClient } from "../test/helpers.js";
import { FakeClock, setupAdmin, testApp } from "../test/helpers.js";
import { findEngine } from "./locate.js";
import { FrameReader, frame } from "./process.js";
import { describeEngineExit } from "./session-manager.js";

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

const posix = process.platform !== "win32";

function fakeEngineBinary(): string {
  const dir = mkdtempSync(join(tmpdir(), "pitika-fake-engine-"));
  cleanup.push(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const target = join(dir, "pitika-engine");
  copyFileSync(fileURLToPath(new URL("../test/fake-pitika-engine.mjs", import.meta.url)), target);
  chmodSync(target, 0o755);
  return target;
}

class EngineTunnel {
  readonly messages: EngineMessage[] = [];
  closed = false;
  constructor(readonly socket: WebSocket) {
    socket.on("message", (data) => {
      this.messages.push(decodeEngineMessage(new Uint8Array(data as Buffer)));
    });
    socket.on("close", () => {
      this.closed = true;
    });
  }
  statuses(): EngineStatus[] {
    return this.messages.flatMap((m) => (m.type === "status" ? [m.status] : []));
  }
  async until(predicate: () => boolean, what: string, timeoutMs = 8000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() > deadline) {
        throw new Error(
          `Timed out waiting for ${what}; got ${JSON.stringify(this.messages.map((m) => (m.type === "status" ? m.status : m.type)))}`,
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

async function harness(binary: string | null): Promise<Harness> {
  const clock = new FakeClock();
  const app = await testApp({
    now: clock.now,
    env: { PITIKA_PITIKAENGINE_PATH: binary ?? "/nonexistent/pitika-engine" },
  });
  cleanup.push(() => app.close());
  await app.listen({ host: "127.0.0.1", port: 0 });
  const port = (app.server.address() as AddressInfo).port;
  const { client: admin } = await setupAdmin(app, clock);
  return { app, admin, base: `127.0.0.1:${String(port)}` };
}

async function openDemo(h: Harness, width = 640, height = 480): Promise<EngineTunnel> {
  const response = await h.admin.post("/api/v1/engine/demo", { width, height });
  expect(response.statusCode, response.body).toBe(201);
  const { token } = response.json<{ token: string }>();
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(
      `ws://${h.base}/api/v1/tunnels/engine?token=${token}&width=${String(width)}&height=${String(height)}`,
      ENGINE_SUBPROTOCOL,
      { headers: { origin: `http://${h.base}` } },
    );
    const tunnel = new EngineTunnel(socket);
    socket.once("open", () => {
      resolve(tunnel);
    });
    socket.once("unexpected-response", (_req, res) => {
      reject(new Error(`HTTP ${String(res.statusCode)}`));
    });
    socket.once("error", reject);
  });
}

describe("stdio framing", () => {
  it("splits frames across arbitrary chunk boundaries", () => {
    const reader = new FrameReader();
    const bytes = Buffer.concat([frame(Uint8Array.of(1, 2, 3)), frame(Uint8Array.of(9))]);
    const out: Buffer[] = [];
    for (const byte of bytes) out.push(...reader.push(Buffer.of(byte)));
    expect(out.map((b) => [...b])).toEqual([[1, 2, 3], [9]]);
    // Several frames in one chunk, then a frame split over a large first chunk and a tail.
    const many = new FrameReader();
    expect(many.push(bytes).map((b) => [...b])).toEqual([[1, 2, 3], [9]]);
    const big = frame(new Uint8Array(1000).fill(5));
    const glued = Buffer.concat([big, frame(Uint8Array.of(4))]);
    const split = new FrameReader();
    const got = [...split.push(glued.subarray(0, 1200)), ...split.push(glued.subarray(1200))];
    expect(got.map((b) => b.length)).toEqual([1000, 1]);
  });

  it("rejects zero and oversized lengths", () => {
    expect(() => new FrameReader().push(Buffer.from([0, 0, 0, 0]))).toThrow();
    expect(() => new FrameReader(10).push(Buffer.from([0, 0, 0, 11]))).toThrow();
  });

  it("describes crashes in plain words", () => {
    expect(describeEngineExit({ code: 7, signal: null, stderr: "" })).toContain(
      "exited with code 7",
    );
    expect(describeEngineExit({ code: null, signal: "SIGSEGV", stderr: "" })).toContain("SIGSEGV");
  });
});

describe.runIf(posix)("engine manager with a FAKE engine", () => {
  it("relays only allowed messages and turns READY into a status", async () => {
    const h = await harness(fakeEngineBinary());
    const t = await openDemo(h);
    await t.until(() => t.messages.some((m) => m.type === "size"), "size");
    expect(t.statuses().map((s) => s.state)).toEqual(["connecting", "ready"]);
    expect(t.statuses()[1]).toMatchObject({ kind: "display", clipboard: true });
    // START / READY / LOG from the engine never reach the browser (they would fail to decode
    // as browser messages anyway; here we check that only status + size arrived).
    expect(t.messages.map((m) => m.type)).toEqual(["status", "status", "size"]);

    t.send({ type: "clipboard", kind: 0, data: new TextEncoder().encode("hello") });
    t.send({ type: "key", down: true, keysym: 0x61, code: "KeyA" });
    await t.until(() => t.messages.some((m) => m.type === "frameEnd"), "frame end");
    const clip = t.messages.find((m) => m.type === "clipboard");
    expect(clip?.type === "clipboard" && new TextDecoder().decode(clip.data)).toBe("hello");

    // A browser trying to send a control message (STOP) is ignored, not obeyed.
    t.socket.send(Uint8Array.of(ENGINE_OP.stop));
    // PING is answered by the server itself.
    t.send({ type: "ping", data: Uint8Array.of(7) });
    await t.until(() => t.messages.some((m) => m.type === "pong"), "pong");
    expect(t.closed).toBe(false);
  });

  it("a crashed engine closes only its own session, with the exit code", async () => {
    const h = await harness(fakeEngineBinary());
    const healthy = await openDemo(h, 640, 480);
    await healthy.until(() => healthy.statuses().some((s) => s.state === "ready"), "ready");
    const crashing = await openDemo(h, 111, 480);
    await crashing.until(() => crashing.statuses().some((s) => s.state === "closed"), "closed");
    const last = crashing.statuses().at(-1);
    expect(last?.code).toBe("engine_exited");
    expect(last?.message).toContain("exited with code 7");
    await crashing.until(() => crashing.closed, "socket closed");
    // The other session keeps working.
    healthy.send({ type: "key", down: true, keysym: 0x62, code: "KeyB" });
    await healthy.until(() => healthy.messages.some((m) => m.type === "frameEnd"), "frame end");
    expect(healthy.closed).toBe(false);
  });

  it("passes the engine's ERROR to the browser", async () => {
    const h = await harness(fakeEngineBinary());
    const t = await openDemo(h, 222, 480);
    await t.until(() => t.statuses().some((s) => s.state === "closed"), "closed");
    expect(t.statuses().at(-1)).toMatchObject({
      code: "fake_refused",
      message: "The fake engine refused.",
    });
  });

  it("stops the engine when the tab closes", async () => {
    const h = await harness(fakeEngineBinary());
    const t = await openDemo(h);
    await t.until(() => t.statuses().some((s) => s.state === "ready"), "ready");
    expect(h.app.ctx.engine.openCount).toBe(1);
    t.socket.close();
    const deadline = Date.now() + 5000;
    while (h.app.ctx.engine.openCount > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(h.app.ctx.engine.openCount).toBe(0);
  });

  it("reports status to admins only", async () => {
    const h = await harness(fakeEngineBinary());
    const info = await h.admin.get("/api/v1/engine");
    expect(info.statusCode).toBe(200);
    // The fake engine does not answer --capabilities, so it is reported as a problem.
    expect(info.json<{ available: boolean }>().available).toBe(false);
  });
});

describe("engine manager without an engine", () => {
  it("refuses the demo with a clear message", async () => {
    const h = await harness(null);
    const response = await h.admin.post("/api/v1/engine/demo", { width: 640, height: 480 });
    expect(response.statusCode).toBe(503);
    expect(response.json<{ error: { code: string } }>().error.code).toBe("engine_missing");
    const info = (await h.admin.get("/api/v1/engine")).json<{
      available: boolean;
      problem: string;
    }>();
    expect(info.available).toBe(false);
    expect(info.problem).toContain("not installed");
  });

  it("rejects tunnels without a valid token", async () => {
    const h = await harness(null);
    await expect(
      new Promise((resolve, reject) => {
        const socket = new WebSocket(
          `ws://${h.base}/api/v1/tunnels/engine?token=${"x".repeat(40)}`,
          ENGINE_SUBPROTOCOL,
        );
        socket.once("open", resolve);
        socket.once("unexpected-response", (_req, res) => {
          reject(new Error(`HTTP ${String(res.statusCode)}`));
        });
      }),
    ).rejects.toThrow("HTTP 401");
  });
});

const realBinary = process.env.PITIKA_TEST_ENGINE_BIN ?? findEngine(undefined);

describe.runIf(realBinary !== null)("REAL pitika-engine binary: built-in test display", () => {
  it("reports capabilities", async () => {
    const h = await harness(realBinary);
    const info = (await h.admin.get("/api/v1/engine")).json<{
      available: boolean;
      protocols: string[];
      protocolVersion: number;
    }>();
    expect(info.available).toBe(true);
    expect(info.protocolVersion).toBe(1);
    expect(info.protocols).toContain("demo");
  });

  it("draws the test pattern, reacts to input, echoes the clipboard and resizes", async () => {
    const h = await harness(realBinary);
    const t = await openDemo(h, 320, 240);
    await t.until(() => t.messages.some((m) => m.type === "frameEnd"), "first frame");
    expect(t.messages.find((m) => m.type === "size")).toMatchObject({ width: 320, height: 240 });
    // E4: pictures come compressed (RECT_ZLIB) when that is smaller, raw otherwise.
    expect(t.messages.some((m) => m.type === "rectRaw" || m.type === "rectZlib")).toBe(true);
    expect(t.messages.some((m) => m.type === "rectFill")).toBe(true);

    t.send({ type: "clipboard", kind: 0, data: new TextEncoder().encode("ping") });
    await t.until(() => t.messages.some((m) => m.type === "clipboard"), "clipboard echo");
    const clip = t.messages.find((m) => m.type === "clipboard");
    expect(clip?.type === "clipboard" && new TextDecoder().decode(clip.data)).toBe(
      "PitikaEngine received: ping",
    );

    t.send({ type: "resize", width: 400, height: 300, dpi: 96 });
    await t.until(
      () => t.messages.some((m) => m.type === "size" && m.width === 400 && m.height === 300),
      "resized",
    );
    const before = t.messages.length;
    t.send({ type: "mouse", x: 10, y: 10, buttons: 1, wheelY: 0, wheelX: 0 });
    await t.until(() => t.messages.length > before, "pointer drawing");
    t.socket.close();
  });
});
