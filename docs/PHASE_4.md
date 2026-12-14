# Phase 4: Web tabs through the built-in reverse proxy

## What was built

**Web sub-tab** (`apps/web/src/features/web/WebPanel.tsx`)

- Open a device's web UI from the connect chooser (sidebar click or **Connect** on the Devices
  page). Each opens its own dockview sub-tab with a sandboxed `<iframe>`.
- Toolbar: **Back**, **Forward**, **Reload**, **Home** (the saved start page), an **address
  bar** that shows the device URL (`https://192.168.1.1/status`) and accepts a path or a full
  URL on the same origin, **New tab** (opens the proxied page in a browser tab), **Focus** /
  **Full screen** (same as SSH/RDP tabs, Ctrl+Alt+Enter) and **Reopen** after an error.
  Other origins typed in the address bar are refused with a message: one connection = one
  device origin.
- Back/forward is the tab's own history (the iframe page reports each location change), so it
  never moves the PitikaConsole page itself.
- Closing the tab ends the web session on the server. The tab is StrictMode-safe (exactly one
  session is created in dev; a stale mount closes its session), tested.
- The status bar and **Sessions** page count web tabs with a `web` badge; admins can end them.

**Reverse proxy** (`apps/server/src/proxy/`)

- Route: `/proxy/<connectionId>/<tab token>/<device path>`. `POST /api/v1/sessions` for a `web`
  connection creates a web session and returns `{ web: { proxyBase, startPath, targetOrigin } }`.
- **No open proxy / SSRF:** the target origin (scheme, host, port) comes only from the saved
  connection URL; the request path is appended to that origin and the result must still have
  the same origin. Absolute URLs, `//host`, `..`, `%2e%2e`, `%2f`, backslashes and `@` tricks in
  the path are all tested. Redirects to another origin are never followed; the frame shows a
  small "This page wants to open <url>" page instead.
- **Auth:** the tab token is 32 random bytes (only its SHA-256 is stored), bound to the
  signed-in session and the connection, expires after `PITIKA_WEB_IDLE_MINUTES` idle and ends
  on tab close, sign-out, role change, user disable, device/connection delete or admin end.
  Operators and admins only; viewers get 403 (same rule as SSH/RDP). The PitikaConsole session
  cookie is still required on every request. Limit: `PITIKA_WEB_MAX_SESSIONS_PER_USER` (429).
- **Never forwarded to the device:** PitikaConsole cookies, `Authorization`, `X-CSRF-Token`,
  `X-Forwarded-*`, `Sec-Fetch-*` and hop-by-hop headers. `Host` is the device (or the
  connection's optional **Host header**), `Origin`/`Referer` are rewritten to the device.
- **Optional HTTP basic auth** from the vault credential on the connection (username +
  password), added server-side only; the vault must be unlocked (423 otherwise).
- **Frame-blocking removed:** `X-Frame-Options`, the device `Content-Security-Policy` (incl.
  `frame-ancestors`), HSTS, COOP/COEP/CORP and CORS headers are dropped from responses.
- **Cookies isolated per connection:** device `Set-Cookie` never reaches the browser. Cookies
  live in a server-side jar per (signed-in session, connection) with path/expiry/Secure/HttpOnly
  rules, and are sent back to the device server-side. Script-visible cookies are given to the
  page's `document.cookie` shim; HttpOnly ones stay on the server. The jar survives closing and
  reopening the tab while you stay signed in, and is dropped on sign-out.
- **Rewriting:** `Location`, `Refresh`, `Link`, `Content-Location`; HTML attributes (`href`,
  `src`, `action`, `formaction`, `srcset`, `poster`, `data`, inline `style`, meta refresh, …);
  CSS `url()` and `@import`. Root-relative and same-origin absolute URLs become
  `/proxy/<id>/<token>/…`; relative subresources (script, stylesheet, image, form action, …)
  are resolved against the document (or its device `<base href>`) and rewritten the same way,
  while relative links stay relative. gzip, deflate and br are decompressed for rewriting (limit
  `PITIKA_WEB_MAX_REWRITE_MB`); other content (images, downloads, JS, video) streams through
  untouched.
- **Injected shim** (small script, first in `<head>`): patches `fetch`, XHR, `WebSocket`,
  `EventSource`, `sendBeacon`, `window.open`, `Worker`/`SharedWorker`, URL setters on elements
  and new DOM nodes, and provides `document.cookie`, `localStorage` and `sessionStorage` (kept
  server-side per connection, because the sandboxed frame has no storage of its own). Inside a
  tab it first rewrites the page's own address to the device path (`/ada/auth`, not
  `/proxy/<id>/<token>/ada/auth`) and keeps `history.pushState/replaceState` on device paths,
  so single-page apps that route by `location.pathname` show the right page; navigations to
  that address come back through the escape page below. It reports the current location and
  title to the tab. (Fix after real Underscore ADA/ELA and Trend Micro DDI pages showed
  blank / 404 in tabs, 2026-12-14.) It also stands in for `top.location`/`parent.location`
  (device scripts are rewritten to point there): old UIs frame-bust with
  `top.location.href = self.location.href` (Trellix ePO, Trend Micro DDI), which the
  sandbox blocks with an uncaught error that stops rendering; going to the page already
  shown does nothing, going elsewhere loads that device page in the tab. Dojo's
  `iframe_history.html` helper frame (Trellix DAM) is likewise swapped for a quiet
  stand-in so it does not alert about blocked parent access.
