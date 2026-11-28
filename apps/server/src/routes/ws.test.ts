import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import WebSocket from "ws";
import { WsServerMessageSchema } from "@pitikaconsole/shared";
import type { WsServerMessage } from "@pitikaconsole/shared";
import { buildApp } from "../app.js";
import { loadConfig } from "../config.js";

let app: FastifyInstance | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function startServer(allowedOrigins = ""): Promise<string> {
  const config = loadConfig({
    NODE_ENV: "test",
    PITIKA_LOG_LEVEL: "silent",
    PITIKA_ALLOWED_ORIGINS: allowedOrigins,
  });
  app = await buildApp({ config });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  if (address === null || typeof address === "string") throw new Error("no address");
  return `127.0.0.1:${address.port}`;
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

describe("WebSocket /api/v1/ws", () => {
  it("greets, answers ping with pong and rejects junk", async () => {
    const host = await startServer();
    const socket = open(`ws://${host}/api/v1/ws`, `http://${host}`);
    const next = messageQueue(socket);

    expect(await next()).toMatchObject({ type: "hello", apiVersion: "v1" });

    socket.send(JSON.stringify({ type: "ping", id: "abc" }));
    expect(await next()).toMatchObject({ type: "pong", id: "abc" });

    socket.send("not json");
    expect(await next()).toMatchObject({ type: "error", code: "invalid_message" });

    socket.close();
  });

  it("refuses a handshake from a foreign origin", async () => {
    const host = await startServer();
    const socket = open(`ws://${host}/api/v1/ws`, "https://evil.example");

    const status = await new Promise<number>((resolve) => {
      socket.on("unexpected-response", (_request, response) => {
        resolve(response.statusCode ?? 0);
      });
      socket.on("open", () => {
        resolve(101);
      });
    });
    expect(status).toBe(403);
  });

  it("accepts an explicitly allowed origin", async () => {
    const host = await startServer("https://pitika.home.arpa:8443");
    const socket = open(`ws://${host}/api/v1/ws`, "https://pitika.home.arpa:8443");
    const next = messageQueue(socket);

    expect(await next()).toMatchObject({ type: "hello" });
    socket.close();
  });

  it("closes the socket on an oversized frame", async () => {
    const host = await startServer();
    const socket = open(`ws://${host}/api/v1/ws`, `http://${host}`);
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
