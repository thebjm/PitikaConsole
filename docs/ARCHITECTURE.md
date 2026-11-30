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
- Secure by default: loopback bind, built-in HTTPS, login + MFA before LAN exposure, encrypted
  vault, raw credentials never reach the browser.

## 2. System diagram

```
┌──────────── Browser: ONE tab (or PWA / future native shell) ───────────────┐
│ Sidebar: device tree / search / tags                                       │
│ Sub-tabs (dockview): [SSH] [RDP] [VNC] [Telnet] [Web UI] [Services]        │
│ Renderers: xterm.js | the browser remote client | proxied <iframe> | React panels│
└───────────────┬────────────────────────────────────────────────────────────┘
                │ HTTPS + WSS: REST /api/v1/*, WebSocket /api/v1/ws and tunnels
┌───────────────▼────────────────────────────────────────────────────────────┐
│ One container (image `pitikaconsole`, tini + supervisor), port 8443 only   │
│ PitikaConsole server (Node 22 + Fastify 5, TypeScript, built-in HTTPS)     │
│   auth + RBAC + MFA      inventory (SQLite/Drizzle, Postgres optional)     │
│   vault (libsodium)      session manager (tokens, lifecycle, audit)        │
│   remote tunnel ──────────► remote engine (127.0.0.1:4822, never published)│
│   AD/LDAP login (ldapts)  TLS manager (self-signed / uploaded, hot reload) │
│   ssh / sftp (ssh2)      service controller (systemd / PowerShell / Docker)│
│   web reverse proxy      discovery scanner, audit log                      │
└───────────────┬────────────────────────────────────────────────────────────┘
                ▼ LAN / VPN: servers, PCs, NAS, routers, IoT
```

## 3. Components

