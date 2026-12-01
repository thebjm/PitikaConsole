# Security

PitikaConsole holds credentials for, and opens sessions to, machines on your network. Treat the
server like a bastion host.

**Use it only for devices you own or are explicitly authorized to manage.**

## Rules and their status

| Rule                                                                                     | Status                                                                                                                                                                                                                                                                                                                                        |
| ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Default bind `127.0.0.1`; other addresses need an explicit opt-in                        | **Done (Phase 0)**: the server refuses to start on a non-loopback address unless `PITIKA_ALLOW_NON_LOOPBACK=true`                                                                                                                                                                                                                             |
| Only the HTTPS port is published, on `127.0.0.1` by default                              | **Done**: `deploy/docker-compose.yml` publishes only 8443 (single image); enforced by `tests/deploy/deploy.test.ts`                                                                                                                                                                                                                           |
| Remote engine reachable only from the server                                             | **Done**: the engine listens on `127.0.0.1:4822` inside the container (supervisor `-b 127.0.0.1`), no published port; tested in `tests/deploy`                                                                                                                                                                                                |
| HTTPS everywhere                                                                         | **Done**: built-in HTTPS (`PITIKA_TLS=on` in the image; TLS 1.2+); self-signed or uploaded certificate; HSTS from the server in production. Dev mode is plain HTTP on 127.0.0.1 only                                                                                                                                                          |
| Strict CSP for the app, security headers                                                 | **Done (Phase 0)**: helmet; `default-src 'self'`, no `unsafe-inline`, `frame-ancestors 'none'`; tested                                                                                                                                                                                                                                        |
| WebSocket handshakes checked                                                             | **Done (Phase 0)**: Origin must match the host or `PITIKA_ALLOWED_ORIGINS`; 4 KiB frame cap                                                                                                                                                                                                                                                   |
| Secrets never written to logs                                                            | **Done (Phase 0)**: pino redaction of auth/cookie headers and secret-named fields; query strings stripped from request logs; tested                                                                                                                                                                                                           |
| Server container hardening                                                               | **Done (Phase 0)**: non-root user, read-only root FS, all capabilities dropped, `no-new-privileges`                                                                                                                                                                                                                                           |
| Pinned dependencies, audit and image scan in CI                                          | **Done (Phase 0)**: exact versions + lockfile, `pnpm audit --audit-level=high`, Trivy; actions pinned by SHA                                                                                                                                                                                                                                  |
| Login, Argon2id, TOTP MFA, secure HTTP-only cookies, CSRF, rate-limited login, RBAC      | **Done (Phase 1)**: see "Phase 1 identity and vault" below; RBAC denials per role tested                                                                                                                                                                                                                                                      |
| Encrypted vault (Argon2id KEK, XChaCha20-Poly1305), unlock after restart, idle auto-lock | **Done (Phase 1)**: locked at start, admin unlocks, key zeroed on lock / 15 min idle; tamper + wrong-password tests                                                                                                                                                                                                                           |
| Credential secrets are write-only through the API                                        | **Done (Phase 1)**: `GET /credentials` returns metadata + `hasPassphrase` only; export and audit never contain secrets; tested                                                                                                                                                                                                                |
| Control WebSocket needs a signed-in session                                              | **Done (Phase 1)**: single-use 30 s ticket from `POST /ws/ticket`; sockets closed (4401) on logout/disable/role change; tested                                                                                                                                                                                                                |
| Append-only audit log                                                                    | **Done (Phase 1)**: no update/delete routes; SQLite triggers reject `UPDATE`/`DELETE` on `audit_log`; tested                                                                                                                                                                                                                                  |
| Raw credentials never reach the frontend; protocol parameters built server-side          | **Done for SSH (Phase 2)**: secrets decrypted only at tunnel attach, never in responses/WS/logs/audit; tested. remote engine (Phase 3) too                                                                                                                                                                                                    |
| WebSocket tunnels need an authenticated, short-lived, single-use token                   | **Done for SSH (Phase 2)**: 30 s single-use token (hash stored), Origin check, closed (4401) on sign-out; tested. remote engine (Phase 3) too                                                                                                                                                                                                 |
| SSH host keys verified                                                                   | **Done (Phase 2)**: trust on first use with a browser prompt, stored per `host:port`, mismatch refused before auth; tested                                                                                                                                                                                                                    |
| Viewers cannot open sessions; SFTP writes and sessions audited                           | **Done (Phase 2)**: operator+ for sessions/SFTP, owner-only SFTP; `session.*`, `hostkey.*`, `sftp.*` audit entries; tested                                                                                                                                                                                                                    |
| Reverse proxy serves only URLs saved in the inventory (no open proxy / SSRF)             | **Done (Phase 4)**: origin fixed to the saved URL, path tricks rejected, cross-origin redirects not followed; opaque-origin sandbox; tested                                                                                                                                                                                                   |
| Every service action confirmed, role-checked and audited                                 | **Done (Phase 5)**: `confirm: true` + in-app dialog, operator role, `service.*` audit rows without output; fixed command templates + name allowlist                                                                                                                                                                                           |
| sudo passwords for service actions never stored or leaked                                | **Done (Phase 5)**: typed password sent once in the request body, piped to `sudo -S` only after sudo's marker prompt, one attempt, never in command line / env / WS URL / audit / logs (redacted key), buffer wiped after use; optional "use the SSH credential's password" read server-side from the vault (see PHASE_5.md "sudo passwords") |

