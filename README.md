<p align="center"><img src="docs/assets/logo.svg" alt="PitikaConsole logo" width="600"></p>

# PitikaConsole

A self-hosted, local-first remote access hub. One browser tab keeps an inventory of your servers,
PCs, NAS boxes, routers and IoT devices, and opens SSH, RDP, VNC, Telnet, device web UIs and
service controls as sub-tabs inside that tab. No cloud services: every connection goes from your
PitikaConsole server to your devices.

> **Only use PitikaConsole for devices you own or are authorized to manage.** See
> [Authorized use](#authorized-use).

© 2026–2027 Bhaskar J Mudoi · Licensed under the [Apache License 2.0](LICENSE).

## Status

**Phase 1: auth, inventory and vault.** What works today:

- First-run setup wizard: create the admin account and the vault master password
- Sign-in with Argon2id passwords and TOTP two-factor (mandatory for admins), server-side
  sessions in HTTP-only cookies, CSRF protection, rate limiting and account lockout
- Roles admin / operator / viewer; admins manage users (create, change role, disable, reset
  password or 2FA)
- Encrypted credential vault (Argon2id + XChaCha20-Poly1305): locked after every restart, unlock
  from the banner, auto-locks after 15 idle minutes; secrets are write-only in the API and UI
- Inventory: nested groups, devices (tags, OS type, notes, favourites), connections
  (SSH, RDP, VNC, Telnet, web, WinRM, Docker) with per-protocol options and a credential picker;
  search and filter by text, tag, group and favourites; JSON export without secrets
- Online/offline dots from a TCP reachability check, pushed live over the authenticated WebSocket:
  one dot per service (SSH, RDP, HTTPS, …) and an amber device dot when only some are down
- Alerts: a bell (Notifications) in the top bar when a device or service goes down or comes back,
  optional alert e-mails to recipients an admin picks, and "Ignore" for noisy services (an admin
  can resume them). Details: [docs/ALERTS.md](docs/ALERTS.md)
- Append-only audit log with a viewer for admins
- SQLite database (Drizzle ORM, versioned migrations) in `PITIKA_DATA_DIR` (default `./data`)

**Phase 2: SSH tabs.** Open SSH from a device: xterm.js terminal sub-tabs with resize,
copy/paste, find and reconnect; password or key auth from the vault; host key trust-on-first-use
with a clear mismatch error; jump host (ProxyJump); SFTP browser (upload, download, new folder,
rename, delete) with size limits; sessions and host keys page; everything audited. Details:
[docs/PHASE_2.md](docs/PHASE_2.md).

**Phase 3: RDP, VNC and Telnet.** Remote desktop and Telnet sub-tabs through remote engine
(the browser remote client in the browser, the server does the remote engine handshake with vault
credentials): scaling and RDP auto-resize, special keys bar and touch keyboard, text clipboard
both ways, RDP drive file transfer with limits, reconnect, per-protocol options in the device
form. Details: [docs/PHASE_3.md](docs/PHASE_3.md).

**Phase 4: Web tabs.** Device web UIs (routers, NAS, printers, …) in iframe sub-tabs with their
own address bar, back/forward, reload and home, through the built-in reverse proxy
`/proxy/<connectionId>/…`: only saved URLs (no open proxy), frame-blocking headers removed,
redirects/links/cookies rewritten, cookies isolated per connection on the server, WebSockets
relayed, per-connection "ignore certificate errors", optional Host header and basic auth from
the vault. Device pages run in an opaque-origin sandbox. Details:
[docs/PHASE_4.md](docs/PHASE_4.md).

**Phase 5: Services.** A Services sub-tab per device: Linux systemd units (`systemctl`,
`journalctl -f`, optional `sudo -n`) and Windows services (PowerShell over OpenSSH) through the
device's SSH connection, Docker containers through the Engine API over SSH (or TCP+TLS). Table
with state, enabled/startup, health, search and filter; details drawer; start/stop/restart with
an in-app confirmation; live logs with follow/pause, filter and a line cap. Names are
allowlisted and commands are fixed templates. Every action is role-checked and audited. The
admin audit log viewer gained user/device/action/result/date filters and CSV export. Details:
[docs/PHASE_5.md](docs/PHASE_5.md).

**Phase 6 (part A): UI polish.** Command palette (Ctrl+K / Cmd+K; Ctrl+Shift+K inside a
terminal) for devices, connections, open tabs, pages and actions, with fuzzy search, recent
items and the same role rules as the menus. Tabs are remembered per user and come back after a
reload or sign-in; connections return as "Reconnect" placeholders and never connect on their own.
Settings page: light/dark/system, accent presets including "Pitika neon" from the logo, SSH
terminal colours and font size, saved on the server per user. Phone layout: device drawer,
one tab strip, touch-sized menus, scrolling tables. Installable PWA with an app-shell-only
service worker and a "New version, Reload" prompt (HTTPS or localhost only). Details:
[docs/PHASE_6.md](docs/PHASE_6.md).

**Phase 6 (part B): discovery, importers, recording.** Network discovery from the server (TCP
connect checks only, private ranges only by default, at most a /22), with reverse DNS, SSH
banners and web page titles, and "add as devices" with suggested connections. Importers for
CSV, OpenSSH config, mRemoteNG, Remmina, PuTTY (.reg export) and Guacamole user-mapping.xml,
with a preview, dedupe and dry run; passwords are never imported. CSV export of the inventory.
Session recording, off unless an admin turns it on (globally or per connection), with a REC
badge in the tab. SSH sessions are recorded as asciicast (output only, never keystrokes) and
RDP/VNC/Telnet by remote engine into a shared folder. In-app playback, role-checked and audited, with
retention and size caps. Details: [docs/PHASE_6.md](docs/PHASE_6.md#phase-6-part-b-discovery-importers-session-recording).

**Vulnerability scan (Nuclei).** Scan discovered hosts or inventory devices you are authorised to
test with the open-source Nuclei engine and nuclei-templates (both MIT, bundled in the image,
SHA-256-pinned, no internet needed). Quick / Standard / Custom profiles, intrusive checks off
unless an admin allows them, private ranges only by default, progress, cancel, history and
CSV/JSON/HTML reports, all audited. Details: [docs/VULN_SCAN.md](docs/VULN_SCAN.md).

**Sign in with, personal vaults and vault recovery.** Each SSH/RDP/VNC/Telnet/WinRM connection
chooses how to sign in: a **shared password** (managed by admins and the superuser; users connect
with it but never see it), the connecting person's **AD password** (kept only in server memory
for their session), their **own saved credential** from a personal vault nobody else can view,
or **ask every time**. The superuser can reset anyone's forgotten vault password (their own too)
to a temporary one; with the offline **vault recovery key** personal credentials are kept,
without it the personal vault is emptied. Details:
[docs/SIGN_IN_AND_PERSONAL_VAULT.md](docs/SIGN_IN_AND_PERSONAL_VAULT.md).

**More RDP options.** Under **Advanced** in an RDP connection: trust the certificate on first
use, clipboard line endings (Windows/Unix), turn off the graphics pipeline or glyph/bitmap/
offscreen caching, and the desktop experience (wallpaper, themes, font smoothing, window contents
while dragging, desktop composition, menu animations). VNC connections can choose the clipboard
text encoding. All are off until ticked. Details: [docs/PROTOCOLS.md](docs/PROTOCOLS.md).

**PitikaEngine: own engine for Telnet, VNC and RDP (default for new connections).**
PitikaConsole's own remote display engine (Rust, `engine/`), with recording, the RDP File transfer
drive, picture clipboard, sound and lossless compression. New Telnet, VNC and RDP connections use
it; connections saved before 2026-12-12 stay on Classic, the older bundled engine kept as a
fallback, until changed. Admins choose the default (Settings → PitikaEngine → **Default engine for
new connections**) and can switch existing connections in one confirmed step. Details:
[docs/ENGINE_DECISIONS.md](docs/ENGINE_DECISIONS.md) and [docs/PROTOCOLS.md](docs/PROTOCOLS.md).

**Device list: icon strip, pin and auto-hide.** A narrow strip left of the device list switches
between **Devices** (every device, as before), **Web UI**, **RDP**, **VNC**, **SSH** and **Telnet**
(only those connections, still in their groups, one click opens the tab). The pin button keeps the
list docked (the default) or lets it slide over the tabs and hide when the pointer leaves.
Collapsed groups, the chosen list and the pin stay as you left them after a reload. Details:
[docs/SIDEBAR.md](docs/SIDEBAR.md).

Phase 0 still applies:
single-tab dockview UI, status bar, Docker Compose stack, CI. Details:
[docs/PHASE_1.md](docs/PHASE_1.md).

| Phase | Scope                                                                     | State       |
| ----- | ------------------------------------------------------------------------- | ----------- |
| 0     | Scaffold, shell, Compose, CI                                              | done        |
| 1     | Auth (Argon2id, TOTP, roles), inventory (SQLite/Drizzle), vault           | done        |
| 2     | SSH tabs (xterm.js ↔ ssh2), key auth, jump host, SFTP                     | done        |
| 3     | Remote engine: RDP, VNC, Telnet, clipboard, file transfer, touch keyboard | done        |
| 4     | Web tabs through the built-in reverse proxy                               | done        |
| 5     | Services: systemd, Windows services, Docker, audit log viewer             | done        |
| 6A    | Command palette, tab restore, themes, mobile layout, PWA                  | done        |
| 6B    | Discovery scan, importers, session recording playback                     | done        |
| —     | Server settings (vault lock, AD/LDAP, HTTPS), audit export, single image  | PR          |
| 7     | Native apps (Tauri v2): only when explicitly requested                    | not started |

## Requirements

- Node.js **22 LTS** (22.22.2 or newer; see `.nvmrc`)
- pnpm **12.23.0** (`npm install -g pnpm@12.23.0`)
- For the full stack: Docker Engine with Compose v2 (Linux) or Docker Desktop (Windows/macOS)

## Quick start: development (`pnpm dev`)

```bash
git clone https://github.com/thebjm/PitikaConsole.git
cd PitikaConsole
pnpm install
pnpm dev
```

Open <http://127.0.0.1:5173>. Vite serves the web app with hot reload and proxies `/api` and `/proxy`
(REST and WebSocket) to the server on `127.0.0.1:8080`. Stop with `Ctrl+C`.

**First run:** the app opens the setup wizard. Choose the admin username and password, then a
separate vault master password, then scan the QR code with an authenticator app (Google
Authenticator, Aegis, 1Password, …) and enter a code. After every server restart, sign in and
unlock the vault from the yellow banner before adding or changing credential secrets.

Data lives in `apps/server/data/` when started with `pnpm dev`/`pnpm start` (set
`PITIKA_DATA_DIR` to move it): `pitikaconsole.db` (SQLite) and `auth.key` (encrypts 2FA secrets, the LDAP bind password and the HTTPS key).
Back up **both** files together; the folder is git-ignored. There is no way to recover a lost
vault master password.

No compiler or `sudo` is needed: `better-sqlite3` and `@node-rs/argon2` install prebuilt
binaries for Linux x64/arm64 (glibc and musl), Windows and macOS, and libsodium is WebAssembly.

On Windows, run the same commands in PowerShell or Windows Terminal. If PowerShell blocks
`pnpm.ps1` with an execution-policy error, run `pnpm.cmd install` and `pnpm.cmd dev` instead.

Other scripts:

| Command           | What it does                                                                      |
| ----------------- | --------------------------------------------------------------------------------- |
| `pnpm lint`       | ESLint (type-aware) and Prettier check                                            |
| `pnpm format`     | Prettier write                                                                    |
| `pnpm typecheck`  | Builds `packages/shared`, then `tsc --noEmit` everywhere                          |
| `pnpm test`       | Vitest in every package                                                           |
| `pnpm build`      | Builds shared, server (`apps/server/dist`) and web (`apps/web/dist`)              |
| `pnpm start`      | Runs the built server (set `PITIKA_WEB_DIST_DIR=../web/dist` to serve the UI too) |
| `pnpm audit:deps` | `pnpm audit --audit-level=high`                                                   |

## Quick start: run the published image

The official image is on Docker Hub as **[theebjm/pitikaconsole](https://hub.docker.com/r/theebjm/pitikaconsole)**
(web app, API server, remote engine for RDP/VNC/Telnet and built-in HTTPS in one container):

```bash
docker run -d --name pitikaconsole --restart unless-stopped \
  -p 8443:8443 -v pitika-data:/data -e PITIKA_TLS_SAN=<server-ip> \
  theebjm/pitikaconsole:latest
```

Open `https://<server-ip>:8443`, accept the self-signed certificate once, then trust it via
user menu → HTTPS certificate → Download. The first visit starts the setup wizard.

## Quick start: build the image yourself

The same image, built from the root `Dockerfile`:

```bash
git clone https://github.com/thebjm/PitikaConsole.git
cd PitikaConsole
docker build -t pitikaconsole:1.4.1 .
docker run -d --name pitikaconsole --restart unless-stopped \
  -p 8443:8443 -v pitika-data:/data -e PITIKA_TLS_SAN=<server-ip> \
  pitikaconsole:1.4.1
```

Building, publishing to Docker Hub, multi-arch, upgrades and backups:
**[docs/DOCKER_IMAGE.md](docs/DOCKER_IMAGE.md)**. The Docker Hub page text is kept in
[docs/DOCKERHUB.md](docs/DOCKERHUB.md).

## Quick start: Docker Compose

The same image with hardening, localhost-only by default, backup/restore scripts and a dev-data
importer. **Step-by-step guide: [docs/DEPLOY.md](docs/DEPLOY.md)** (localhost or LAN mode,
trusting the certificate on Windows/Android, moving data from a dev install, troubleshooting).

```bash
cp deploy/.env.example deploy/.env
docker compose -f deploy/docker-compose.yml up -d --build
docker compose -f deploy/docker-compose.yml ps
```

On Windows use Docker Desktop (WSL 2 backend) and the same commands in PowerShell. Open
<https://localhost:8443>. Stop with `docker compose -f deploy/docker-compose.yml down` (volumes are
kept).

Server settings for admins (vault auto-lock, and the AD/LDAP sign-in and HTTPS certificate pages in the user menu) and the audit
export formats are described in [docs/SETTINGS.md](docs/SETTINGS.md).

## Configuration

| Variable                                | Default              | Meaning                                                                                                                                          |
| --------------------------------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `PITIKA_HOST`                           | `127.0.0.1`          | Server bind address                                                                                                                              |
| `PITIKA_PORT`                           | `8080`               | Server port                                                                                                                                      |
| `PITIKA_ALLOW_NON_LOOPBACK`             | `false`              | Required to bind anything other than loopback                                                                                                    |
| `PITIKA_LOG_LEVEL`                      | `info`               | `fatal`…`trace`, `silent`                                                                                                                        |
| `PITIKA_ALLOWED_ORIGINS`                | (empty)              | Extra origins allowed to open WebSockets, comma-separated                                                                                        |
| `PITIKA_TRUST_PROXY`                    | `false`              | Trust `X-Forwarded-*` (only behind your own reverse proxy)                                                                                       |
| `PITIKA_WEB_DIST_DIR`                   | (empty)              | Built web app to serve; empty = API only                                                                                                         |
| `PITIKA_DATA_DIR`                       | `./data`             | SQLite database and `auth.key` (relative to the server's folder)                                                                                 |
| `PITIKA_COOKIE_SECURE`                  | `auto`               | `auto` = Secure cookies when `NODE_ENV=production`; `true/false`                                                                                 |
| `PITIKA_SESSION_TTL_HOURS`              | `12`                 | Absolute session lifetime                                                                                                                        |
| `PITIKA_SESSION_IDLE_MINUTES`           | `120`                | Sign out after this long without requests                                                                                                        |
| `PITIKA_VAULT_IDLE_MINUTES`             | `15`                 | Default vault auto-lock; `0` = never (admins can override it in Settings)                                                                        |
| `PITIKA_REQUIRE_MFA_FOR_ALL`            | `false`              | Starting 2FA policy only: 2FA for every user (also for non-loopback binds) until the superuser saves one in Settings → Two-factor authentication |
| `PITIKA_LOGIN_RATE_LIMIT_PER_MINUTE`    | `10`                 | Per-IP limit on setup/login/2FA/unlock requests                                                                                                  |
| `PITIKA_STATUS_INTERVAL_SECONDS`        | `30`                 | Device reachability check interval; `0` = off                                                                                                    |
| `PITIKA_ALERT_CONFIRM_CHECKS`           | `2`                  | Checks in a row that must agree before a down/up alert (1-10)                                                                                    |
| `PITIKA_STATUS_TIMEOUT_MS`              | `3000`               | TCP connect timeout for the reachability check                                                                                                   |
| `PITIKA_DATABASE_URL`                   | (empty)              | Reserved for PostgreSQL (planned); setting it is rejected today                                                                                  |
| `PITIKA_ENGINE_HOST` / `_PORT`          | `127.0.0.1` / `4822` | Remote engine address (inside the image: its own engine); old `PITIKA_GUACD_*` names still work                                                  |
| `PITIKA_WEB_MAX_SESSIONS_PER_USER`      | `10`                 | Open web tabs per user; see docs/PHASE_4.md for the other limits                                                                                 |
| `PITIKA_RECORDING_DIR`                  | `<data>/recordings`  | SSH session recordings (asciicast files)                                                                                                         |
| `PITIKA_RECORDING_MAX_MB` / `_TOTAL_MB` | `100` / `10240`      | Size cap per recording / for all recordings                                                                                                      |
| `PITIKA_ENGINE_RECORDING_DIR`           | (empty)              | RDP/VNC/Telnet recordings: folder as the remote engine sees it                                                                                   |
| `PITIKA_RECORDING_LOCAL_DIR`            | (empty)              | The same folder as the server sees it; both needed for engine recordings                                                                         |
| `PITIKA_DISCOVERY_MAX_HOSTS`            | `1024`               | Largest scan; also `_CONCURRENCY` 64, `_TIMEOUT_MS` 800, `_RATE_PER_SECOND` 400                                                                  |
| `PITIKA_HTTPS_PORT`                     | `8443`               | Compose: host port for HTTPS                                                                                                                     |
| `PITIKA_BIND_ADDRESS`                   | `127.0.0.1`          | Compose: host interface for HTTPS                                                                                                                |
| `PITIKA_TLS`                            | `off` (image: `on`)  | Serve HTTPS directly; certificate from Settings or self-signed                                                                                   |
| `PITIKA_TLS_SAN`                        | (empty)              | Extra names/IPs for the self-signed certificate, comma-separated                                                                                 |
| `PITIKA_HTTP_REDIRECT_PORT`             | (empty)              | Optional plain-HTTP port that redirects to HTTPS                                                                                                 |
| `PITIKA_TLS_PUBLIC_PORT`                | (= port)             | HTTPS port used in redirects when Docker maps it differently                                                                                     |
| `PITIKA_LDAP_TIMEOUT_SECONDS`           | `10`                 | Time limit for each AD/LDAP step                                                                                                                 |

## Documentation

- [Architecture, data model and API outline](docs/ARCHITECTURE.md)
- [Security](docs/SECURITY.md)
- [Server settings: vault lock, AD/LDAP, HTTPS, audit export](docs/SETTINGS.md)
- [Users, vault access and device allocation](docs/USERS_AND_ACCESS.md)
- [Service status, notifications and e-mail alerts](docs/ALERTS.md)
- [Device list: icon strip, pin and auto-hide](docs/SIDEBAR.md)
- [Sign in with, personal vaults, vault password reset and recovery key](docs/SIGN_IN_AND_PERSONAL_VAULT.md)
- [Docker image: build, run, push](docs/DOCKER_IMAGE.md)
- [Docker Hub page text](docs/DOCKERHUB.md)
- [Docker Compose deployment](docs/DEPLOY.md)
- [Third-party notices](THIRD_PARTY_NOTICES.md)
- [Protocols](docs/PROTOCOLS.md)
- [Native apps plan (not started)](docs/NATIVE_APPS.md)
- [Phase 0 report](docs/PHASE_0.md)
- [Phase 1 report](docs/PHASE_1.md)
- [Phase 2 report](docs/PHASE_2.md)
- [Phase 3 report](docs/PHASE_3.md)
- [Phase 4 report](docs/PHASE_4.md)
- [Phase 5 report](docs/PHASE_5.md)
- [Phase 6 report (parts A and B)](docs/PHASE_6.md)

## Authorized use

PitikaConsole is a tool for administering **your own** infrastructure, or infrastructure you have
**explicit permission** to manage. Do not use it to access, scan or control systems without
authorization. Discovery scans, remote sessions and service actions are logged to the audit log
so you can review what was done and by whom.

## Copyright and branding

PitikaConsole © 2026–2027 Bhaskar J Mudoi, licensed under Apache-2.0 (see [Licence](#licence)).

An organisation running PitikaConsole can show its own logo and name (Settings → Organisation
branding, superuser only). The footer "Powered by PitikaConsole · © 2026–2027 Bhaskar J Mudoi ·
Licensed under Apache-2.0" and Help → About stay on every screen; no setting, role or environment
variable changes or hides them. See [docs/BRANDING.md](docs/BRANDING.md).

## Contact

Bhaskar J Mudoi — bhaskarmudoi.bjm@gmail.com · https://github.com/thebjm

## Licence

PitikaConsole's own code is licensed under the **Apache License, Version 2.0**: you may use,
modify and redistribute it, including commercially, as long as you keep the copyright and licence
notices. See [LICENSE](LICENSE) for the full text and [NOTICE](NOTICE) for the attribution that
must travel with copies and derivative works (section 4 of the licence).

    Copyright 2026–2027 Bhaskar J Mudoi

    Licensed under the Apache License, Version 2.0 (the "License");
    you may not use this project except in compliance with the License.
    You may obtain a copy of the License at

        https://www.apache.org/licenses/LICENSE-2.0

    Unless required by applicable law or agreed to in writing, software
    distributed under the License is distributed on an "AS IS" BASIS,
    WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
    See the License for the specific language governing permissions and
    limitations under the License.

The licence does not grant rights to the PitikaConsole name or logo beyond describing where the
software comes from (section 6 of the licence).

PitikaConsole includes and runs third-party software under its own licences, which stay in force
and are not claimed as part of PitikaConsole: the bundled remote-client library
(`packages/remote-client`, Apache-2.0 with its NOTICE), the remote engine in the Docker image
(Apache-2.0, with FreeRDP, libvncclient (GPL-2.0+), libssh2 and others), Node.js, Alpine Linux and
the npm packages. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md); the Docker image carries the
same file in `/licenses`, and PitikaConsole's own `LICENSE` and `NOTICE` in `/licenses/pitikaconsole/`.

## Logo

The PitikaConsole logo (a steaming bowl of pitika guarding a console, with RDP, VNC, SSH and more
around it) was designed by the project owner. The original 1536×1024 artwork is kept unchanged in
[`docs/assets/brand/PitikaConsole_Neon_Gateway_Logo.svg`](docs/assets/brand/PitikaConsole_Neon_Gateway_Logo.svg)
(the lossless PNG wrapped in an SVG, because the repository sync only carries text files). The app
icons are crops of it, stored as base64 in `apps/web/brand/` and written out as real image files by
the web build (`/favicon.ico`, `/brand/*`).