| Component             | Location                          | Phase | Responsibility                                                                                                                                                                                                                                |
| --------------------- | --------------------------------- | ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Web app               | `apps/web`                        | 0     | React 19 + Vite SPA, Tailwind 4, Zustand (UI state), TanStack Query (server state), dockview tabs, PWA manifest                                                                                                                               |
| Platform layer        | `apps/web/src/platform`           | 0     | The only place that touches browser-specific APIs (server URL, storage, display mode). Native wrappers replace this module.                                                                                                                   |
| Shared package        | `packages/shared`                 | 0     | zod schemas, TypeScript types, route constants and the typed API client used by the web app and (later) native shells                                                                                                                         |
| API server            | `apps/server`                     | 0     | Fastify 5: config validation, helmet/CSP, redacting logger, `/api/v1/health`, `/api/v1/ws` control channel, serves the built web app                                                                                                          |
| Auth                  | `apps/server/src/auth`            | 1     | Local users, Argon2id hashes, TOTP MFA, HTTP-only session cookies, CSRF tokens, login rate limiting, roles admin/operator/viewer                                                                                                              |
| Inventory             | `apps/server/src/inventory`       | 1     | Devices, groups, tags, connections; SQLite via Drizzle with migrations (Postgres planned)                                                                                                                                                     |
| Status monitor        | `apps/server/src/status`          | 1     | TCP reachability probe of each device on an interval; pushes `device.status` over `/ws`                                                                                                                                                       |
| Vault                 | `apps/server/src/vault`           | 1     | Master password → Argon2id → key-encryption key; XChaCha20-Poly1305 for every secret; locked at start, idle auto-lock                                                                                                                         |
| Session manager       | `apps/server/src/session`         | 2     | Issues short-lived single-use tunnel tokens, tracks open sessions, enforces RBAC per action, writes audit entries                                                                                                                             |
| SSH / SFTP            | `apps/server/src/ssh`             | 2     | `ssh2` client, key/password auth, ProxyJump, SFTP over the same connection, WebSocket bridge to xterm.js                                                                                                                                      |
| Remote engine tunnel  | `apps/server/src/remote`          | 3     | Speaks the remote display protocol to the remote engine (no Java web app); builds connection parameters server-side only                                                                                                                      |
| Web reverse proxy     | `apps/server/src/proxy`           | 4     | `/proxy/<connectionId>/…` for saved URLs only; strips frame-blocking headers, rewrites redirects, cookies and paths; per-device self-signed cert opt-in                                                                                       |
| Service controller    | `apps/server/src/services`        | 5     | systemd and journalctl over SSH, Windows services over PowerShell-over-SSH or WinRM (in-house WS-Management/NTLMv2 client in `apps/server/src/winrm`, see WINRM.md), Docker Engine API over SSH socket forwarding or TCP+TLS (see PHASE_5.md) |
| Discovery             | `apps/server/src/discovery`       | 6     | TCP connect sweep of private ranges, reverse DNS, service hints; vulnerability checks run separately with Nuclei (VULN_SCAN.md)                                                                                                               |
| Audit                 | `apps/server/src/audit`           | 1–5   | Append-only log of logins, session opens/closes and every service action                                                                                                                                                                      |
| Remote engine         | `/opt/guacamole` in the image     | 0/3   | Unmodified upstream guacd 1.6.0 (Apache-2.0) for RDP, VNC, Telnet and session recording; started by the supervisor on 127.0.0.1 (THIRD_PARTY_NOTICES.md)                                                                                      |
| Browser remote client | `packages/remote-client`          | 3     | Vendored guacamole-common-js 1.6.0 (Apache-2.0, LICENSE/NOTICE kept), typed as `RemoteClient`                                                                                                                                                 |
| Directory login       | `apps/server/src/auth/ldap.ts`    | +     | AD / LDAP / LDAPS / StartTLS sign-in, group → role mapping, auto-provisioning (docs/SETTINGS.md)                                                                                                                                              |
| TLS manager           | `apps/server/src/tls`             | +     | Built-in HTTPS: self-signed EC P-256 certificate (hand-written X.509, Node crypto only) or uploaded PEM/PFX, sealed with auth.key, hot reload via `setSecureContext`                                                                          |
| Audit export          | `apps/server/src/audit/export.ts` | +     | Streams all matching rows as CSV, JSON, NDJSON, XLSX (own minimal zip writer), syslog RFC 5424 or CEF                                                                                                                                         |
| Image supervisor      | `deploy/image/supervisor.mjs`     | +     | Starts and restarts the engine and the server, forwards signals; `healthcheck.mjs` checks both                                                                                                                                                |
| Vulnerability scan    | `apps/server/src/vulnscan`        | +     | Runs the bundled Nuclei engine (MIT) as a child process (argument array, no shell), parses JSONL findings, checks targets, manages the check set (docs/VULN_SCAN.md)                                                                          |

Directories for phases after 0 are created when their phase starts, so the tree never contains
empty or stub modules.

## 4. Request and tunnel flows

### 4.1 REST (all phases)

1. Browser → server (built-in HTTPS) `/api/v1/...`.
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
status bar shows its state and latency.

**Phase 1:** the socket requires a signed-in session. Before every (re)connect the browser calls
`POST /api/v1/ws/ticket` (needs a session cookie + CSRF header) and gets a random ticket that
is valid for 30 s and works once; it connects to `/api/v1/ws?ticket=…`. The server stores only
the ticket's SHA-256, consumes it during the upgrade, re-checks that the session is still
active, and closes the socket with code `4401` when the user logs out, is disabled, or has
their role changed. Server-pushed events: `vault.state` (`{locked}`), `device.status`
(`{deviceId, status: online|offline|unknown, checkedAt, latencyMs}`) and `inventory.changed`
(`{entity, id}`); the web app folds them into its TanStack Query cache.

### 4.3 Session tunnels (Phases 2–3)

1. The user opens a connection; the browser calls `POST /api/v1/sessions` with the
   `connectionId` only.
2. The server checks the role, the connection and that the vault is unlocked, and returns a
   random single-use token (TTL 30 s, only its hash is stored) bound to user, connection and
   session id. No credential ever leaves the server.
