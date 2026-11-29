import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { BREAKPOINTS, layoutModeFor } from "../lib/layoutMode";
import { precacheList } from "../../sw/precache.mjs";

interface SwPolicy {
  VERSION: string;
  PRECACHE: string[];
  strategyFor: (
    request: { url: string; method: string; mode: string; destination: string },
    origin: string,
  ) => string;
  cacheable: (response: unknown) => boolean;
}

/** Run the real apps/web/sw/sw.js in a sandbox and read the policy it exposes. */
function loadWorker(): { policy: SwPolicy; events: string[] } {
  const source = readFileSync(
    resolve(dirname(fileURLToPath(import.meta.url)), "../../sw/sw.js"),
    "utf8",
  );
  const events: string[] = [];
  const scope: Record<string, unknown> = {
    addEventListener: (type: string) => events.push(type),
    location: { origin: "https://console.home.arpa" },
  };
  runInNewContext(source, { self: scope, URL, caches: {}, fetch: () => undefined });
  return { policy: scope.__pitika as SwPolicy, events };
}

const ORIGIN = "https://console.home.arpa";
const req = (
  path: string,
  extra: Partial<{ method: string; mode: string; destination: string }> = {},
) => ({
  url: path.startsWith("http") ? path : `${ORIGIN}${path}`,
  method: "GET",
  mode: "cors",
  destination: "",
  ...extra,
});

describe("service worker routing", () => {
  const { policy, events } = loadWorker();

  it("listens for install, activate, message and fetch", () => {
    expect(events.sort()).toEqual(["activate", "fetch", "install", "message"]);
    expect(policy.VERSION).toBe("__PITIKA_VERSION__"); // filled in by the build
  });

  it("never handles the API, the reverse proxy, other sites or non-GET requests", () => {
    for (const path of [
      "/api/v1/me",
      "/api/v1/me/preferences",
      "/api/v1/ws/ticket",
      "/api",
      "/proxy/abc/index.html",
      "/proxy/abc/assets/app-12345678.js",
      "/sw.js",
      "/somewhere-else",
    ]) {
      expect(policy.strategyFor(req(path), ORIGIN), path).toBe("network");
    }
    expect(policy.strategyFor(req("https://cdn.example.com/assets/x-12345678.js"), ORIGIN)).toBe(
      "network",
    );
    expect(policy.strategyFor(req("/assets/app-12345678.js", { method: "POST" }), ORIGIN)).toBe(
      "network",
    );
  });

  it("serves the shell for page loads but not for frames (web tabs)", () => {
    expect(
      policy.strategyFor(req("/", { mode: "navigate", destination: "document" }), ORIGIN),
    ).toBe("navigate");
    expect(
      policy.strategyFor(req("/login", { mode: "navigate", destination: "iframe" }), ORIGIN),
    ).toBe("network");
    expect(
      policy.strategyFor(
        req("/api/v1/export", { mode: "navigate", destination: "document" }),
        ORIGIN,
      ),
    ).toBe("network");
  });

  it("caches hashed assets first and refreshes icons in the background", () => {
    expect(policy.strategyFor(req("/assets/index-AbC12345.js"), ORIGIN)).toBe("cache-first");
    expect(policy.strategyFor(req("/brand/icon-192.png"), ORIGIN)).toBe("revalidate");
    expect(policy.strategyFor(req("/manifest.webmanifest"), ORIGIN)).toBe("revalidate");
  });

  it("stores only complete same-origin answers", () => {
    expect(policy.cacheable({ ok: true, type: "basic", status: 200 })).toBe(true);
    expect(policy.cacheable({ ok: false, type: "basic", status: 404 })).toBe(false);
    expect(policy.cacheable({ ok: false, type: "opaque", status: 0 })).toBe(false);
    expect(policy.cacheable({ ok: true, type: "cors", status: 200 })).toBe(false);
    expect(policy.cacheable(null)).toBe(false);
  });
});

describe("precacheList", () => {
  it("takes the shell, assets and icons, never source maps or the worker itself", () => {
    expect(
      precacheList(
        [
          "index.html",
          "assets/index-AbC12345.js",
          "assets/index-AbC12345.js.map",
          "assets/index-Zz998877.css",
          "brand/icon-192.png",
          "favicon.ico",
          "sw.js",
          "deep/other/file.txt",
        ],
        ["manifest.webmanifest", "icon.svg"],
      ),
    ).toEqual([
      "/assets/index-AbC12345.js",
      "/assets/index-Zz998877.css",
      "/brand/icon-192.png",
      "/favicon.ico",
      "/icon.svg",
      "/index.html",
      "/manifest.webmanifest",
    ]);
  });
});

describe("layoutModeFor", () => {
  it("switches at Tailwind's md and lg breakpoints", () => {
    expect(layoutModeFor(360)).toBe("phone");
    expect(layoutModeFor(BREAKPOINTS.tablet - 1)).toBe("phone");
    expect(layoutModeFor(BREAKPOINTS.tablet)).toBe("tablet");
    expect(layoutModeFor(BREAKPOINTS.desktop - 1)).toBe("tablet");
    expect(layoutModeFor(BREAKPOINTS.desktop)).toBe("desktop");
    expect(layoutModeFor(2560)).toBe("desktop");
  });
});
