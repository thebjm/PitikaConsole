import { describe, expect, it, vi } from "vitest";
import { ApiError, createApiClient, normalizeBaseUrl } from "./api-client.js";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const health = {
  status: "ok",
  name: "pitikaconsole",
  version: "0.1.0",
  apiVersion: "v1",
  uptimeSeconds: 3,
  time: "2026-11-27T17:00:00.000Z",
};

describe("normalizeBaseUrl", () => {
  it("keeps empty as same-origin and strips trailing slashes", () => {
    expect(normalizeBaseUrl("")).toBe("");
    expect(normalizeBaseUrl("https://pitika.home.arpa:8443/")).toBe(
      "https://pitika.home.arpa:8443",
    );
    expect(normalizeBaseUrl("https://host/console//")).toBe("https://host/console");
  });

  it("rejects non-http schemes", () => {
    expect(() => normalizeBaseUrl("file:///etc/passwd")).toThrow(/http or https/);
  });
});

describe("createApiClient", () => {
  it("fetches and validates /api/v1/health", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(200, health));
    const client = createApiClient({ baseUrl: "https://srv:8443", fetch: fetchMock });

    await expect(client.getHealth()).resolves.toEqual(health);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://srv:8443/api/v1/health",
      expect.objectContaining({ method: "GET" }),
    );
  });

  it("surfaces server error bodies as ApiError", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse(503, { error: { code: "unavailable", message: "down" } }));
    const client = createApiClient({ baseUrl: "", fetch: fetchMock });

    const error = await client.getHealth().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 503, code: "unavailable" });
  });

  it("rejects bodies that do not match the schema", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(200, { status: "ok" }));
    const client = createApiClient({ baseUrl: "", fetch: fetchMock });

    await expect(client.getHealth()).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("builds ws/wss URLs from the base URL or the page origin", () => {
    const remote = createApiClient({ baseUrl: "https://srv:8443", fetch: vi.fn<typeof fetch>() });
    expect(remote.wsUrl("/api/v1/ws")).toBe("wss://srv:8443/api/v1/ws");

    const sameOrigin = createApiClient({ baseUrl: "", fetch: vi.fn<typeof fetch>() });
    expect(sameOrigin.wsUrl("/api/v1/ws", "http://127.0.0.1:5173")).toBe(
      "ws://127.0.0.1:5173/api/v1/ws",
    );
    expect(() => sameOrigin.wsUrl("/api/v1/ws")).toThrow();
  });
});