3. The browser opens `wss://…/api/v1/tunnels/{ssh|remote}?token=…`. The server consumes the token
   (second use fails), then:
   - SSH (**built in Phase 2**): decrypts the credential from the vault in memory, verifies the
     host key (trust on first use, prompt in the browser), optionally connects through one
     jump host (`forwardOut`), and bridges the WebSocket to an `ssh2` PTY shell (binary frames =
     terminal bytes, JSON text frames = resize/host-key/status). SFTP REST calls reuse the
     same SSH connection. See [PHASE_2.md](PHASE_2.md) and [PROTOCOLS.md](PROTOCOLS.md).
   - RDP/VNC/Telnet: opens a TCP connection to remote engine on the backend network, sends the
     server-built `select`/`connect` handshake, then relays remote engine instructions to
     the browser remote client (`packages/remote-client`).
4. Session close, shell exit or sign-out tears down both ends and writes an audit entry.
   Tokens are stripped from request logs.

### 4.4 Web tabs (Phase 4)

`/proxy/<connectionId>/<tab token>/<path>` is served only for the origin saved on a `web`
connection; the path is appended to that origin and re-checked, so the proxy is never an open
proxy or SSRF vector. `POST /api/v1/sessions` for a web connection returns the tab's
`proxyBase` (token: 32 random bytes, SHA-256 stored, bound to the signed-in session and the
connection; the session cookie is still required). The proxy removes `X-Frame-Options` and the
device CSP, rewrites `Location`/`Refresh`/`Link`, HTML attributes and CSS URLs (after gzip/br
decompression), injects a small shim that patches fetch/XHR/WebSocket/history/storage, keeps
device cookies in a server-side jar per (session, connection) so they never reach the browser,
relays WebSockets, injects optional basic auth from the vault and a Host header, and honours
the per-connection `ignoreCert` option. Responses carry `CSP: sandbox …` without
`allow-same-origin`, so device pages run in an opaque origin even though they share the app's
origin. Details: docs/PHASE_4.md.

## 5. Data model

Types are logical; the Drizzle schema maps them to SQLite (`TEXT` for UUID/ISO timestamps/JSON,
`INTEGER` for booleans and ports) and to native Postgres types. IDs are UUID v7 strings.

**As built in Phase 1** (schema: `apps/server/src/db/schema.ts`, migrations:
`apps/server/drizzle/`, driver: `better-sqlite3`, WAL mode, foreign keys on). The database is
`<PITIKA_DATA_DIR>/pitikaconsole.db`. Deviations from the tables below, and why:

- **TOTP secrets use a separate key, not the vault key.** `users.totp_secret` is sealed with
  XChaCha20-Poly1305 under a random 32-byte `auth.key` file (`<PITIKA_DATA_DIR>/auth.key`,
  mode 0600) created on first start. Reason: the vault is locked after every restart, and only
  an admin who has already signed in (with MFA) can unlock it — so the login MFA check cannot
  depend on the vault key. Secrets are still never stored in plaintext, and a stolen database
  without `auth.key` does not reveal them.
- **Extra user columns:** `totp_pending` (sealed secret during enrolment), `totp_last_step`
  (replay protection), `disabled`, `failed_logins`, `locked_until`, `last_login_at`,
  `updated_at`. Users are disabled, never deleted, so audit history stays meaningful.
- **New `sessions` table:** `id` = SHA-256 of the cookie token (the token itself is never
  stored), `user_id`, `state` (`mfa_pending` | `mfa_enrollment_required` | `authenticated`),
  `csrf_token`, `mfa_failures`, `created_at`, `last_seen_at`, `expires_at`, `client_ip`,
  `user_agent`.
- **New `vault_meta` table (one row):** Argon2id salt, memory/iterations/parallelism and a
  verification blob (a known value sealed with the derived key). The key itself is never stored.
- **Extra columns:** `updated_at` on devices/credentials; `created_at` on groups/connections;
  audit has `username` (copied, so it survives renames), `target` and `detail` (JSON, never
  secrets), and **no foreign keys** — rows survive deletions; SQL triggers reject `UPDATE` and
  `DELETE` on `audit_log`.
