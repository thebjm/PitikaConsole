import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import Fastify from "fastify";
import { loggerOptions } from "./logger.js";

function captureLogger(): { lines: string[]; stream: Writable } {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      lines.push(chunk.toString("utf8"));
      callback();
    },
  });
  return { lines, stream };
}

describe("logger redaction", () => {
  it("redacts credential headers, secret fields and query strings", async () => {
    const { lines, stream } = captureLogger();
    const app = Fastify({ logger: { ...loggerOptions({ logLevel: "info" }), stream } });
    app.get("/echo", (request, reply) => {
      request.log.info({ password: "hunter2", nested: { token: "abc123" } }, "handled");
      return reply.send({ ok: true });
    });

    await app.inject({
      method: "GET",
      url: "/echo?token=single-use-secret",
      headers: { authorization: "Bearer topsecret", cookie: "sid=s3cr3t" },
    });
    await app.close();

    const output = lines.join("");
    expect(output).toContain("handled");
    expect(output).toContain("[REDACTED]");
    for (const secret of ["hunter2", "abc123", "single-use-secret", "topsecret", "s3cr3t"]) {
      expect(output).not.toContain(secret);
    }
  });

  it("keeps web-tab capability tokens and device paths out of request logs", async () => {
    const { lines, stream } = captureLogger();
    const app = Fastify({ logger: { ...loggerOptions({ logLevel: "info" }), stream } });
    app.get("/proxy/*", (_request, reply) => reply.send({ ok: true }));
    await app.inject({
      method: "GET",
      url: "/proxy/conn-1/CapabilityTokenValue123/admin/secret-page",
    });
    await app.inject({ method: "GET", url: "/proxy/conn-1/CapabilityTokenValue123" });
    await app.close();
    const output = lines.join("");
    expect(output).toContain("/proxy/conn-1/***");
    expect(output).not.toContain("CapabilityTokenValue123");
    expect(output).not.toContain("secret-page");
  });
});
