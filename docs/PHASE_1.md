# Phase 1: auth, inventory and vault

## What was built

**Storage**

- SQLite through Drizzle ORM 0.45 with the `better-sqlite3` driver (WAL, foreign keys on).
  `node:sqlite` was not used because Drizzle's stable release has no driver for it, and
  `better-sqlite3` 13 ships prebuilt binaries (see "Running on Linux").
- Versioned migrations are committed in `apps/server/drizzle/` (`0000_init`,
  `0001_audit_append_only`) and applied on every start. Regenerate them after schema changes
  with `pnpm --filter @pitikaconsole/server db:generate`.
- Data directory `PITIKA_DATA_DIR` (default `./data`, created with mode 0700, git-ignored)
  holds `pitikaconsole.db` and `auth.key`.
- PostgreSQL is documented as planned. `PITIKA_DATABASE_URL` is reserved, and setting it stops the
  server with a clear message, so nobody believes they are on Postgres when they are not.

**Setup, auth and users** (`apps/server/src/auth`)

- `GET /setup/status`, `POST /setup`: first run only, creates the admin and initialises the
  vault in one step (rolled back if the vault fails); `409 setup_complete` afterwards.
- Argon2id password hashes, shared strength rules (`packages/shared/src/domain.ts`).
- TOTP enrolment (otpauth URI + server-rendered QR SVG) and verification; MFA step at login;
  replay protection; admins must enrol; MFA for everyone when exposed beyond loopback or
  `PITIKA_REQUIRE_MFA_FOR_ALL=true`. (Since the 2FA policy feature this is only the starting
  default; the superuser's policy in Settings decides — see USERS_AND_ACCESS.md.)
- Server-side sessions (hashed tokens, 12 h absolute / 2 h idle), HTTP-only `SameSite=Strict`
  cookie, `__Host-` + `Secure` in production, CSRF header token + Origin check, `text/plain`
  refused.
- `@fastify/rate-limit` on setup, login, MFA, MFA-verify and vault-unlock; account lockout after
  5 wrong passwords (15 min).
- RBAC guard on every route (viewer < operator < admin). Admin user management: create, change
  role, disable/enable, reset password, reset MFA; last-admin and self-protection.

**Vault** (`apps/server/src/vault`)

- Argon2id (64 MiB, t=3) derives the key from the master password; `vault_meta` stores salt,
  parameters and a verification blob, never the key.
- XChaCha20-Poly1305 (libsodium) with random nonces and record-bound associated data.
- Locked after start; `POST /vault/unlock` / `POST /vault/lock` (admin); idle auto-lock
  (default 15 min); key zeroed with `sodium_memzero` on lock and shutdown. Lock state is pushed
  to every browser over the WebSocket.

**Inventory** (`apps/server/src/inventory`)

- Nested groups (cycle-safe, cannot delete a group that has sub-groups), devices (tags, OS
  type, notes, favourite), connections (`ssh | rdp | vnc | telnet | web | winrm | docker`,
  per-protocol zod-validated options, protocol default ports), credentials (secrets write-only).
- `GET /devices?query=&tag=&group=&favorite=` (group filter includes sub-groups; `%`/`_` in
  the search are literal), full CRUD, `GET /export` (admin) without secrets.

**Audit** (`apps/server/src/audit`): append-only table (SQL triggers block update/delete),
entries for setup, login success/failure, MFA, logout, vault unlock/lock/auto-lock, every
inventory and credential change, user changes, export and access denials. `GET /audit` (admin)
with cursor paging and user/device/action filters.

**Device status** (`apps/server/src/status`): every `PITIKA_STATUS_INTERVAL_SECONDS` (30) the
server opens a TCP connection to each device's first connection port (web: port from the URL)
with a timeout (3 s), and pushes changes as `device.status` events. Devices are rechecked right
after they are created or edited.

**WebSocket**: `POST /ws/ticket` issues a single-use 30-second ticket; `/api/v1/ws?ticket=`
consumes it. Sockets close with code 4401 when the session ends.

**Web UI** (`apps/web/src/features`)

- Setup wizard (admin → vault master password, live strength checklist) → MFA enrolment with QR.
- Login with a TOTP step; session expiry returns to the login screen.
- Yellow "Vault locked" banner with an unlock dialog (admins), lock from the user menu.
- Sidebar: group tree, tag chips, favourites filter, search, live online/offline dots,
  "+ Group" / "+ Device" for operators.
- Device panel: create/edit/delete with any number of connections, per-protocol port
  placeholder, URL for web connections, advanced JSON options validated with the shared schema,
  credential picker. Viewers get a read-only form.
- Credentials manager (secrets write-only; adding or replacing a secret needs the vault
  unlocked), Users page (admin), Audit viewer with filters and "Load older entries" (admin), Security panel (own
  2FA status), Server panel, inventory export link, sign out.

## Running on Linux (Ubuntu, Node 22 via nvm, no sudo)

```bash
cd ~/projects/PitikaConsole
git pull                     # or check out the Phase 1 branch
pnpm install --frozen-lockfile
pnpm build
pnpm dev                     # or: cd apps/server && PITIKA_WEB_DIST_DIR=../web/dist pnpm start
```

- **No compiler, Python or sudo needed.** `better-sqlite3@13.2.0` has no install script and
  ships N-API prebuilt binaries inside the package (linux-x64/arm64, glibc and musl, Windows,
  macOS); `@node-rs/argon2@2.2.2` installs a per-platform prebuilt package through
  `optionalDependencies`; libsodium is WebAssembly. If `pnpm install` was run with
  `--no-optional`, argon2 will fail to load: reinstall without it.
- Data: with `pnpm dev`/`pnpm start` the server runs in `apps/server`, so data lands in
  `apps/server/data/`. Back up `pitikaconsole.db` (plus its `-wal` file while running, or stop
  the server first) **and** `auth.key` together.
- Over the SSH tunnel to Vite (for example port 5174), keep the browser on the same
  `http://localhost:<port>` address you tunnel: state-changing requests must come from the
  page's own origin. The dev server sends non-`Secure` cookies, which is what plain HTTP needs.
  If you run the built server with `NODE_ENV=production` over plain HTTP (not through Caddy),
  set `PITIKA_COOKIE_SECURE=false`, or the browser will drop the session cookie.
- Docker Compose: the server binds `0.0.0.0` inside the container, so MFA is required for every
  user there. Data is in the `pitika-data` volume (`/app/data`).

**First run:** open the UI → setup wizard → scan the QR code → enter a code. After each restart:
sign in (password + code) → unlock the vault from the banner.

## Results (2026-11-28, Node 24.22.1, pnpm 12.23.0)

| Step                                     | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm install --frozen-lockfile`         | pass (lockfile up to date; supply-chain policy check passed)                                                                                                                                                                                                                                                                                                                                                                                             |
| `pnpm lint`                              | pass (ESLint strict type-checked: 0 problems; Prettier clean)                                                                                                                                                                                                                                                                                                                                                                                            |
| `pnpm typecheck`                         | pass                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `pnpm test`                              | pass: **107 tests in 16 files** (shared 21, server 60, web 17, deploy 9)                                                                                                                                                                                                                                                                                                                                                                                 |
| `pnpm build`                             | pass                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `pnpm audit --audit-level=high`          | pass; 1 moderate (dev-only, see gaps)                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Built-server curl smoke test (temp data) | setup → second setup 409 → MFA enrol/verify → logout → **restart** → wrong password 401 → login → TOTP (code computed by script) → vault locked after restart → write without CSRF 403 → unlock → credential create (secret not echoed) → device create → list by tag → status `online` → export (no secret) → audit shows every step incl. the failed login → web UI served; data dir 0700, `auth.key` 0600, no secret in server log; temp data deleted |
| `pnpm deploy --prod --legacy` bundle     | includes `dist/` and `drizzle/`; starts from the bundle, creates the database, first-run message                                                                                                                                                                                                                                                                                                                                                         |
| Docker Compose                           | **not run** (no Docker on the build machine); invariants (data volume, ports) asserted by `tests/deploy/deploy.test.ts`                                                                                                                                                                                                                                                                                                                                  |

Test coverage highlights: vault round-trip, wrong password, tamper and moved-blob detection,
key zeroing on lock and idle; Argon2id hashes, RFC 6238/4226 TOTP vectors, replay, lockout,
rate limit 429, CSRF/Origin/`text/plain` rejection, RBAC denials per role, user management
rules, MFA-for-all; migrations on a fresh database and append-only triggers; inventory filters;
full API flow via `fastify.inject`; WebSocket ticket single-use, expiry and close on logout;
web login (password → TOTP, errors) and device form (validation, edit, read-only).

## Known gaps

- **PostgreSQL** is not implemented (reserved env var only).
- **No master-password recovery or change** yet; losing it loses the stored secrets. Changing
  the master password (re-encrypting every secret) is a later addition.
- **Rate-limit counters are in memory** (reset on restart, per process). Account lockout is in
  the database and survives restarts.
- **Credentials are stored but not used yet**: SSH (Phase 2) and RDP/VNC/Telnet (Phase 3) will
  use them server-side. (Update: SSH uses them since Phase 2, see PHASE_2.md.)
- **Reachability is TCP only** (no ICMP, which needs raw sockets). Devices with no connection
  show "unknown".
- **Docker Compose not run** on the build machine.
- **UI:** a few actions (reset a user's password, rename a group, delete confirmations) use the browser's
  `prompt`/`confirm` dialogs; the UI was verified by jsdom component tests and the curl smoke
  test, not in a real browser.
- **Audit:** `pnpm audit` reports one moderate advisory (GHSA-67mh-4wv8-2f99) for
  `esbuild@0.18.20`, pulled in only by the dev tool `drizzle-kit` (via the deprecated
  `@esbuild-kit/*` loader). It affects esbuild's dev server, which nothing here runs, and it is
  not in the production bundle. `@types/libsodium-wrappers-sumo` is marked deprecated upstream but
  still matches the library's API.
