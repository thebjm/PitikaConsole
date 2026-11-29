/* PitikaConsole service worker (Phase 6).
 *
 * Caches ONLY the app shell (index.html) and static files (hashed /assets/*, /brand/*, the
 * manifest and favicon) so the installed app opens fast. It never handles:
 *   - /api/*   (signed-in data, auth, tickets; always network)
 *   - /proxy/* (device web UIs through the built-in reverse proxy)
 *   - WebSockets (not routed through service workers at all)
 *   - anything cross-origin or not a GET
 * Plain script on purpose: no build tooling, readable in one sitting. The build fills in the
 * version and the precache list (see vite.config.ts, plugin "pitika-service-worker").
 */
"use strict";

const VERSION = "__PITIKA_VERSION__";
const PRECACHE = /* __PITIKA_PRECACHE__ */ [];
const SHELL_CACHE = "pitika-shell-" + VERSION;
const SHELL_URL = "/index.html";

/** Static files refreshed in the background (fixed names, may change between versions). */
const REVALIDATE = ["/brand/", "/manifest.webmanifest", "/favicon.ico", "/icon.svg"];

/**
 * How a request is handled: "network" (left to the browser, never cached), "navigate"
 * (network first, cached shell when offline), "cache-first" (hashed, immutable files) or
 * "revalidate" (cached copy now, refreshed in the background).
 */
function strategyFor(request, origin) {
  if (request.method !== "GET") return "network";
  const url = new URL(request.url);
  if (url.origin !== origin) return "network";
  const path = url.pathname;
  if (path === "/api" || path.startsWith("/api/")) return "network";
  if (path === "/proxy" || path.startsWith("/proxy/")) return "network";
  if (path === "/sw.js") return "network";
  if (request.mode === "navigate") {
    // Only top-level pages. Frames (web tabs) always go to the network.
    return request.destination === "document" || request.destination === ""
      ? "navigate"
      : "network";
  }
  if (path.startsWith("/assets/")) return "cache-first";
  if (REVALIDATE.some((prefix) => path === prefix || path.startsWith(prefix))) return "revalidate";
  return "network";
}

/** Only complete, same-origin answers are cached (never errors, redirects or opaque ones). */
function cacheable(response) {
  return Boolean(response) && response.ok && response.type === "basic" && response.status === 200;
}

// Exposed for the unit test, which runs this file in a sandbox.
self.__pitika = { VERSION, PRECACHE, SHELL_CACHE, strategyFor, cacheable };

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) => cache.addAll(PRECACHE)),
    // No skipWaiting(): the new version waits until the user presses Reload.
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith("pitika-shell-") && key !== SHELL_CACHE)
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") self.skipWaiting();
});

async function networkFirstShell(request) {
  try {
    const response = await fetch(request);
    return response;
  } catch (error) {
    const cached = await caches.match(SHELL_URL, { cacheName: SHELL_CACHE });
    if (cached) return cached;
    throw error;
  }
}

async function cacheFirst(request) {
  const cache = await caches.open(SHELL_CACHE);
  const cached = await cache.match(request);
  if (cached) return cached;
  const response = await fetch(request);
  if (cacheable(response)) await cache.put(request, response.clone());
  return response;
}

async function staleWhileRevalidate(event) {
  const cache = await caches.open(SHELL_CACHE);
  const cached = await cache.match(event.request);
  const refresh = fetch(event.request).then(async (response) => {
    if (cacheable(response)) await cache.put(event.request, response.clone());
    return response;
  });
  if (cached) {
    event.waitUntil(refresh.catch(() => undefined));
    return cached;
  }
  return refresh;
}

self.addEventListener("fetch", (event) => {
  const strategy = strategyFor(event.request, self.location.origin);
  if (strategy === "network") return; // the browser handles it as if there were no worker
  if (strategy === "navigate") event.respondWith(networkFirstShell(event.request));
  else if (strategy === "cache-first") event.respondWith(cacheFirst(event.request));
  else event.respondWith(staleWhileRevalidate(event));
});
