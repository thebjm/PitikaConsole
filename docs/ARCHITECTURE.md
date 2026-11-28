# PitikaConsole architecture

Status: Phase 0 (scaffold). This document is the design the later phases build on. Sections
marked with a phase number describe work that has not been built yet.

## 1. Goals and constraints

- One browser tab. Devices are listed in a sidebar; SSH, RDP, VNC, Telnet, web UIs and service
  panels open as dockview sub-tabs inside that tab. No pop-ups, no extra browser tabs.
- Self-hosted and local-first. No cloud services. All traffic to managed devices originates from
  the PitikaConsole server, never from the browser.
- Web app (installable PWA) first. Native apps (Tauri v2, Capacitor fallback for Android) come
  later as thin clients of the same server, only when the owner asks (Phase 7).
- Secure by default: loopback bind, HTTPS via Caddy, login + MFA before LAN exposure, encrypted
  vault, raw credentials never reach the browser.

## 2. System diagram

```
┌──────────── Browser: ONE tab (or PWA / future native shell) ───────────────┐
│ Sidebar: device tree / search / tags                                       │
│ Sub-tabs (dockview): [SSH] [RDP] [VNC] [Telnet] [Web UI] [Services]        │
│ Renderers: xterm.js | guacamole-common-js | proxied <iframe> | React panels│
└───────────────┬────────────────────────────────────────────────────────────┘
                │ HTTPS + WSS: REST /api/v1/*, WebSocket /api/v1/ws and tunnels
┌───────────────▼────────────────────────────────────────────────────────────┐
│ Caddy (tls internal, only published port, 127.0.0.1 by default)            │
│   │  docker network "edge"                                                 │
│   ▼                                                                        │
│ PitikaConsole server (Node 22 + Fastify 5, TypeScript)                     │
│   auth + RBAC + MFA      inventory (SQLite/Drizzle, Postgres optional)     │
│   vault (libsodium)      session manager (tokens, lifecycle, audit)        │
│   guac tunnel ──────────► guacd (docker network "backend", never published)│
│   ssh / sftp (ssh2)      service controller (systemd / PowerShell / Docker)│
│   web reverse proxy      discovery scanner, audit log                      │
└───────────────┬────────────────────────────────────────────────────────────┘
                ▼ LAN / VPN: servers, PCs, NAS, routers, IoT
```

## 3. Components

| Component          | Location                          | Phase | Responsibility                                                                                                                                          |
| ------------------ | --------------------------------- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Web app            | `apps/web`                        | 0     | React 19 + Vite SPA, Tailwind 4, Zustand (UI state), TanStack Query (server state), dockview tabs, PWA manifest                                         |
| Platform layer     | `apps/web/src/platform`           | 0     | The only place that touches browser-specific APIs (server URL, storage, display mode). Native wrappers replace this module.                             |
| Shared package     | `packages/shared`                 | 0     | zod schemas, TypeScript types, route constants and the typed API client used by the web app and (later) native shells                                   |
| API server         | `apps/server`                     | 0     | Fastify 5: config validation, helmet/CSP, redacting logger, `/api/v1/health`, `/api/v1/ws` control channel, serves the built web app                    |
| Auth               | `apps/server/src/auth`            | 1     | Local users, Argon2id hashes, TOTP MFA, HTTP-only session cookies, CSRF tokens, login rate limiting, roles admin/operator/viewer                        |
| Inventory          | `apps/server/src/inventory`       | 1     | Devices, groups, tags, connections; SQLite via Drizzle with migrations; Postgres via config                                                             |
| Vault              | `apps/server/src/vault`           | 1     | Master password → Argon2id → key-encryption key; XChaCha20-Poly1305 for every secret; locked at start, idle auto-lock                                   |
| Session manager    | `apps/server/src/session`         | 2     | Issues short-lived single-use tunnel tokens, tracks open sessions, enforces RBAC per action, writes audit entries                                       |
| SSH / SFTP         | `apps/server/src/ssh`             | 2     | `ssh2` client, key/password auth, ProxyJump, SFTP over the same connection, WebSocket bridge to xterm.js                                                |
| Guacamole tunnel   | `apps/server/src/guac`            | 3     | Speaks the Guacamole protocol to guacd (no Guacamole Java web app); builds connection parameters server-side only                                       |
| Web reverse proxy  | `apps/server/src/proxy`           | 4     | `/proxy/<connectionId>/…` for saved URLs only; strips frame-blocking headers, rewrites redirects, cookies and paths; per-device self-signed cert opt-in |
| Service controller | `apps/server/src/services`        | 5     | systemd and journalctl over SSH, Windows services over PowerShell-over-SSH (WinRM helper if needed), Docker Engine API over SSH tunnel or TCP+TLS       |
| Discovery          | `apps/server/src/discovery`       | 6     | ICMP/TCP sweep, mDNS, optional nmap integration                                                                                                         |
| Audit              | `apps/server/src/audit`           | 1–5   | Append-only log of logins, session opens/closes and every service action                                                                                |
| guacd              | `guacamole/guacd:1.6.0` container | 0/3   | RDP, VNC, Telnet engine and optional session recording                                                                                                  |
| Caddy              | `caddy:2.11.9-alpine` container   | 0     | TLS termination with its internal CA, HSTS, compression, reverse proxy to the server                                                                    |

