# Security

PitikaConsole holds credentials for, and opens sessions to, machines on your network. Treat the
server like a bastion host.

**Use it only for devices you own or are explicitly authorized to manage.**

## Rules and their status

| Rule                                                                                     | Status                                                                                                                              |
| ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Default bind `127.0.0.1`; other addresses need an explicit opt-in                        | **Done (Phase 0)**: the server refuses to start on a non-loopback address unless `PITIKA_ALLOW_NON_LOOPBACK=true`                   |
| Only Caddy is published, on `127.0.0.1` by default                                       | **Done (Phase 0)**: `deploy/docker-compose.yml`; enforced by `tests/deploy/deploy.test.ts`                                          |
| guacd reachable only on the internal Docker network                                      | **Done (Phase 0)**: guacd has no `ports:` and sits only on the `backend` network                                                    |
| HTTPS everywhere                                                                         | **Done (Phase 0)**: Caddy `tls internal`; HSTS from Caddy and from the server in production                                         |
| Strict CSP for the app, security headers                                                 | **Done (Phase 0)**: helmet; `default-src 'self'`, no `unsafe-inline`, `frame-ancestors 'none'`; tested                              |
| WebSocket handshakes checked                                                             | **Done (Phase 0)**: Origin must match the host or `PITIKA_ALLOWED_ORIGINS`; 4 KiB frame cap                                         |
| Secrets never written to logs                                                            | **Done (Phase 0)**: pino redaction of auth/cookie headers and secret-named fields; query strings stripped from request logs; tested |
| Server container hardening                                                               | **Done (Phase 0)**: non-root user, read-only root FS, all capabilities dropped, `no-new-privileges`                                 |
| Pinned dependencies, audit and image scan in CI                                          | **Done (Phase 0)**: exact versions + lockfile, `pnpm audit --audit-level=high`, Trivy; actions pinned by SHA                        |
| Login, Argon2id, TOTP MFA, secure HTTP-only cookies, CSRF, rate-limited login, RBAC      | Phase 1                                                                                                                             |
| Encrypted vault (Argon2id KEK, XChaCha20-Poly1305), unlock after restart, idle auto-lock | Phase 1                                                                                                                             |
| Raw credentials never reach the frontend; protocol parameters built server-side          | Phase 2–3 (design in ARCHITECTURE.md §4.3)                                                                                          |
| WebSocket tunnels need an authenticated, short-lived, single-use token                   | Phase 2–3                                                                                                                           |
| Reverse proxy serves only URLs saved in the inventory (no open proxy / SSRF)             | Phase 4                                                                                                                             |
| Every service action confirmed, role-checked and audited                                 | Phase 5                                                                                                                             |

## Until Phase 1 ships

Phase 0 has no login. Keep the default loopback bindings. Do not set `PITIKA_BIND_ADDRESS` to a
LAN address or `PITIKA_ALLOW_NON_LOOPBACK=true` outside the Compose network until
authentication and MFA exist.

## Reporting a problem

Open a private security advisory on the GitHub repository rather than a public issue.
