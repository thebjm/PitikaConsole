# PitikaConsole

A self-hosted, local-first remote access hub. One browser tab keeps an inventory of your servers,
PCs, NAS boxes, routers and IoT devices, and opens SSH, RDP, VNC, Telnet, device web UIs and
service controls as sub-tabs inside that tab. No cloud services: every connection goes from your
PitikaConsole server to your devices.

> **Only use PitikaConsole for devices you own or are authorized to manage.** See
> [Authorized use](#authorized-use).

## Status

**Phase 0: scaffold.** What works today:

- pnpm monorepo: `apps/web` (React + Vite PWA shell), `apps/server` (Fastify API),
  `packages/shared` (types, zod schemas, API client)
- Single-tab UI: device sidebar (empty until Phase 1), dockview sub-tabs (drag, split, close),
  status bar with live server health and WebSocket latency, dark/light theme, installable manifest
- `GET /api/v1/health` and the `/api/v1/ws` control channel (ping/pong)
- Docker Compose stack: server + guacd + Caddy (HTTPS on `127.0.0.1:8443`)
- CI: lint, typecheck, tests, build, dependency audit, image build and Trivy scan

There is **no login yet** (Phase 1). Keep it on loopback until then.

| Phase | Scope                                                             | State       |
| ----- | ----------------------------------------------------------------- | ----------- |
| 0     | Scaffold, shell, Compose, CI                                      | done        |
| 1     | Auth (Argon2id, TOTP, roles), inventory (SQLite/Drizzle), vault   | next        |
| 2     | SSH tabs (xterm.js ↔ ssh2), key auth, jump host, SFTP             | planned     |
| 3     | guacd: RDP, VNC, Telnet, clipboard, file transfer, touch keyboard | planned     |
| 4     | Web tabs through the built-in reverse proxy                       | planned     |
| 5     | Services: systemd, Windows services, Docker, audit log viewer     | planned     |
| 6     | Discovery, importers, command palette, recordings, PWA polish     | planned     |
| 7     | Native apps (Tauri v2): only when explicitly requested            | not started |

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

Open <http://127.0.0.1:5173>. Vite serves the web app with hot reload and proxies `/api` (REST and
WebSocket) to the server on `127.0.0.1:8080`. Stop with `Ctrl+C`.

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

## Quick start: Docker Compose (server + guacd + Caddy)

### Linux

```bash
git clone https://github.com/thebjm/PitikaConsole.git
cd PitikaConsole
docker compose -f deploy/docker-compose.yml up -d --build
docker compose -f deploy/docker-compose.yml ps
```

### Windows (Docker Desktop)

1. Install Docker Desktop with the WSL 2 backend and start it.
2. In PowerShell:

   ```powershell
   git clone https://github.com/thebjm/PitikaConsole.git
   cd PitikaConsole
   docker compose -f deploy/docker-compose.yml up -d --build
   docker compose -f deploy/docker-compose.yml ps
   ```

### Then

Open <https://localhost:8443>. Caddy uses its own local certificate authority, so the browser will
warn until you trust Caddy's root certificate:

```bash
docker compose -f deploy/docker-compose.yml cp caddy:/data/caddy/pki/authorities/local/root.crt ./pitika-root.crt
```

Import `pitika-root.crt` into your OS or browser trust store (Windows: double-click →
Install Certificate → Local Machine → Trusted Root Certification Authorities).

Stop the stack with `docker compose -f deploy/docker-compose.yml down`.

Settings are environment variables; copy `.env.example` to `.env` next to the compose file or
export them. Defaults keep everything on loopback.

## Configuration

| Variable                    | Default     | Meaning                                                          |
| --------------------------- | ----------- | ---------------------------------------------------------------- |
| `PITIKA_HOST`               | `127.0.0.1` | Server bind address                                              |
| `PITIKA_PORT`               | `8080`      | Server port                                                      |
| `PITIKA_ALLOW_NON_LOOPBACK` | `false`     | Required to bind anything other than loopback                    |
| `PITIKA_LOG_LEVEL`          | `info`      | `fatal`…`trace`, `silent`                                        |
| `PITIKA_ALLOWED_ORIGINS`    | (empty)     | Extra origins allowed to open WebSockets, comma-separated        |
| `PITIKA_TRUST_PROXY`        | `false`     | Trust `X-Forwarded-*` (set by Compose because Caddy is in front) |
| `PITIKA_WEB_DIST_DIR`       | (empty)     | Built web app to serve; empty = API only                         |
| `PITIKA_HTTPS_PORT`         | `8443`      | Compose: host port for Caddy                                     |
| `PITIKA_BIND_ADDRESS`       | `127.0.0.1` | Compose: host interface for Caddy                                |
| `PITIKA_SITE_ADDRESS`       | `localhost` | Compose: hostname Caddy serves                                   |

## Documentation

- [Architecture, data model and API outline](docs/ARCHITECTURE.md)
- [Security](docs/SECURITY.md)
- [Protocols](docs/PROTOCOLS.md)
- [Native apps plan (not started)](docs/NATIVE_APPS.md)
- [Phase 0 report](docs/PHASE_0.md)

## Authorized use

PitikaConsole is a tool for administering **your own** infrastructure, or infrastructure you have
**explicit permission** to manage. Do not use it to access, scan or control systems without
authorization. Discovery scans, remote sessions and service actions are logged to the audit log
(from Phase 1) so you can review what was done and by whom.