## Phase 1 identity and vault

**Accounts and sessions**

- Passwords: Argon2id (`@node-rs/argon2`, 46 MiB, t=2, p=1, from the OWASP recommendations).
  Strength check on every new password, shared by server and UI: at least 12 characters, three
  character classes unless 16+ characters, at least 5 distinct characters, not containing the
  username, not on a small common-password list. Unknown usernames still run a dummy hash, so timing does not reveal
  which usernames exist.
- Lockout: 5 wrong passwords lock the account for 15 minutes (`423 account_locked`). On top of
  that, `@fastify/rate-limit` allows `PITIKA_LOGIN_RATE_LIMIT_PER_MINUTE` (default 10) requests
  per minute per client IP to setup, login, MFA, MFA-verify and vault-unlock (`429`). The limiter
  is in memory, so it resets on restart.
- TOTP: RFC 6238 (SHA-1, 6 digits, 30 s, ±1 step), each step accepted once (replay-protected).
  5 wrong codes end the half-signed-in session. Enrolment shows an otpauth URI and a QR code
  (SVG rendered server-side) and must be confirmed with a valid code.
- MFA policy: set by the superuser in Settings → **Two-factor authentication** (Required for
  everyone / Optional for everyone / Off for everyone / Custom with per-role, per-group and
  per-user rules; table
  `mfa_policy` + `mfa_user_rules` + `mfa_group_rules`, migration `0010`). Whoever the policy
  requires must enrol — until they do, their session can only enrol, view itself or log out.
  Anyone who has an authenticator is asked for it unless the policy is **Off** for them; Off skips
  the code prompt but keeps the authenticator (audited as `mfa: "skipped_by_policy"`). Until a policy is saved the starting
  default applies: **every user** must enrol when the server binds to a non-loopback address or
  `PITIKA_REQUIRE_MFA_FOR_ALL=true`, otherwise **admins** must. Every policy change
  (`settings.mfa_policy.update`, with before/after) and every user turning 2FA on (`mfa.enroll`)
  or off (`mfa.disable`, needs the sign-in password — the directory password for AD/LDAP users —
  plus a current code or recovery code) is audited.
- Sessions: random 256-bit token in an HTTP-only, `SameSite=Strict`, `Path=/` cookie;
  `Secure` with the `__Host-` prefix when `PITIKA_COOKIE_SECURE` is on (default: on when
  `NODE_ENV=production`). Only the token's SHA-256 is stored. Absolute lifetime 12 h, idle
  timeout 2 h (both configurable). Logout, disabling a user, changing their role or password, or
  resetting their MFA revokes their sessions and closes their WebSockets.
- CSRF: every `POST/PATCH/PUT/DELETE` under `/api/v1` with a session must carry the session's
  `x-csrf-token` header (constant-time compare), and any request that has an `Origin` header must
  match the host or `PITIKA_ALLOWED_ORIGINS`. `text/plain` bodies are refused (415), so simple
  cross-site form posts cannot reach JSON routes.