- **Delete behaviour:** deleting a device cascades to its connections; deleting a credential
  sets `connections.credential_id` to null; a group with sub-groups cannot be deleted (409),
  its devices move to "no group".

### User (Phase 1)

| Field         | Type                                   | Notes                                                 |
| ------------- | -------------------------------------- | ----------------------------------------------------- |
| id            | uuid, PK                               |                                                       |
| username      | text, unique, 3–64 chars               | case-insensitive unique index                         |
| password_hash | text                                   | Argon2id encoded string                               |
| role          | enum `admin` \| `operator` \| `viewer` |                                                       |
| totp_secret   | blob, nullable                         | encrypted (see deviations above); null until enrolled |
| source        | `local` \| `ldap` (migration 0006)     | `ldap` users have no local password (`!directory`)    |
| external_dn   | text, nullable                         | directory DN seen at the last sign-in                 |
| created_at    | timestamp (ISO 8601 UTC)               |                                                       |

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

### SshHostKey (Phase 2)

| Field        | Type                        | Notes                                        |
| ------------ | --------------------------- | -------------------------------------------- |
| id           | uuid, PK                    |                                              |
| host, port   | text, int                   | unique together (one key per `host:port`)    |
| device_id    | uuid, FK → Device, nullable | informational; set null when the device goes |
| algorithm    | text                        | e.g. `ssh-ed25519`                           |
| key_base64   | text                        | the public host key blob                     |
| fingerprint  | text                        | OpenSSH `SHA256:…`                           |
| created_at   | timestamp                   |                                              |
| last_seen_at | timestamp                   | updated on every successful verification     |

Live SSH sessions are kept in memory only (they cannot outlive the process).

### AuditLog (Phase 1)

| Field     | Type                                    | Notes                                                     |
| --------- | --------------------------------------- | --------------------------------------------------------- |
| id        | uuid, PK                                |                                                           |
| ts        | timestamp                               | indexed                                                   |
| user_id   | uuid, FK → User, nullable               | null for failed logins with unknown user                  |
| device_id | uuid, FK → Device, nullable             |                                                           |
| protocol  | text, nullable                          |                                                           |
| action    | text                                    | e.g. `login`, `session.open`, `service.restart`           |
| result    | enum `success` \| `failure` \| `denied` |                                                           |
| client_ip | text                                    | socket address, or `X-Forwarded-For` from a trusted proxy |

Append-only: no update or delete routes.

### UserPreferences (Phase 6)

| Field      | Type                   | Notes                                                      |
| ---------- | ---------------------- | ---------------------------------------------------------- |
| user_id    | uuid, PK, FK → User    | cascade delete                                             |
| data       | JSON text (max 64 KiB) | theme, accent, terminal, restoreTabs, recent, saved layout |
| updated_at | timestamp              |                                                            |

UI state only: no secrets, tokens or session ids (the saved layout keeps tab ids, titles and a
whitelist of params). Not audited. Migration `0003_user_preferences.sql`.

### AppSettings (Phase 6B)

| Field      | Type      | Notes                                                                                                                                       |
| ---------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| key        | text, PK  | `app`, `ldap`, `tls`                                                                                                                        |
| value      | JSON text | `app`: recordings, discovery, `security.vaultIdleMinutes`; `ldap`: directory config (bind password sealed); `tls`: certificate + sealed key |
| updated_at | timestamp |                                                                                                                                             |
| updated_by | uuid      | admin who changed it                                                                                                                        |

### SessionRecording (Phase 6B)

| Field                                       | Type       | Notes                                               |
| ------------------------------------------- | ---------- | --------------------------------------------------- |
| id                                          | uuid, PK   | also the file name (`<id>.cast` / `<id>.remote`)    |
| session_id                                  | uuid       | the session that was recorded                       |
| protocol / format                           | enum       | ssh·rdp·vnc·telnet / asciicast·remote               |
| user_id, username                           | uuid, text | no FK (kept like the audit log)                     |
| device_id, device_name, connection_id, host | uuid/text  | no FK; names copied at recording time               |
| started_at / ended_at                       | timestamp  |                                                     |
| size_bytes                                  | integer    |                                                     |
| status                                      | enum       | recording · complete · truncated · missing · failed |