- **WebSockets** to the device are relayed (`ws` client, subprotocols passed through), with the
  same token and origin checks.
- **Self-signed certificates:** the connection's **Ignore certificate errors** option; without
  it a certificate error shows a 502 page saying so.
- **Limits:** connect timeout `PITIKA_WEB_CONNECT_TIMEOUT_SECONDS` (504), response timeout
  `PITIKA_WEB_RESPONSE_TIMEOUT_SECONDS` (504), request body `PITIKA_WEB_MAX_UPLOAD_MB` (413).
- **Audit:** `web.open` (device, origin) and `web.close` (reason, request count). Page contents
  and URLs visited are never logged or audited; request logs show `/proxy/<id>/***`.

**Isolation from the main app (same origin)**

- Proxied responses carry `Content-Security-Policy: sandbox allow-scripts allow-forms
allow-popups allow-modals allow-downloads allow-pointer-lock allow-presentation` and the
  iframe has the same `sandbox` list. There is deliberately no `frame-ancestors`: a device
  page that frames its own pages has an opaque-origin ancestor once sandboxed, and no
  `frame-ancestors` value matches an opaque ancestor, so `'self'` silently blanked those
  inner frames; framing a proxied page still needs its unguessable per-tab token URL.
  Without
  `allow-same-origin` the device page runs in an opaque origin: it cannot read PitikaConsole's
  cookies, storage, DOM or call `/api` with your session, and it cannot navigate the top page.
  This also holds for **New tab**, because the sandbox comes from the response header.
- The main app CSP is unchanged except `frame-src 'self'` (was `'none'`) so it can frame
  `/proxy/…`; `frame-ancestors 'none'` stays for the app itself.
- If a device page escapes the proxy (a hard-coded link the shim missed, e.g. `/login`), the
  server answers any non-proxy iframe navigation (`Sec-Fetch-Dest: iframe`) with a tiny page
  that tells the tab where it wanted to go; the tab maps it back into the proxy. The app itself
  is never rendered inside a frame.

**Device form**

- Web connection address, split so the port is typed once (follow-up after pitika-host testing):
  **Scheme** (http/https), the normal **Port** field (empty = 80/443 for the scheme; switching
  scheme moves a default port, a chosen one stays), **Host (optional)** (empty = the device's
  host) and **Start page** (a path on the device with optional `?query` and `#hash`, e.g.
  `/login` or `/ui/#/dashboard`; default `/`). **Or paste a full URL** fills all four at once.
  A live **Opens:** line shows the resulting start URL. The values live in the same options
  JSON as the advanced box (`scheme`, `host`, `startPage`), so the two never disagree.
- **Ignore certificate errors**, optional **Host header** (only for devices that insist on a
  specific host name; leave empty normally), optional **credential** (sent as HTTP basic auth).
  URLs with `user:pass@` are rejected; use a credential instead.
- **Web** is enabled in the connect chooser and the Devices page. Services (systemd, Windows
  services, Docker) stay "Coming in Phase 5".

**Vite dev server** proxies `/proxy` (HTTP and WebSocket) to the API, like `/api`.

## Branding (separate commit)

The user's logo (`docs/assets/brand/PitikaConsole_Neon_Gateway_Logo.svg`, the original PNG
embedded unchanged) is used for the README banner, the setup / sign-in / 2FA screens, the
header mark, the Welcome panel, the favicon and the PWA icons. Only crops and resizes; see the
README "Logo" section.

## Decisions

- **Same origin + sandbox** instead of a second origin/port for the proxy: no extra TLS name,
  port or Caddy config, works through the SSH tunnel, and the opaque-origin sandbox removes the
  same-origin risk. A separate proxy origin is a possible later hardening.