- RBAC: viewer (read inventory and status), operator (+ change inventory and credentials), admin
  (+ users, vault unlock/lock, audit, export). Denials return 403 and are audited as
  `access.denied`. The last enabled admin cannot be disabled or demoted; nobody can disable or
  demote themselves.

**Vault**

- Setup stores an Argon2id salt and parameters (64 MiB, t=3, p=1) plus a verification blob in
  `vault_meta`. The master password must pass the strength check and differ from the admin
  login password.
- The derived 32-byte key lives only in a libsodium buffer in memory. The vault is **locked
  after every start**; an admin unlocks it (`POST /vault/unlock`, rate-limited, audited). Lock,
  idle timeout (`PITIKA_VAULT_IDLE_MINUTES`, default 15, reset by vault use) and shutdown call
  `sodium_memzero` on the key.
- Credential secrets and passphrases: XChaCha20-Poly1305 with a fresh 24-byte nonce, the
  record id and column bound as associated data (a blob copied to another row fails to decrypt).
  Writing a secret while locked returns `423 vault_locked`; editing label/username does not need
  the vault.
- TOTP secrets are sealed the same way but with `auth.key` (random, 0600, in the data dir),
  because MFA must work while the vault is locked. See ARCHITECTURE.md §5.
- **There is no recovery for a lost master password.** Back up `pitikaconsole.db` and `auth.key`
  together; either one alone is not enough to restore logins with MFA.

**Exposure**

- Keep the default loopback binding. If you bind to a LAN address
  (`PITIKA_ALLOW_NON_LOOPBACK=true`), MFA becomes mandatory for every user automatically; turn on
  the built-in HTTPS (`PITIKA_TLS=on`, the image default) or put a TLS proxy in front so cookies
  are `Secure`.

## Phase 2 SSH and SFTP

- **Who:** operators and admins open sessions; viewers cannot (a shell is a write capability).
  Only the session owner can use its SFTP channel. Admins can list and end anyone's session and
  are the only ones who can forget a trusted host key.
- **Secrets:** the vault must be unlocked to open a session (423 otherwise). The server reads
  the password or private key when the WebSocket attaches, hands it to `ssh2` and drops it.
  Locking the vault stops new sessions; running ones continue until closed.
- **Host keys:** the first connection to a `host:port` pauses and shows the SHA-256
  fingerprint in the browser; nothing is stored until the user trusts it. Afterwards a
  different key (or key type) is refused before any credential is sent, and the error shows
  both fingerprints. Forgetting a key (admin) is audited. Jump hosts are verified the same way.
- **Audit, not recording:** session open/close (duration, byte counts), terminations, host key
  decisions and every SFTP upload/download/mkdir/rename/delete are logged with paths. Keystrokes,
  terminal output and commands are never logged.
- **Limits:** per-user session cap, connect and prompt timeouts, upload/download size caps
  (enforced while streaming), 64 KiB WebSocket frames, backpressure on slow browsers.
- **SFTP paths:** control characters refused, POSIX-normalised, `/` cannot be deleted, delete
  needs `confirm: true`; the remote account's own permissions apply (no chroot).
- **CSP:** unchanged (`style-src 'self'`); xterm's runtime CSS is applied through a
  constructable stylesheet instead of `unsafe-inline`.

## Reporting a problem

Open a private security advisory on the GitHub repository rather than a public issue.

## Phase 3 remote engine tunnel

- remote engine parameters are built only by the server from an allowlist per protocol
  (`apps/server/src/remote/params.ts`); every other remote engine argument is sent empty. Recording,
  typescript, SFTP, gateway, Wake-on-LAN, printing and `initial-program` are never set. The RDP
  drive path is always `<PITIKA_ENGINE_DRIVE_ROOT>/pitika-<session id>`; the root is validated
  at start-up (absolute, no `..`, no control characters).
- The saved password only appears in the `connect` instruction to remote engine; it is never sent to
  the browser, logged or audited. Login prompts answered in the tab (`argv`) are forwarded and
  not stored.
- The browser cannot drive remote engine directly: after the handshake only input, size, clipboard (if
  enabled), file streams into the session drive (with a size limit, if enabled) and `argv` for
  username/password/domain are forwarded. Another `select`/`connect`, `put` or `get` is dropped.
- "Ignore the server certificate" is a per-connection opt-in with a warning in the form; the
  default verifies the certificate.