Directories for phases after 0 are created when their phase starts, so the tree never contains
empty or stub modules.

## 4. Request and tunnel flows

### 4.1 REST (all phases)

1. Browser → Caddy (HTTPS) → server `/api/v1/...`.
2. From Phase 1: session cookie (HTTP-only, `Secure`, `SameSite=Strict`) identifies the user; a
   CSRF token header is required on every state-changing request.
3. Route handler validates input with a zod schema from `packages/shared`, checks the role,
   performs the action, writes an audit entry where relevant, and returns a schema-valid body.
4. Errors always use `{ "error": { "code": string, "message": string } }`.

### 4.2 Control channel (Phase 0)

`GET /api/v1/ws` upgrades to a WebSocket that carries small JSON messages (max 4 KiB):
`hello` on connect, `ping` → `pong`, `error` for invalid input. The handshake is refused with
403 unless `Origin` matches the request host or `PITIKA_ALLOWED_ORIGINS`. The web app keeps
this socket open with ping every 15 s and exponential back-off reconnects (1 s → 30 s); the
status bar shows its state and latency. Phase 1 adds session authentication to it and uses it
for server-pushed events (device status, session state, vault lock).

### 4.3 Session tunnels (Phases 2–3)

1. The user opens a connection; the browser calls `POST /api/v1/sessions` with the
   `connectionId` only.
2. The server checks the role, unlocks the credential from the vault in memory, and returns a
   random single-use token (TTL ≈ 30 s) bound to user, connection and session id. No credential
   ever leaves the server.
3. The browser opens `wss://…/api/v1/tunnels/{ssh|guac}?token=…`. The server consumes the token
   (second use fails), then:
   - SSH: bridges the WebSocket to an `ssh2` shell channel (xterm.js on the browser side),
     with resize and SFTP sub-requests on a sibling channel.
   - RDP/VNC/Telnet: opens a TCP connection to guacd on the backend network, sends the
     server-built `select`/`connect` handshake, then relays Guacamole instructions to
     `guacamole-common-js`.
4. Session close or idle timeout tears down both ends and writes an audit entry. Tokens are
   stripped from request logs.

### 4.4 Web tabs (Phase 4)

`/proxy/<connectionId>/<path>` is served only for URLs saved on a `web` connection. The proxy
fetches from the device, removes `X-Frame-Options` and `frame-ancestors`, rewrites `Location`,
`Set-Cookie` (path-scoped to the connection, so cookies are isolated per connection) and
absolute links, and honours the per-device `ignore_cert` option. Arbitrary targets are
rejected, so the proxy is never an open proxy or SSRF vector.

## 5. Data model

Types are logical; the Drizzle schema maps them to SQLite (`TEXT` for UUID/ISO timestamps/JSON,
`INTEGER` for booleans and ports) and to native Postgres types. IDs are UUID v7 strings.

### User (Phase 1)

| Field         | Type                                   | Notes                                                    |
| ------------- | -------------------------------------- | -------------------------------------------------------- |
| id            | uuid, PK                               |                                                          |
| username      | text, unique, 3–64 chars               | case-insensitive unique index                            |
| password_hash | text                                   | Argon2id encoded string                                  |
| role          | enum `admin` \| `operator` \| `viewer` |                                                          |
| totp_secret   | blob, nullable                         | encrypted with the vault key; null until MFA is enrolled |
| created_at    | timestamp (ISO 8601 UTC)               |                                                          |

### Group (Phase 1)

| Field     | Type                       | Notes                       |
| --------- | -------------------------- | --------------------------- |
| id        | uuid, PK                   |                             |
| name      | text                       | unique within parent        |
| parent_id | uuid, FK → Group, nullable | null = top level; no cycles |

### Device (Phase 1)

| Field      | Type                                                                           | Notes                                                 |
| ---------- | ------------------------------------------------------------------------------ | ----------------------------------------------------- |
| id         | uuid, PK                                                                       |                                                       |
| name       | text, 1–128 chars                                                              |                                                       |
| host       | text                                                                           | hostname, IPv4 or IPv6                                |
| tags       | text[]                                                                         | SQLite: JSON array; Postgres: `text[]` with GIN index |
| group_id   | uuid, FK → Group, nullable                                                     |                                                       |
| os_type    | enum `linux` \| `windows` \| `macos` \| `bsd` \| `network` \| `iot` \| `other` |                                                       |
| notes      | text, nullable                                                                 |                                                       |
| favorite   | boolean, default false                                                         | UI favourites                                         |
| created_at | timestamp                                                                      |                                                       |