- **Token in the path** (not a cookie): the frame has no cookies of its own in a sandbox, and
  a path token keeps each tab's capability separate. The main session cookie is still checked.
- **Server-side cookie jar** instead of renaming/path-scoping `Set-Cookie`: device cookies never
  touch the browser, so devices cannot collide with each other or with PitikaConsole.
- **Target = scheme://host:port, start page separate.** The connection's port field is
  authoritative; the start page can never change the origin (`//host`, `http://…`, `\\`,
  spaces and control characters are refused by the shared schema, server and form). The tab
  locks to that origin; Home and the first load go to the start page, `#hash` routes included
  (the hash stays client-side; the address bar shows it).
- **Older web connections** (one `url` option, often with a port field that did not match —
  the URL won) are rewritten once at server start (`apps/server/src/db/legacy-web.ts`,
  idempotent) and also read leniently by the proxy, form and status checks; the API still
  accepts `url` and converts it. Done in code, not SQL, because splitting a URL needs a real
  parser. Nobody needs to re-save anything.
- **Connection PATCH replaces `options` as a whole** when they are sent (was: merged), so a
  cleared field (Host header, a checkbox back to default) really goes away.
- Status checks for a device whose first connection is web probe that web target's host and
  port.
- No new dependency. `ws` (already used by tests and `@fastify/websocket`) moved from
  devDependencies to dependencies for the WebSocket relay, same pinned version 8.23.0.

## Known gaps

- A page opened with **New tab** keeps the `/proxy/<id>/<token>/…` address (so reloading it
  works), so a single-page app that routes by `location.pathname` may still show blank /
  "not found" there; inside the PitikaConsole tab it sees the device path and works.
- IndexedDB, service workers and `document.domain` are not available in the sandboxed frame;
  the device's own CSP is removed.
- Cookie jars and stored `localStorage` live in memory: a server restart signs you out of the
  device UIs (and of PitikaConsole anyway).
- Script contents are not rewritten; absolute URLs built in JS strings are caught by the shim
  where they go through fetch/XHR/WebSocket/element setters, not otherwise.
- Browser → device WebSocket frames are limited to 64 KiB.
- The escape page relies on `Sec-Fetch-Dest` (all current browsers send it).
- Downloads work; drag-and-drop uploads depend on the device page.
- Only HTTP/1.1 to the device.

## Tests

271 in total (Phase 3: 242): server 147 (+22: 14 rewriting/URL/cookie units, 7 integration
with real in-process HTTP and self-signed HTTPS devices, 1 log redaction), web 81 (+7), shared
33, deploy 10. Integration covers frame-header stripping, redirect rewriting, cookie isolation
between connections, SSRF path tricks, token/connection mismatch, 401 / 403 viewer / 429 / 423,
DELETE and sign-out ending the session, basic auth, Host header, WebSocket relay and the escape
page.

Follow-up (web address split, dark-mode frame fix): **292 in total** — shared 45 (+12: start
page, URL split, legacy normalisation, target resolution), server 153 (+6: port field used,
start page with `?query#hash`, old single-URL record converted, off-device start pages
rejected, PATCH replaces options, status target and start-up fix), web 84 (+3: paste URL fills
fields, scheme switch moves the default port, old record opens split), deploy 10.

## Test on pitika-host

```bash
cd ~/projects/PitikaConsole
git fetch origin
git checkout phase-4-web-tabs
pnpm install            # ws moved to dependencies; nothing new is downloaded
pnpm build:shared
# terminal 1 (API)
pnpm --filter @pitikaconsole/server dev
# terminal 2 (web) – restart vite; --force once because vite.config.ts changed
cd apps/web && pnpm exec vite --port 5174 --force
```

From your PC: `ssh -L 5174:localhost:5174 admin@192.168.1.129` (or the VM's current IP),
then open exactly `http://localhost:5174`. No new environment variables are needed.

A test web UI on pitika-host: `docker run -d --name pitika-nginx -p 8081:80 nginx`. In
PitikaConsole add (or edit) a device, add a **Web** connection: Scheme `http`, Port `8081`, Host empty
(or `127.0.0.1` — the server makes the request itself and is not in a container in dev, so
loopback works), or simply paste `http://127.0.0.1:8081/` into **Or paste a full URL**. Try a
**Start page** such as `/index.html` and check **Home** returns there. Click the device,
choose **Web**: the nginx welcome page opens in a sub-tab. Then try a router/NAS UI on the LAN
(tick **Ignore certificate errors** for self-signed HTTPS), log in, click around, use
Back/Forward/Reload and the address bar, and open two devices side by side.

Remove the test container afterwards: `docker rm -f pitika-nginx`.