- Same token, Origin, role, vault and limit rules as SSH; sign-out, user disable, role change and
  admin end close the remote engine connection. Audit records open/close/terminate and file transfers,
  never keystrokes or clipboard contents.
- CSP: `img-src` allows `blob:` for the browser remote client image decoding; scripts stay `'self'`.

## Phase 6 UI polish (part A)

- **Preferences** (`/api/v1/me/preferences`): every signed-in role reads and writes only its own
  document; strict zod schema (unknown keys → 400), 64 KiB body limit, saved layout ≤ 48 KiB.
  It holds UI state only. Saved tabs keep panel ids, titles and whitelisted params
  (`connectionId`, `deviceId`, `protocol`, `kind`, `label`); session ids, tickets and form
  drafts are dropped by `apps/web/src/lib/tabRestore.ts` before saving and again before loading.
- **Restored tabs never connect on their own.** Terminal, remote, web and services tabs come
  back as "Reconnect" placeholders; the click goes through the normal role checks, ticket and
  vault rules. SFTP tabs (bound to a live session) are dropped. A deleted connection shows
  "no longer exists".
- **Command palette** uses the same rules as the menus and the connect chooser (shared
  `connectionBlockReason`); the server still enforces every role check.
- **Service worker** (`apps/web/sw/sw.js`, production builds only, same origin): precaches only
  `index.html`, hashed `/assets/*`, brand icons, the manifest and favicon. It never handles
  `/api/*`, `/proxy/*`, `/sw.js`, non-GET or cross-origin requests, and frame navigations (web
  tabs) always go to the network; WebSockets never pass through service workers. Only `200`
  same-origin responses are cached. New versions wait for the user's "Reload".
  `/sw.js`, `index.html` and other unhashed files are served `Cache-Control: no-cache`; hashed
  assets are `immutable`.
- **CSP unchanged**: `worker-src 'self'` and `manifest-src 'self'` were already set; accent
  presets are plain CSS (no inline styles), swatches and the terminal preview are inline SVG.
- **Installing needs a secure context**: HTTPS (built-in) or `http://localhost`. A LAN IP over plain
  HTTP can use the app but can't install it or register the worker — keep it that way rather
  than weakening TLS.

## Phase 6 discovery, importers, recording (part B)

- **Discovery** (admins and operators): IPv4 TCP connect checks only, no ICMP, raw sockets or
  root. At most 1024 addresses per scan. Private ranges only (10/8, 172.16/12, 192.168/16,
  100.64/10, 169.254/16, 127/8) unless an admin enables public ranges (audited
  `settings.update`). Concurrency, timeout and connects-per-second are capped. Each user runs one
  scan at a time and the server two; starting scans is rate-limited. Banner and title reads never
  follow redirects, read at most 64 KiB and time out after 2 s. TLS certificates are not checked
  for the title hint only; nothing is sent besides a plain `GET /`. Start and finish are
  audited.
- **Importers**: parsing happens on the server. Files are at most 4 MB of text, 500 devices per
  commit. The XML reader rejects `DOCTYPE` and `ENTITY` declarations (no XXE or entity
  expansion). **No password is ever imported**: password fields are only counted, and imports
  never create credentials. An existing credential is attached only when the user picks it, or
  when exactly one credential has the file's username. The `record` option and connection-id
  references are stripped from imported options. CSV export escapes cells that start with
  `= + - @` (formula injection).
- **Recording** is off unless an admin enables it (global mode or a per-connection option that
  only admins may set; others get 403 and an `access.denied` audit). Users see a REC badge while
  recording.
  - SSH recordings hold terminal output only. **Keystrokes are never written**, because they
    include passwords typed at prompts. remote engine is never sent `recording-include-keys`.
  - Files are named `<uuid>.cast` or `<uuid>.remote` by the server; no path comes from a request.
    SSH files are written 0600.
  - Listing and playback: admins see everything, operators their own, viewers nothing. Another
    user's recording answers 404 to operators. Each file download is audited (`recording.view`).
    Delete is admin-only and audited.
  - Retention (default 30 days) and per-file and total size caps limit what is kept.
  - Recordings are not encrypted at rest. Protect `PITIKA_RECORDING_DIR` and the remote engine shared
    folder like the database.