### Connection (Phase 1, used from Phase 2)

| Field         | Type                                                                     | Notes                                                                                                                     |
| ------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| id            | uuid, PK                                                                 |                                                                                                                           |
| device_id     | uuid, FK → Device, cascade delete                                        |                                                                                                                           |
| protocol      | enum `ssh` \| `rdp` \| `vnc` \| `telnet` \| `web` \| `winrm` \| `docker` | shared `ProtocolSchema`                                                                                                   |
| port          | integer 1–65535                                                          | protocol default if omitted                                                                                               |
| credential_id | uuid, FK → Credential, nullable                                          |                                                                                                                           |
| options_json  | json                                                                     | validated per protocol: resolution, color depth, drive redirection, clipboard, jump_host, url, ignore_cert, NLA/TLS, etc. |

### Credential (Phase 1, encrypted)

| Field           | Type                                | Notes                                 |
| --------------- | ----------------------------------- | ------------------------------------- |
| id              | uuid, PK                            |                                       |
| label           | text                                | shown in UI                           |
| username        | text, nullable                      | not secret                            |
| secret_type     | enum `password` \| `key` \| `token` |                                       |
| secret_blob     | blob                                | nonce ‖ XChaCha20-Poly1305 ciphertext |
| passphrase_blob | blob, nullable                      | for encrypted private keys            |

The API never returns `secret_blob` or `passphrase_blob`, in any form.

### AuditLog (Phase 1)

| Field     | Type                                    | Notes                                           |
| --------- | --------------------------------------- | ----------------------------------------------- |
| id        | uuid, PK                                |                                                 |
| ts        | timestamp                               | indexed                                         |
| user_id   | uuid, FK → User, nullable               | null for failed logins with unknown user        |
| device_id | uuid, FK → Device, nullable             |                                                 |
| protocol  | text, nullable                          |                                                 |
| action    | text                                    | e.g. `login`, `session.open`, `service.restart` |
| result    | enum `success` \| `failure` \| `denied` |                                                 |
| client_ip | text                                    | from Caddy's `X-Forwarded-For` when trusted     |

Append-only: no update or delete routes.

## 6. API outline (`/api/v1`)

All bodies are JSON validated by zod schemas in `packages/shared`. "Role" is the minimum role.