Migration `0004_phase6b_settings_recordings.sql`. Files live in `PITIKA_RECORDING_DIR` (SSH) or
the remote engine shared folder (`PITIKA_RECORDING_LOCAL_DIR`).

### Users, vault access and allocation (users-vault-access)

- `users`: + `email`, `is_superuser` (at most one), `password_change_required`.
- `vault_meta`: + `version`, `legacy_open` (old shared password still accepted for admins).
- `vault_user_keys`: user id → salt, KDF params, wrapped data key, `must_change`.
- `mfa_recovery_codes`: user id, HMAC of code, used at.
- `email_tokens`: SHA-256 of token, user id, purpose, expires/used at.
- `user_groups` (+ built-in Everyone), `user_group_members`.
- `access_grants`: principal (user | group) → target (device | device_group | all).

Migration `0007_users_vault_access` adds these and the Everyone → All devices grant.

### Branding (org-branding-copyright)

- `branding`: one row (`id = "org"`): organisation name, logo bytes, type, SHA-256, pixel size,
  updated at/by. Migration `0008_org_branding`. The copyright notice is not stored: it is a
  constant in `packages/shared/src/branding.ts`. See [BRANDING.md](BRANDING.md).

### Two-factor policy (mfa-policy)

- `mfa_policy`: one row (`id = 1`): mode (required | optional | custom), default requirement, role
  rules (JSON), updated at/by. `mfa_user_rules` (user → required | optional) and `mfa_group_rules`
  (user group → required | optional), both deleted with their user / group. Migration
  `0010_mfa_policy`. No row = the starting default from `PITIKA_REQUIRE_MFA_FOR_ALL` / LAN mode.
  The resolver is `resolveMfaRequirement` in `packages/shared/src/mfa-policy.ts`.

### Vulnerability scans (vuln-scan-nuclei)

- `vuln_scans`: id, user, profile, severities/tags/exclude tags (JSON), intrusive flag, rate and
  concurrency, resolved targets (JSON), state (running | done | cancelled | failed |
  interrupted), progress, per-severity counts, engine and templates versions, start/finish, error.
- `vuln_findings`: scan (cascade delete), severity, template id/name/type, host, port, matched at,
  CVE/CWE ids, CVSS, description, remediation, references, tags, extracted values, found at.
- Settings live in `app_settings` under key `vulnscan`. Migration `0009_vuln_scans`. See
  [VULN_SCAN.md](VULN_SCAN.md).

## 6. API outline (`/api/v1`)

All bodies are JSON validated by zod schemas in `packages/shared`. "Role" is the minimum role.

