import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { HealthResponseSchema } from "@pitikaconsole/shared";
import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";

const config = loadConfig({ NODE_ENV: "test", PITIKA_LOG_LEVEL: "silent" });

let app: FastifyInstance | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
});

describe("GET /api/v1/health", () => {
  it("returns a schema-valid ok body", async () => {
    app = await buildApp({ config, startedAt: Date.now() - 2000 });
    const response = await app.inject({ method: "GET", url: "/api/v1/health" });

    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toMatch(/application\/json/);
    expect(response.headers["cache-control"]).toBe("no-store");
    const body = HealthResponseSchema.parse(response.json());
    expect(body.status).toBe("ok");
    expect(body.apiVersion).toBe("v1");
    expect(body.uptimeSeconds).toBeGreaterThanOrEqual(2);
  });

  it("sends a strict CSP and other security headers", async () => {
    app = await buildApp({ config });
    const response = await app.inject({ method: "GET", url: "/api/v1/health" });
    const csp = String(response.headers["content-security-policy"]);

    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain("unsafe-inline");
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
    expect(response.headers["x-powered-by"]).toBeUndefined();
  });
});

describe("unknown routes", () => {
  it("return a JSON 404 under the API prefix", async () => {
    app = await buildApp({ config });
    const response = await app.inject({ method: "GET", url: "/api/v1/nope" });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: { code: "not_found", message: "Not found" } });
  });
});