- **Recording storage** (admins only; every route below answers 403 to operators and viewers):
  - Settings → `recordings.storage` holds only the location: a folder path, an inventory SSH
    connection id plus a folder, or an SMB host/share/folder plus a **credential id**. No
    password is stored in the settings or sent to the browser; logins come from the vault when
    a file is moved, so moves wait (without using up retries) while the vault is locked.
  - Paths are validated on both sides: local folders must be absolute with no `.`/`..`,
    control characters, quotes or `;`. SMB host, share and folder use strict character sets.
    File names are always the server's `<uuid>.cast|.remote`.
  - **Folder browser** (`POST /recording-storage/browse`) lists folder names only (no files, no
    dotfiles, at most 500) and is admin-only and read-only. **Create folder** is `mkdir -p` with
    mode 0700, audited `recording.storage.mkdir`. PitikaConsole never uses sudo; a permission
    error names the user the server runs as.
  - **SFTP** reuses the Phase 2/5 host-key rules: an unknown key is shown with its SHA256
    fingerprint and is trusted only when the admin confirms that exact fingerprint
    (`hostkey.trust` and `recording.storage.trust` audited). A changed key is refused.
  - **SMB** runs Samba's `smbclient` (no JS SMB library) with an argument array, never a shell.
    The username, password and domain go in a temporary auth file (`-A`), mode 0600, inside a
    private 0700 `mkdtemp` folder that is deleted as soon as smbclient exits, so the password is
    never in argv, the environment or logs. smbclient gets a minimal environment (PATH,
    HOME=the temp folder, LANG=C) and a timeout (`PITIKA_STORAGE_TIMEOUT_SECONDS`). Values in
    smbclient's `-c` commands are quoted, and quotes, `;` and line breaks are refused.
    **SMB3 with encryption is required by default** (`-m SMB3` plus
    `--client-protection=encrypt`, or `-e` on older Samba). Turning encryption off for an old
    NAS is a visible, audited setting; recordings then cross the network unencrypted.
  - Moves: upload to `<name>.part`, check the size, rename, then delete the staging copy. A
    failed target keeps the file in staging (it still plays); failures are retried with backoff
    and audited (`recording.transfer`), and admins can retry (`recording.transfer.retry`).
  - Deleting a recording (by hand or by retention) also deletes it at the target. If the remote
    delete fails, the row is kept so nothing is orphaned silently.

## Docker image and Compose deployment

See [DOCKER_IMAGE.md](DOCKER_IMAGE.md) and [DEPLOY.md](DEPLOY.md) for the steps. Security-relevant
choices:

- **Only the HTTPS port is published**, bound to `127.0.0.1` in Compose unless
  `PITIKA_BIND_ADDRESS` is changed in `deploy/.env`. With plain `docker run -p 8443:8443` it is
  reachable from the LAN: that is the point, and a fresh install then requires 2FA for everyone.
- **2FA for every account by default.** The server listens on `0.0.0.0` inside the container, so
  the starting 2FA policy is "required for everyone" in every mode. The superuser can relax it in
  Settings → Two-factor authentication; when the server is LAN-exposed the page then warns that
  accounts without 2FA can be signed into with only a password from the network.