| Method & path                                                                                                                                     | Role                                 | Phase | Purpose                                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ | ----- | ---------------------------------------------------------- |
| `GET /health`                                                                                                                                     | none                                 | **0** | Liveness: status, version, API version, uptime, time       |
| `WS /ws`                                                                                                                                          | none → session (P1)                  | **0** | Control channel: hello, ping/pong; later server events     |
| `GET /setup/status`                                                                                                                               | none                                 | 1     | Whether first-run setup (admin + master password) is done  |
| `POST /setup`                                                                                                                                     | none                                 | 1     | First run only: create admin, set vault master password    |
| `POST /auth/login`                                                                                                                                | none                                 | 1     | Username + password; returns MFA challenge if enrolled     |
| `POST /auth/mfa`                                                                                                                                  | none                                 | 1     | TOTP code completes login                                  |
| `POST /auth/logout`                                                                                                                               | viewer                               | 1     |                                                            |
| `GET /auth/me`                                                                                                                                    | viewer                               | 1     | Current user and role, CSRF token                          |
| `POST /auth/mfa/enroll`, `POST /auth/mfa/verify`                                                                                                  | viewer                               | 1     | TOTP enrolment                                             |
| `GET/POST /users`, `PATCH/DELETE /users/:id`                                                                                                      | admin                                | 1     | User management                                            |
| `GET /vault/status`, `POST /vault/unlock`, `POST /vault/lock`                                                                                     | admin (unlock/lock), viewer (status) | 1     | Vault state                                                |
| `GET/POST /groups`, `PATCH/DELETE /groups/:id`                                                                                                    | viewer / operator                    | 1     | Group tree                                                 |
| `GET /devices?query=&tag=&group=`, `POST /devices`                                                                                                | viewer / operator                    | 1     | List/search, create                                        |
| `GET/PATCH/DELETE /devices/:id`                                                                                                                   | viewer / operator                    | 1     |                                                            |
| `GET /devices/status`                                                                                                                             | viewer                               | 1     | Online/offline per device (also pushed over `/ws`)         |
| `GET/POST /devices/:id/connections`, `PATCH/DELETE /connections/:id`                                                                              | viewer / operator                    | 1     | Connections                                                |
| `GET/POST /credentials`, `PATCH/DELETE /credentials/:id`                                                                                          | operator                             | 1     | Metadata only; secrets write-only                          |
| `POST /sessions`                                                                                                                                  | operator                             | 2     | Open a session; returns single-use tunnel token            |
| `GET /sessions`, `DELETE /sessions/:id`                                                                                                           | operator                             | 2     | List / terminate active sessions                           |
| `WS /tunnels/ssh?token=`                                                                                                                          | token                                | 2     | Terminal stream                                            |
| `GET /sftp/:sessionId/list?path=`, `GET /sftp/:sessionId/download`, `POST /sftp/:sessionId/upload`, `POST /sftp/:sessionId/{mkdir,rename,delete}` | operator                             | 2     | SFTP browser                                               |
| `GET/POST /snippets`, `PATCH/DELETE /snippets/:id`                                                                                                | operator                             | 2     | Saved SSH snippets                                         |
| `WS /tunnels/guac?token=`                                                                                                                         | token                                | 3     | Guacamole protocol stream (RDP, VNC, Telnet)               |
| `POST /sessions/:id/files`                                                                                                                        | operator                             | 3     | RDP drive-redirection upload                               |
| `ANY /proxy/:connectionId/*` (outside `/api/v1`)                                                                                                  | operator                             | 4     | Reverse proxy for saved web URLs                           |
| `GET /devices/:id/services`                                                                                                                       | viewer                               | 5     | systemd / Windows services / Docker containers with status |
| `POST /devices/:id/services/:name/{start,stop,restart}`                                                                                           | operator                             | 5     | Requires confirmation flag; audited                        |
| `WS /tunnels/logs?token=`                                                                                                                         | token                                | 5     | `journalctl -f` / container logs stream                    |
| `GET /audit?from=&to=&user=&device=`                                                                                                              | admin                                | 5     | Audit log viewer                                           |
| `POST /discovery/scans`, `GET /discovery/scans/:id`                                                                                               | operator                             | 6     | Sweep / mDNS / nmap                                        |
| `POST /import/{mremoteng,putty,guacamole}`, `GET /export`                                                                                         | admin                                | 6     | Importers and JSON export                                  |
| `GET /recordings`, `GET /recordings/:id`                                                                                                          | admin                                | 6     | guacd session recordings playback                          |

## 7. Security model

See [SECURITY.md](SECURITY.md) for the rules and their status. In short:

- **Network exposure:** server binds `127.0.0.1` unless `PITIKA_ALLOW_NON_LOOPBACK=true`; in
  Compose only Caddy publishes a port, on `127.0.0.1` by default; guacd has no published port.
- **Transport:** HTTPS via Caddy's internal CA; HSTS in production.
- **Browser hardening:** strict CSP (`default-src 'self'`, no inline script/style,
  `frame-ancestors 'none'`), helmet headers, WebSocket Origin checks.
- **Identity (Phase 1):** Argon2id passwords, TOTP MFA, secure HTTP-only cookies, CSRF tokens,
  rate-limited login, RBAC on every route.
- **Secrets (Phase 1):** vault key derived with Argon2id from the master password, held only in
  memory, never logged, never sent to the browser; idle auto-lock.
- **Tunnels (Phase 2+):** authenticated, short-lived, single-use tokens; protocol parameters
  built server-side.
- **Supply chain:** exact dependency versions, lockfile, `pnpm audit` and Trivy in CI, GitHub
  Actions pinned by commit SHA, pnpm's minimum-release-age and build-script allow-list.

## 8. Platform and native-wrapper strategy

- Every feature goes through `/api/v1` (REST + WebSocket); there is no server-rendered UI.
- The web app reads its server base URL from the platform layer (`VITE_PITIKA_SERVER_URL` at
  build time or `<meta name="pitika-server-url">` at run time; empty = same origin), so a native
  shell can point at any PitikaConsole server.
- Browser-only APIs are isolated in `apps/web/src/platform/`; components do not call
  `localStorage`, `matchMedia` or `window.location` directly.
- Layout is responsive and touch-friendly (collapsible sidebar on phones).
- guacd, SSH and the proxy stay on the server; native apps are clients only. Plan in
  [NATIVE_APPS.md](NATIVE_APPS.md) (not started).

## 9. Repository layout

```
apps/web            React SPA (PWA)
apps/server         Fastify API + tunnels (+ Dockerfile)
packages/shared     shared types, zod schemas, API client
deploy/             docker-compose.yml (server + guacd + caddy), Caddyfile
tests/              repository-level tests (deployment invariants; integration and e2e later)
docs/               this file, SECURITY.md, PROTOCOLS.md, NATIVE_APPS.md, PHASE_0.md
.github/workflows/  CI
```
