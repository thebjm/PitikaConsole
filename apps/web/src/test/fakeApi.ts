import type { MeResponse } from "@pitikaconsole/shared";
import { vi } from "vitest";

export type Handler = (body: unknown) => { status?: number; body?: unknown };
/** Keys are "METHOD /path" (query string ignored). Values are a JSON body or a handler. */
export type Routes = Record<string, unknown>;

export const healthBody = {
  status: "ok",
  name: "pitikaconsole",
  version: "0.1.0",
  apiVersion: "v1",
  uptimeSeconds: 12,
  time: "2026-11-27T17:00:00.000Z",
};

export const brandingBody = {
  organizationName: null,
  logoUrl: null,
  logoType: null,
  logoWidth: null,
  logoHeight: null,
  updatedAt: null,
  version: "0.1.0",
};

export const unlockedVault = {
  initialized: true,
  locked: false,
  idleTimeoutSeconds: 900,
  autoLockAt: null,
  access: "active",
  personal: "active",
  sharedUnlocked: true,
  personalUnlocked: true,
};

/** Replace fetch with a tiny router over JSON responses. Unknown routes answer 404. */
export function mockApi(routes: Routes) {
  const all: Routes = {
    "GET /api/v1/health": healthBody,
    "GET /api/v1/branding": brandingBody,
    // Unlocked by default (shared credential lists need it); tests override it to lock.
    "GET /api/v1/vault/status": unlockedVault,
    ...routes,
  };
  const fetchMock = vi.fn<typeof fetch>().mockImplementation((input, init) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      "http://localhost",
    );
    const method = (init?.method ?? "GET").toUpperCase();
    const entry = all[`${method} ${url.pathname}`];
    let status = 200;
    let body: unknown = entry;
    if (entry === undefined) {
      status = 404;
      body = { error: { code: "not_found", message: "Not found" } };
    } else if (typeof entry === "function") {
      const raw = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
      const result = (entry as Handler)(raw);
      status = result.status ?? 200;
      body = result.body;
    }
    if (status === 204) return Promise.resolve(new Response(null, { status }));
    return Promise.resolve(
      new Response(JSON.stringify(body ?? {}), {
        status,
        headers: { "content-type": "application/json" },
      }),
    );
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

export const adminSession: MeResponse = {
  state: "authenticated",
  csrfToken: "csrf-token-0123456789abcdef",
  mfaRequiredForAll: false,
  user: {
    id: "0190a0a0-0000-7000-8000-0000000000aa",
    username: "admin",
    role: "admin",
    mfaEnabled: true,
    disabled: false,
    createdAt: "2026-11-28T10:00:00.000Z",
    lastLoginAt: null,
  },
};