- **One container, two processes.** tini is PID 1; a small Node supervisor starts the remote engine
  (bound to `127.0.0.1` only, with a minimal environment that carries none of the server's settings)
  and the server, and restarts either on a crash with backoff. Both run as uid 1000 (`node`), never
  root. The engine runs with its own copy of the exact libraries from the official upstream image
  (see the Dockerfile header), so a library mismatch fails the build rather than the session.
- **Compose hardening:** read-only root FS, `cap_drop: ALL`, `no-new-privileges`. Writable places
  are `/data`, the recordings volume, the optional `/archive` bind mount and tmpfs mounts (`/tmp`
  for RDP drives and the font cache, Samba's lock/cache/state folders for `smbclient`).
- **`init` helper:** the only container that starts as root. It has no network, a read-only root FS
  and only `CHOWN`/`FOWNER`; it sets owner/mode on the volume roots (and on the archive folder only
  if Docker created it as root), never on files inside, then exits.
- **Build context:** `.dockerignore` excludes `data` folders, `.env`, `*.key`, SQLite side files and
  recordings anywhere in the tree, and the build deletes `data/` and `recordings/` from the deployed
  package, so a dev database or `auth.key` can never end up in the image.
- **Backups** (`deploy/scripts/backup.sh`) hold the database and `auth.key` together and are written
  with mode 600 in a mode-700 folder. They are still protected by the vault master password for
  saved credentials, but treat them as secret.

## Settings: vault auto-lock, AD/LDAP, HTTPS certificate, audit export

Details and admin steps: [SETTINGS.md](SETTINGS.md).

- **What `auth.key` protects now.** `auth.key` (32 random bytes in `PITIKA_DATA_DIR`, mode 600)
  already sealed TOTP secrets. It now also seals the **LDAP bind password**
  (context `ldap:bind-password`) and the **HTTPS private key** (context `tls:certificate`), with
  XChaCha20-Poly1305 and a per-purpose context so one sealed value can't be swapped for another.
  These are not in the vault on purpose: the vault is locked after every restart and after the
  idle timeout, and sign-in and HTTPS must work while it is locked. The vault master password still
  protects every device credential. Back up `pitikaconsole.db` and `auth.key` together and keep
  both private: whoever has both can read the bind password and the certificate key.
- **Write-only secrets.** The bind password, private keys and `.pfx` passwords are never returned
  by the API or written to logs or the audit log (only "changed" is recorded).
- **Vault auto-lock** (Settings, admins): 1 minute … 7 days, or never; applies at once; every change
  is audited (`settings.update`). "Never" keeps the vault key in memory until someone locks it or
  the server stops; pick it only on a host you trust.
- **AD / LDAP**: passwords go only over LDAPS or StartTLS; plain `ldap://` is allowed for labs but
  the Settings page warns. The server certificate is verified unless an admin turns that off (an
  extra CA can be pasted). Typed usernames are escaped per RFC 4515 before going into the filter.
  Directory users are refused if disabled in AD (`userAccountControl` bit 2, or bind errors 533 /
  775). A directory entry can never take over an existing local username; local accounts never
  ask the directory. The role is re-read at every sign-in; a changed role revokes the user's other
  sessions. Login rate limits, lockout and 2FA rules are the same as for local accounts. The
  "last local admin" can't be demoted or disabled, so a broken directory can't lock everyone out.
- **HTTPS certificate**: uploads must contain a private key that matches the certificate
  (checked before anything is saved); the self-signed certificate is EC P-256, 825 days, and is
  renewed automatically 30 days before expiry or when `PITIKA_TLS_SAN` changes. The download
  button only ever serves the public certificate.
- **Audit export** (admins): all rows that match the filters, streamed (capped at 100,000;
  XLSX 50,000). CSV and XLSX cells starting with `= + - @`, tab or CR get a leading `'` so a
  spreadsheet never runs them as formulas. Each export is itself audited (`audit.export`).

## Users, per-user vault access, recovery and device allocation

Full description and upgrade steps: [USERS_AND_ACCESS.md](USERS_AND_ACCESS.md).

- **Per-user vault keys.** One random 32-byte data key, stored only wrapped per user
  (`vault_user_keys`): XChaCha20-Poly1305 under an Argon2id KEK (64 MiB, t=3, p=1, per-user salt)
  from that user's own master password, user id as associated data. Unlock is per browser
  session; keys live in libsodium buffers keyed by session and are zeroed on lock, sign-out,
  idle timeout, role/password/2FA change, disable and shutdown. Each request handler runs with its
  own session's key only (`vault/scope.ts`), so one person's unlock never unlocks anyone else.
  Changing a master password rewraps only that user's copy. This replaces the Phase 1 rule
  "an admin unlocks the vault for everyone".
- **Granting and resetting.** First grant: an admin with an unlocked session or the superuser
  (it needs the plain data key to wrap a copy); the temporary master password (high-entropy,
  random) is shown once and must be replaced at the first unlock. Reset or removal of existing
  access: superuser only; the superuser's own access cannot be reset by others. Upgraded installs
  keep the old derived key as the data key; admins can claim it once with the old shared password
  until it is retired. There is still **no recovery for a lost master password of the last
  person with access**, so keep the superuser's master password safe.
- **Sign in with / personal vaults / recovery key** ([SIGN_IN_AND_PERSONAL_VAULT.md](SIGN_IN_AND_PERSONAL_VAULT.md)).
  Personal vaults: a random 32-byte personal key per user, wrapped with an Argon2id KEK from the
  user's own master password (`personal_vaults`); entries in `personal_credentials` are sealed
  with it (user id and entry id as associated data) and only the owner's API calls can list them,
  without secrets. AD pass-through: the AD password from an LDAP sign-in is held only in process
  memory, sealed with a per-process random key, keyed by the session-token hash; wiped on
  sign-out, expiry and restart; never persisted, logged or audited. "Ask every time" logins live
  in memory for that connect only (12 h max, bound to the browser session). Recovery key: X25519
  key pair; the server stores only the public key and sealed boxes (escrows) of the shared data
  key and each personal key (`vault_recovery`, `personal_vaults.recovery_escrow`); the private
  key is shown once as `RK1-…` and never stored. Whoever holds it plus the database can decrypt
  personal vaults; the app never shows them to anyone but their owner. Resets, recovery-key
  creation/use and sign-in mode changes are audited without secrets.
- **Password policies.** Strong / Moderate / Weak / None, separately for sign-in and master
  passwords, enforced server-side (`checkPasswordPolicy` in `packages/shared`, the same code the
  UI uses for hints). Tightening sets a change-required flag at next sign-in/unlock; a sign-in
  password reset by an admin (or a new user's, when "must change" is ticked, the UI default) must
  be changed at next sign-in (`403 password_change_required` on
  every other route until then). AD/LDAP sign-in passwords are exempt. This replaces the fixed
  Phase 1 strength check.
- **Superuser.** Exactly one, an enabled local admin with an e-mail (sign-in by e-mail or
  username). Admins cannot demote, disable, reset or change the superuser, and once a superuser
  exists only they can create admins, change other admins or transfer the role (with password
  re-authentication).
- **Recovery codes.** 10 single-use codes, stored as HMAC-SHA-256 keyed with `auth.key`, shown
  once; regeneration and authenticator replacement need the password plus a current TOTP code or
  a recovery code. Sign-ins with a recovery code are audited (`login` with `recoveryCode: true`
  and the codes left), as are regeneration and admin resets.
- **E-mail reset (optional SMTP).** Offered only after a correct password (session in the MFA
  step). Random 256-bit token, only its SHA-256 stored, single use, 15-minute expiry, at most 3 per
  user per hour; the link only removes the authenticator and revokes all sessions (the password
  is still needed). SMTP password sealed with `auth.key`; built-in client with STARTTLS/TLS 1.2+,
  certificate verification on by default, CR/LF stripped from headers.
- **Forgot password (optional SMTP, local accounts).** Unauthenticated request by username or
  e-mail; the reply is always the same `204`, sent before the e-mail goes out, so neither the
  reply nor its timing reveals whether the account exists, is AD/LDAP, disabled or has no
  e-mail. Rate-limited per client address (the login limit) and at most 3 e-mails per account per
  hour. Random 256-bit token, only its SHA-256 stored, purpose-bound (`password_reset`, not
  usable for the authenticator reset and vice versa), single use, 30-minute expiry, older unused
  links revoked. The new password must meet the sign-in policy and differ from the current one
  (checked before the token is used up); success revokes every session, locks that user's vault
  sessions, closes their WebSockets and drops in-memory sign-in data. It never signs anyone in
  and does not touch the vault master password. AD/LDAP and disabled accounts get nothing.
- **Device allocation.** Operators and viewers only see devices granted to them or their user
  groups (device, device group recursive, or all). Enforced server-side on device/group lists,
  device and connection reads and writes, session creation (SSH, RDP/VNC/Telnet, web proxy),
  services, recordings, the status WebSocket and import ownership. Hidden objects return `404`
  and are audited as `access.denied`. Migration adds Everyone → All devices so upgrades change
  nothing until an admin removes it.
- **Never logged:** passwords, master passwords, temporary master passwords, recovery codes,
  reset tokens, SMTP password, data keys. Audit entries carry only ids and outcomes.

## Organisation branding

See [BRANDING.md](BRANDING.md).

- `GET /branding` and `GET /branding/logo` are deliberately public (the sign-in screen and tab
  icon need them); they expose only the organisation name, the logo and the server version.
- Changes are superuser-only (`403 superuser_required`, audited `access.denied` for anyone else),
  CSRF/Origin-checked like every write, and audited without the image bytes.
- Logos are raster only (PNG / JPEG / WebP) checked by magic bytes against the declared type,
  ≤ 1 MB, ≤ 4096 × 4096 px from the header. SVG is refused (scripts, external references). The
  file is served with its checked type, `X-Content-Type-Options: nosniff` and
  `Content-Security-Policy: default-src 'none'; sandbox`, from the app's own origin, so the app's
  `img-src 'self'` CSP is unchanged.
- The copyright footer and About text are constants in the code; no setting changes them.

## WinRM (Windows services over WS-Management)

- **Own client, no new dependency.** `apps/server/src/winrm` implements WS-Management SOAP, NTLMv2
  (MD4 and RC4 written in JS because Node's OpenSSL 3 disables them) and HTTP Basic. Kerberos is
  not supported. The NTLM code is checked against the MS-NLMP 4.2.4 test vectors.
- **No clear-text passwords or bodies.** HTTPS (5986) is the default and verifies the listener
  certificate (system CAs, or the pasted listener/CA certificate); "Ignore certificate errors" is
  an explicit per-connection choice. Plain HTTP (5985) is allowed only with NTLM, and every body is
  sealed (encrypted + signed) with the NTLM session key; a session that cannot seal, an unsealed
  reply or a reply whose signature fails is refused. Basic over HTTP is refused by the schema and
  again by the client.
- **Channel binding** (tls-server-end-point) and the NTLM MIC are sent over HTTPS, so Windows
  "Extended Protection" can stay on.
- **Credentials** come from the vault (password credentials only), are read per request on the
  server and never reach the browser, the logs or the audit log. The vault must be unlocked.
- **Fixed scripts only.** The server runs fixed PowerShell scripts (`-EncodedCommand`) in a WinRS
  shell. Service names are allow-listed (`isValidServiceName`) and single-quoted; the browser never
  sends script text. Each shell is deleted after use (Signal terminate + Delete), also when a log
  stream is closed.
- **Same rules as the SSH panel:** viewers can list and read status only; actions, logs and the
  Test button need operator or admin; device-access allocation applies; actions and log opens are
  audited (`service.*`, protocol `winrm`); Test is audited as `service.test`.
- **Tested only against an in-process fake WinRM server**, not real Windows, at the time of
  writing.

## Vulnerability scans (Nuclei)

See [VULN_SCAN.md](VULN_SCAN.md).

- Admins and operators only; viewers get 403. Devices are only scannable by users with access to
  them (`assertDeviceAccess`, hidden devices return 404). Every start needs `authorised: true`
  (the "I own or am authorised to test" tick), which is recorded in the `vulnscan.scan` audit
  entry.
- Targets: IPv4 only; names are resolved on the server and every resulting address must be
  private unless an admin enabled public ranges for discovery. `0.0.0.0` and 224.0.0.0 and above (multicast, reserved, broadcast)
  are refused. At most 64 targets × 32 ports. One scan per user, two per server, starts
  rate-limited.
- Intrusive, DoS, fuzzing and brute-force templates are always excluded unless an admin allows
  them (audited `vulnscan.settings`) and the scan opts in.
- The engine runs as the server's unprivileged user, spawned with an argument array (no shell),
  a minimal environment of its own (`HOME` in the work folder, no inherited variables but
  `PATH`), unsigned templates disabled, interactsh/out-of-band, update checks, template downloads
  and redirects off, raw requests/responses omitted. Per-request timeout, host error cap, a
  per-scan time limit enforced by the engine and a server backstop; SIGTERM then SIGKILL on cancel
  and on shutdown.
- Findings are parsed as JSON lines with length caps; at most 5000 per scan. The HTML report is
  fully escaped, has its own `default-src 'none'` CSP and is served as an attachment with
  `Content-Security-Policy: sandbox`. CSV export neutralises formula cells.
- Template updates are admin-only. Online updates are off by default and only fetch from
  GitHub (`api.github.com` for the release name, `codeload.github.com` for the archive). Uploaded
  or downloaded archives are listed before unpacking: plain files and folders only, no absolute
  paths or `..`, ≤ 1 GB, ≤ 200 000 entries; unpacked without owners and checked again.
- No vault secret is ever passed to the engine; audit entries hold ids, targets and options only.