| Method & path                                                                                                                                     | Role                                 | Phase       | Purpose                                                                                                         |
| ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ | ----------- | --------------------------------------------------------------------------------------------------------------- |
| `GET /health`                                                                                                                                     | none                                 | **0**       | Liveness: status, version, API version, uptime, time                                                            |
| `WS /ws?ticket=`                                                                                                                                  | ticket (P1)                          | **0**/**1** | Control channel: hello, ping/pong, server events (see 4.2)                                                      |
| `POST /ws/ticket`                                                                                                                                 | viewer                               | **1**       | Single-use, 30 s WebSocket ticket                                                                               |
| `GET /setup/status`                                                                                                                               | none                                 | **1**       | Whether first-run setup (admin + master password) is done                                                       |
| `POST /setup`                                                                                                                                     | none (first run only)                | **1**       | Create admin, set vault master password; 409 afterwards                                                         |
| `POST /auth/login`                                                                                                                                | none, rate-limited                   | **1**       | Username + password; returns the next session state                                                             |
| `POST /auth/mfa`                                                                                                                                  | MFA-pending session                  | **1**       | TOTP code completes login                                                                                       |
| `POST /auth/logout`                                                                                                                               | any session                          | **1**       | Revokes the session, closes its sockets                                                                         |
| `GET /auth/me`                                                                                                                                    | any session                          | **1**       | Current user, role, session state, CSRF token                                                                   |
| `POST /auth/mfa/enroll`, `POST /auth/mfa/verify`                                                                                                  | any session                          | **1**       | TOTP enrolment (otpauth URI + QR SVG)                                                                           |
| `GET/POST /users`, `PATCH /users/:id`, `DELETE /users/:id`                                                                                        | admin                                | **1**       | Create, change role, disable, reset password/MFA; delete for good (see USERS_AND_ACCESS.md)                     |
| `GET /vault/status`, `POST /vault/unlock`, `POST /vault/lock`                                                                                     | viewer (status), admin (unlock/lock) | **1**       | Vault state                                                                                                     |
| `GET/POST /groups`, `PATCH/DELETE /groups/:id`                                                                                                    | viewer / operator                    | **1**       | Group tree                                                                                                      |
| `GET /devices?query=&tag=&group=&favorite=`, `POST /devices`                                                                                      | viewer / operator                    | **1**       | List/search (group includes sub-groups), create with connections                                                |
| `GET/PATCH/DELETE /devices/:id`                                                                                                                   | viewer / operator                    | **1**       |                                                                                                                 |
| `GET /devices/status`                                                                                                                             | viewer                               | **1**       | Online/offline per device (also pushed over `/ws`)                                                              |
| `GET/POST /devices/:id/connections`, `PATCH/DELETE /connections/:id`                                                                              | viewer / operator                    | **1**       | Connections                                                                                                     |
| `GET/POST /credentials`, `PATCH/DELETE /credentials/:id`                                                                                          | operator                             | **1**       | Metadata only; secrets write-only; secret writes need an unlocked vault (423)                                   |
| `GET /audit?limit=&cursor=&user=&device=&action=&result=&from=&to=`                                                                               | admin                                | **1**       | Audit log viewer, newest first, cursor paging (moved from Phase 5)                                              |
| `GET /export`                                                                                                                                     | admin                                | **1**       | JSON export of groups/devices/connections/credential metadata, no secrets (moved from Phase 6)                  |
| `POST /sessions`                                                                                                                                  | operator                             | **2**       | Open a session; returns single-use tunnel token (423 vault locked, 429 over the per-user limit)                 |
| `GET /sessions`, `DELETE /sessions/:id`                                                                                                           | operator                             | **2**       | List / terminate own sessions (admin: all)                                                                      |
| `WS /tunnels/ssh?token=`                                                                                                                          | token                                | **2**       | Terminal stream                                                                                                 |
| `GET /sftp/:sessionId/list?path=`, `GET /sftp/:sessionId/download`, `POST /sftp/:sessionId/upload`, `POST /sftp/:sessionId/{mkdir,rename,delete}` | operator (session owner)             | **2**       | SFTP browser                                                                                                    |
| `GET /sftp/limits`                                                                                                                                | operator                             | **2**       | Upload/download size limits                                                                                     |
| `GET /host-keys`, `DELETE /host-keys/:id`                                                                                                         | operator / admin                     | **2**       | Trusted SSH host keys; forgetting one is admin-only                                                             |
| `GET/POST /snippets`, `PATCH/DELETE /snippets/:id`                                                                                                | operator                             | later       | Saved SSH snippets (deferred from Phase 2)                                                                      |
| `WS /tunnels/remote?token=`                                                                                                                       | token                                | **3**       | remote display protocol stream (RDP, VNC, Telnet)                                                               |
| `POST /sessions/:id/files`                                                                                                                        | operator                             | ~~3~~       | Dropped: uploads use the remote engine file stream on the tunnel (see PHASE_3.md)                               |
| `GET /remote/info`                                                                                                                                | operator                             | **3**       | remote engine address, transfer limits, drive availability                                                      |
| `ANY /proxy/:connectionId/*` (outside `/api/v1`)                                                                                                  | operator                             | 4           | Reverse proxy for saved web URLs                                                                                |
| `GET /services/:connectionId`, `GET /services/:connectionId/items/:name`                                                                          | viewer                               | **5**       | systemd / Windows services / Docker containers with status; details (no env, no output kept)                    |
| `POST /services/:connectionId/items/:name/actions` `{action, confirm: true}`                                                                      | operator                             | **5**       | start / stop / restart; confirm flag required; audited `service.<action>`                                       |
| `POST /services/:connectionId/items/:name/logs`                                                                                                   | operator                             | **5**       | Single-use 30 s ticket for the log WebSocket; audited `service.logs`                                            |
| `WS /tunnels/logs?token=`                                                                                                                         | token                                | **5**       | `journalctl -f` / container logs stream                                                                         |
| `GET /me/preferences`, `PUT /me/preferences`                                                                                                      | viewer (own document only)           | **6**       | Per-user UI settings and saved tabs; PUT merges a partial, strict body                                          |
| `GET /settings`, `PUT /settings`                                                                                                                  | viewer / admin                       | **6**       | App settings: recording mode + retention, discovery public ranges; PUT audited `settings.update`                |
| `POST /discovery/scans`, `GET /discovery/scans[/:id]`, `POST /discovery/scans/:id/cancel`                                                         | operator                             | **6**       | TCP discovery scan (private ranges, ≤ 1024 hosts), polled progress, cancel; audited                             |
| `POST /import/preview`, `POST /import/commit`                                                                                                     | operator                             | **6**       | CSV / ssh_config / mRemoteNG / Remmina / PuTTY .reg / remote engine XML; preview writes nothing; dry run        |
| `GET /export?format=csv`                                                                                                                          | admin                                | **6**       | Inventory as import-compatible CSV, no secrets                                                                  |
| `GET /recordings`, `GET /recordings/:id`, `GET /recordings/:id/file`, `DELETE /recordings/:id`                                                    | operator (own) / admin (all, delete) | **6**       | Session recordings (asciicast / remote); file view and delete audited                                           |
| `GET /audit/export?format=csv\|json\|ndjson\|xlsx\|syslog\|cef&<audit filters>`                                                                   | admin                                | settings    | All matching rows, streamed, cap 100k (XLSX 50k); `x-export-rows`/`x-export-truncated`; audited `audit.export`  |
| `PUT /settings` `{security: {vaultIdleMinutes}}`                                                                                                  | admin                                | settings    | Vault auto-lock (null = env default, 0 = never); applied at once                                                |
| `GET/PUT /settings/ldap`                                                                                                                          | admin                                | settings    | AD/LDAP config; bind password write-only; audited `settings.ldap.update`                                        |
| `POST /settings/ldap/test`, `POST /settings/ldap/test-user`                                                                                       | admin, rate-limited                  | settings    | Test bind/search and a user login with unsaved values; creates nothing                                          |
| `GET /settings/tls`, `PUT /settings/tls/certificate`, `POST /settings/tls/self-signed`                                                            | admin                                | settings    | Certificate details; upload PEM/PFX (key must match); new self-signed; hot reload                               |
| `GET /tls/certificate.pem`                                                                                                                        | none                                 | settings    | The public certificate the server presents (to trust it)                                                        |
| `GET /branding`, `GET /branding/logo?v=`                                                                                                          | none                                 | branding    | Organisation name + logo URL (sign-in screen, tab icon); logo file with content-hash caching                    |
| `PUT /branding`, `DELETE /branding`                                                                                                               | superuser                            | branding    | Set name / logo (PNG, JPEG, WebP ≤ 1 MB, no SVG) or reset; audited `settings.branding.*` (see BRANDING.md)      |
| `GET /settings/mfa-policy`, `PUT /settings/mfa-policy`                                                                                            | admin (PUT: superuser)               | auth        | 2FA policy + effective rule per user + LAN flag; PUT audited `settings.mfa_policy.update`                       |
| `POST /me/mfa/disable`                                                                                                                            | signed in, rate-limited              | auth        | Turn your own 2FA off when the policy allows (password + code / recovery code); audited `mfa.disable`           |
| `GET /vulnscan/status`, `PUT /vulnscan/settings`                                                                                                  | operator / admin                     | vulnscan    | Engine + checks version, availability hint, settings; PUT audited `vulnscan.settings`                           |
| `POST /vulnscan/templates/update`, `POST /vulnscan/templates/upload`, `DELETE /vulnscan/templates`                                                | admin                                | vulnscan    | Online update (only when allowed), offline `.tar.gz` upload (≤ 200 MB, octet-stream), back to built-in; audited |
| `POST /vulnscan/scans`, `GET /vulnscan/scans[/:id]`, `POST /vulnscan/scans/:id/cancel`, `DELETE /vulnscan/scans/:id`                              | operator (delete: admin)             | vulnscan    | Start (needs `authorised: true`, device access checked), progress + findings, cancel; audited                   |
| `GET /vulnscan/scans/:id/export?format=csv\|json\|html`                                                                                           | operator                             | vulnscan    | Report download; audited `vulnscan.export`                                                                      |

## 7. Security model

See [SECURITY.md](SECURITY.md) for the rules and their status. In short:

- **Network exposure:** server binds `127.0.0.1` unless `PITIKA_ALLOW_NON_LOOPBACK=true`; in
  Compose only port 8443 is published, on `127.0.0.1` by default; the remote engine listens on
  127.0.0.1 inside the container and has no published port.
- **Transport:** built-in HTTPS (`PITIKA_TLS=on` in the image): a self-signed certificate made
  on first start, or one uploaded under Settings; TLS 1.2+; HSTS in production; optional
  HTTP → HTTPS redirect port. Dev mode stays plain HTTP on 127.0.0.1.
- **Directory sign-in:** optional AD/LDAP; the bind password is sealed with `auth.key` so sign-in
  works while the vault is locked; local accounts always keep working (docs/SETTINGS.md).
- **Browser hardening:** strict CSP (`default-src 'self'`, no inline script/style,
  `frame-ancestors 'none'`), helmet headers, WebSocket Origin checks.
- **Identity (Phase 1, built):** Argon2id passwords, TOTP MFA (mandatory for admins; for
  everyone when bound beyond loopback), server-side sessions in HTTP-only `SameSite=Strict`
  cookies (`__Host-` + `Secure` behind HTTPS), per-session CSRF token header plus Origin check,
  rate-limited login with account lockout, RBAC on every route, audit of every change.
- **Secrets:** one random vault data key wrapped per user with an Argon2id KEK from each
  user's own master password (`vault_user_keys`); unlocked per browser session, held only in
  memory, locked at start, zeroed on lock, sign-out and idle timeout, never logged, never sent to
  the browser (docs/USERS_AND_ACCESS.md).
- **Allocation:** operators and viewers see only devices granted to them or their user groups
  (`access_grants`, `user_groups`); admins and the superuser see all.
- **Tunnels (Phase 2, built for SSH):** authenticated, short-lived, single-use tokens;
  connection parameters and secrets resolved server-side; SSH host keys verified (TOFU, hard
  stop on mismatch); viewers cannot open sessions.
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
- The remote engine, SSH and the proxy stay on the server; native apps are clients only. Plan in
  [NATIVE_APPS.md](NATIVE_APPS.md) (not started).

## 9. Repository layout

```
apps/web            React SPA (PWA)
apps/server         Fastify API + tunnels
packages/shared     shared types, zod schemas, API client
packages/remote-client  vendored browser remote-display client (Apache-2.0)
Dockerfile          all-in-one image (server + remote engine + built-in HTTPS)
deploy/             docker-compose.yml (single image), image/ (supervisor, health check), scripts/
tests/              repository-level tests (deployment invariants; integration and e2e later)
docs/               this file, SECURITY.md, PROTOCOLS.md, NATIVE_APPS.md, PHASE_0.md … PHASE_2.md
.github/workflows/  CI
```
