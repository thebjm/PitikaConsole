import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import WebSocket from "ws";
import { WsServerMessageSchema } from "@pitikaconsole/shared";
import type { WsServerMessage } from "@pitikaconsole/shared";
import { FakeClock, TestClient, setupAdmin, testApp } from "../test/helpers.js";

let app: FastifyInstance | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
});

interface Started {
  host: string;
  client: TestClient;
}

async function startServer(allowedOrigins = ""): Promise<Started> {
  app = await testApp({ env: { PITIKA_ALLOWED_ORIGINS: allowedOrigins } });
  const { client } = await setupAdmin(app, new FakeClock(Date.now()));
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  if (address === null || typeof address === "string") throw new Error("no address");
  return { host: `127.0.0.1:${String(address.port)}`, client };
}

async function ticket(client: TestClient): Promise<string> {
  const response = await client.post("/api/v1/ws/ticket");
  expect(response.statusCode).toBe(200);
  return response.json<{ ticket: string }>().ticket;
}

/** Collect messages in order; resolve each `next()` as soon as a message is available. */
function messageQueue(socket: WebSocket): () => Promise<WsServerMessage> {
  const buffered: WsServerMessage[] = [];
  const waiting: ((message: WsServerMessage) => void)[] = [];
  socket.on("message", (data: Buffer) => {
    const message = WsServerMessageSchema.parse(JSON.parse(data.toString("utf8")));
    const resolver = waiting.shift();
    if (resolver) resolver(message);
    else buffered.push(message);
  });
  return () => {
    const message = buffered.shift();
    if (message !== undefined) return Promise.resolve(message);
    return new Promise((resolve) => waiting.push(resolve));
  };
}

function open(url: string, origin?: string): WebSocket {
  return new WebSocket(url, origin === undefined ? {} : { origin });
}

function handshakeStatus(socket: WebSocket): Promise<number> {
  return new Promise<number>((resolve) => {
    socket.on("unexpected-response", (_request, response) => {
      resolve(response.statusCode ?? 0);
    });
    socket.on("open", () => {
      resolve(101);
      socket.close();
    });
  });
}

describe("WebSocket /api/v1/ws", () => {
  it("greets, reports the vault state, answers ping with pong and rejects junk", async () => {
    const { host, client } = await startServer();
    const socket = open(`ws://${host}/api/v1/ws?ticket=${await ticket(client)}`, `http://${host}`);
    const next = messageQueue(socket);

    expect(await next()).toMatchObject({ type: "hello", apiVersion: "v1" });
    // Setup leaves the vault unlocked for the first admin.
    expect(await next()).toMatchObject({ type: "vault.state", locked: false });

    socket.send(JSON.stringify({ type: "ping", id: "abc" }));
    expect(await next()).toMatchObject({ type: "pong", id: "abc" });

    socket.send("not json");
    expect(await next()).toMatchObject({ type: "error", code: "invalid_message" });

    socket.close();
  });

  it("requires a ticket, and each ticket works only once", async () => {
    const { host, client } = await startServer();
    expect(await handshakeStatus(open(`ws://${host}/api/v1/ws`, `http://${host}`))).toBe(401);

    const single = await ticket(client);
    const url = `ws://${host}/api/v1/ws?ticket=${single}`;
    expect(await handshakeStatus(open(url, `http://${host}`))).toBe(101);
    expect(await handshakeStatus(open(url, `http://${host}`))).toBe(401);
  });

  it("does not issue tickets without a fully signed-in session", async () => {
    const { client } = await startServer();
    const anonymous = new TestClient(client.app);
    expect((await anonymous.post("/api/v1/ws/ticket")).statusCode).toBe(401);
  });

  it("closes the socket when the session logs out", async () => {
    const { host, client } = await startServer();
    const socket = open(`ws://${host}/api/v1/ws?ticket=${await ticket(client)}`, `http://${host}`);
    await new Promise((resolve) => socket.once("open", resolve));
    const closed = new Promise<number>((resolve) =>
      socket.on("close", (code) => {
        resolve(code);
      }),
    );
    expect((await client.post("/api/v1/auth/logout")).statusCode).toBe(204);
    expect(await closed).toBe(4401);
  });

  it("refuses a handshake from a foreign origin", async () => {
    const { host, client } = await startServer();
    const socket = open(
      `ws://${host}/api/v1/ws?ticket=${await ticket(client)}`,
      "https://evil.example",
    );
    expect(await handshakeStatus(socket)).toBe(403);
  });

  it("accepts an explicitly allowed origin", async () => {
    const { host, client } = await startServer("https://pitika.home.arpa:8443");
    const socket = open(
      `ws://${host}/api/v1/ws?ticket=${await ticket(client)}`,
      "https://pitika.home.arpa:8443",
    );
    const next = messageQueue(socket);
    expect(await next()).toMatchObject({ type: "hello" });
    socket.close();
  });

  it("closes the socket on an oversized frame", async () => {
    const { host, client } = await startServer();
    const socket = open(`ws://${host}/api/v1/ws?ticket=${await ticket(client)}`, `http://${host}`);
    await new Promise((resolve) => socket.once("open", resolve));

    const closed = new Promise<number>((resolve) =>
      socket.on("close", (code) => {
        resolve(code);
      }),
    );
    socket.send("x".repeat(10_000));
    expect(await closed).toBe(1009);
  });
});
