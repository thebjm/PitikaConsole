# Phase 0: scaffold

## Plan

1. Write the architecture, data model, API outline and security model before code
   ([ARCHITECTURE.md](ARCHITECTURE.md), [SECURITY.md](SECURITY.md), [PROTOCOLS.md](PROTOCOLS.md),
   [NATIVE_APPS.md](NATIVE_APPS.md)).
2. pnpm workspaces monorepo with strict TypeScript: `apps/web`, `apps/server`, `packages/shared`,
   plus `tests/` for repository-level tests.
3. Server: Fastify 5 with zod-validated config (loopback by default), helmet with a strict CSP,
   redacting structured logger, `GET /api/v1/health`, `/api/v1/ws` control channel with Origin
   checks and a frame-size cap, static serving of the built web app with SPA fallback.
4. Shared: route constants, zod schemas (health, errors, WebSocket messages, roles, protocols)
   and a typed API client that native shells can reuse.
5. Web: React 19 + Vite 8 + Tailwind 4 shell with a device sidebar, dockview sub-tabs, status
   bar (TanStack Query health check + WebSocket state), dark/light theme (Zustand), platform
   layer in `src/platform/`, server base URL from config, PWA manifest and SVG icon.
6. Deployment: multi-stage non-root server image, Compose with server + remote engine + Caddy, remote engine
   unpublished on the backend network, Caddy the only published service on `127.0.0.1`.
7. CI: frozen install, lint, typecheck, test, build, `pnpm audit`, image build, Trivy scans.
8. Verify everything that can run without Docker.

## How to run

See the [README](../README.md#quick-start-development-pnpm-dev): `pnpm install && pnpm dev`, then
<http://127.0.0.1:5173>; or `docker compose -f deploy/docker-compose.yml up -d --build`, then
<https://localhost:8443>.

## Results (2026-11-27, Node 24.22.1, pnpm 12.23.0, clean `node_modules`)

| Step                                                            | Result                                                                                                                                                                                                                                                                           |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm install --frozen-lockfile`                                | pass (323 packages; pnpm supply-chain policy check passed)                                                                                                                                                                                                                       |
| `pnpm lint`                                                     | pass (ESLint strict type-checked: 0 problems; Prettier: all files formatted)                                                                                                                                                                                                     |
| `pnpm typecheck`                                                | pass (4 projects)                                                                                                                                                                                                                                                                |
| `pnpm test`                                                     | pass: 42 tests in 9 files (shared 12, server 14, web 8, deploy 8)                                                                                                                                                                                                                |
| `pnpm build`                                                    | pass (shared, server, web; largest chunk dockview 413 kB / 97 kB gzip)                                                                                                                                                                                                           |
| `pnpm audit --audit-level=high`                                 | pass: no known vulnerabilities                                                                                                                                                                                                                                                   |
| Built server smoke test                                         | `GET /api/v1/health` 200 with CSP and security headers; `/` serves the app; SPA fallback 200; unknown API route JSON 404; WebSocket hello + ping/pong; listens on `127.0.0.1` only; `PITIKA_HOST=0.0.0.0` without opt-in exits 1 with an explanation; SIGTERM shuts down cleanly |
| `pnpm dev` smoke test                                           | Vite on `127.0.0.1:5173`, server on `127.0.0.1:8080`; health and WebSocket work through the Vite proxy                                                                                                                                                                           |
| `pnpm deploy --prod --legacy` (the Dockerfile's packaging step) | pass; the deployed bundle serves health and the UI in production mode                                                                                                                                                                                                            |
| Compose / Dockerfile / Caddyfile                                | YAML parsed and invariants asserted by `tests/deploy/deploy.test.ts`; **not run**: no Docker on the build machine                                                                                                                                                                |

## Known gaps

- **Docker not exercised yet.** `docker compose up`, the image build, remote engine and Caddy have not
  been run; CI's `image-scan` job (or a local run on Docker Desktop / Linux) is the first real
  test. The `node:22.22.2-alpine`, `guacamole/guacd:1.6.0` and `caddy:2.11.9-alpine` tags were
  chosen from release information and not pulled.
- **No login yet.** The control WebSocket is unauthenticated and only does ping/pong. Phase 1
  adds auth, MFA, CSRF and RBAC; keep the default loopback bindings until then.
- **remote engine is started but unused** until Phase 3.
- **PWA:** manifest and SVG icon only. The service worker (UI shell caching) comes in Phase 6, so
  the app is not yet installable offline. Some platforms (older iOS) want PNG icons; add them in
  Phase 6.
- **Visual check:** the UI was verified by component tests in jsdom, not in a real browser.
- **Trivy in CI** uses `trivy-action` pinned by SHA; the report-only upstream image scan relies on
  the action leaving `trivy` on `PATH`. If that step fails, switch it to the action as well.
- **pnpm minimum release age:** `eslint@10.16.0` and `@eslint/config-array@0.23.7` are listed in
  `minimumReleaseAgeExclude` because they were newer than pnpm's release-age window; remove the
  entries once they age past it.
