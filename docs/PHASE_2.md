# Phase 2: SSH tabs and SFTP

## What was built

**Terminal sub-tab** (`apps/web/src/features/ssh/TerminalPanel.tsx`)

- xterm.js 6 with the fit, search and web-links addons in a dockview sub-tab. Open it by
  clicking the device in the sidebar and picking the SSH entry (several tabs per connection are
  fine). See "Connect chooser" below.
- Resize follows the panel (ResizeObserver → fit → `resize` message → `window-change`).
- Copy/paste: toolbar buttons and **Ctrl+Shift+C / Ctrl+Shift+V** (through the platform
  clipboard layer, so a native shell can replace it); plain Ctrl+V and right-click paste work
  too. Big pastes are split into frames below the server's limit. **Ctrl+Shift+F** or Find
  searches the scrollback.
- **Reconnect** after any close; an unexpected drop (no reason from the server, the tab was
  connected before) reconnects automatically with backoff (1, 2, 4, 8, 16 s, 5 tries). Host-key
  problems, wrong passwords and sign-out never auto-reconnect. A reconnect is a new SSH session
  (the remote shell does not survive).
- First connection to a host shows its fingerprint (and the command to check it on the device)
  and asks **Trust and connect** / **Reject**. A changed key shows a red banner with the trusted
  and the offered fingerprints.
- **Files** opens the SFTP browser for that session. The status bar counts open SSH tabs.

**Tunnel** (`apps/server/src/ssh/`)

- `POST /api/v1/sessions { connectionId }` checks the role, the connection (SSH, has a
  credential with a username, jump host valid) and the vault (423 when locked), then returns a
  single-use token (30 s, only its SHA-256 is kept).
- `WS /api/v1/tunnels/ssh?token=…&cols=&rows=` consumes the token before the upgrade (reuse →
  401), checks Origin like the control channel, then the server reads the secret from the vault,
  connects with `ssh2` and opens a PTY shell. Binary frames are terminal bytes, text frames are
  JSON control messages (see [PROTOCOLS.md](PROTOCOLS.md)). Backpressure pauses the SSH stream
  above 1 MiB of unsent WebSocket data.
- Password and private-key auth (OpenSSH/PEM keys, with passphrase); keyboard-interactive
  prompts are answered with the saved password (many Linux servers only offer that).
- **Jump host (ProxyJump):** `options.jumpHost` on an SSH connection is either
  `{ "connectionId": "<another SSH connection>" }` (picked in the device form) or inline
  `{ "host", "port", "username"?, "credentialId"? }` (Advanced options JSON). The server connects
  to the jump host, opens `direct-tcpip` (`forwardOut`) to the target and runs the second SSH
  handshake through it. Both host keys are verified. One hop only.
- Session lifetime: the tunnel closes (code 4401) when the browser session ends (logout, user
  disabled, role change, expiry: checked every minute). Typing keeps the browser session from
  idling out (the 12 h absolute limit stays). Closing the tab, the shell exiting or `DELETE
/sessions/:id` ends the SSH connection.
- Limits: `PITIKA_SSH_MAX_SESSIONS_PER_USER` (10, 429 above), `PITIKA_SSH_CONNECT_TIMEOUT_SECONDS`
  (20 per hop), `PITIKA_SSH_HOSTKEY_PROMPT_SECONDS` (120 to answer the prompt).

**Host keys** (`ssh_host_keys` table, migration `0002_ssh_host_keys`)

- Trust on first use, one key per `host:port` (like `known_hosts`), with the device id for
  reference. Fingerprints use the OpenSSH `SHA256:` format, so they match `ssh-keygen -lf`.
- A different key or key type is refused before authentication (no password is sent) with a
  `hostkey_mismatch` error; the attempt is audited.
- **Sessions & host keys** (user menu, operator+): active sessions (admins see everyone's, can
  end any) and trusted keys. Only an admin can **Forget** a key, which is how a legitimately
  changed key is re-trusted.

**SFTP browser** (`apps/web/src/features/ssh/SftpPanel.tsx`, `/api/v1/sftp/:sessionId/…`)

- Runs over the session's SSH connection (opened on first use). Starts in the remote home
  (`~` works in paths), breadcrumbs, Up/Home/Refresh, go to path, folders first, up to 5000
  entries per folder.
- Upload (several files, streamed, refuses to overwrite unless you confirm, partial file removed
  on failure), download (streamed, `Content-Disposition`, no-store), new folder, rename (refuses
  to overwrite), delete (confirm in the UI **and** `confirm: true` in the API; folders must be
  empty).
- Limits `PITIKA_SFTP_MAX_UPLOAD_MB` (200) and `PITIKA_SFTP_MAX_DOWNLOAD_MB` (2048), enforced on
  the server (Content-Length and while streaming, 413) and shown in the UI.
- Paths: control characters refused, normalised with POSIX rules, `/` cannot be deleted. There
  is no chroot: the remote account's own permissions decide what is allowed.
- Only the user who opened the session can use its SFTP channel (others get 404, admins
  included: they can end the session instead).

**Device form:** SSH connections get a **Jump host (ProxyJump)** picker listing SSH connections
of other devices.

## Connect chooser and device settings (UX follow-up)

Requested after the first nmsserver test: clicking a device should ask which connection to use,
and editing should live on its own page.

- **Click (or Enter, or right-click) a device** in the sidebar: a menu under the row lists every
  connection configured on that device: protocol, port (or the URL for web), credential label
  (never a secret) and "via jump host". It is shown even when there is only one connection.
- **SSH** opens a terminal sub-tab straight away (host-key prompt as before). RDP/VNC/Telnet
  ("Coming in Phase 3"), web ("Phase 4") and Windows services/Docker ("Phase 5") are listed but
  disabled. An SSH connection without a credential is disabled with a hint to pick one.
- **Edit device…** at the bottom of the menu, or the pencil that appears on hover/focus at the
  end of the row, opens the device settings tab, titled `Edit · <name>` (panel id
  `device:<id>`, separate from `terminal:…` session tabs). That is the existing form: name,
  host, group, OS, tags, notes and any number of connections (SSH, RDP, web… on one device).
- No connections yet: the menu says so and offers **Add connection…**, which opens the settings
  tab.
- Keyboard: arrows/Home/End move inside the menu, Enter picks, Esc closes and returns focus to the
  row, Tab or a click outside closes.
- RBAC: viewers see the menu but session entries are disabled ("Viewers can't open sessions") and
  the last entry is **View details…** (read-only form, as before). The credential list is only
  fetched for operators and admins.
- The settings tab keeps small secondary **Open SSH** buttons as a shortcut; the sidebar menu is
  the main way to connect.

## Devices page (UX follow-up)

Requested next: keep the sidebar as it is, and add a separate page listing all devices.

- **User menu → Devices** (every role) opens a `Devices` sub-tab (panel id `devices`).
- One table of all devices: status dot, name (★ for favorites), host, group path, OS type,
  connection badges (`SSH:22`, `RDP:3389`, `Web` with the URL as tooltip), credential labels
  (operators/admins; viewers see only "N saved", and the credential list is never fetched for
  them) and tags. A counter shows "shown of total".
- Search (name, host, tag, notes) and filters for group (incl. "No group"), protocol, OS type
  and status. Name, host, group and status columns sort; click again to reverse.
- **Clicking a row opens its `Edit · <name>` settings tab** (on this page, click = manage; in the
  sidebar, click = connect). Enter on a focused row does the same.
- Per-row actions: **Connect** (the same connect menu as the sidebar: SSH works, later
  protocols are disabled with their phase), **Edit** / **View**, **Duplicate** (creates
  "<name> (copy)" with the same fields and connections via `POST /devices`, then opens it) and
  **Delete** (in-app confirm dialog; also closes that device's open settings tab; saved
  credentials are kept).
- **Groups** strip above the table: add (with parent), rename and delete (must be empty) through
  in-app dialogs, using the existing group endpoints.
- **Add device** in the page header and in the empty state.
- Write actions are shown to operators and admins only, matching the server's existing inventory
  rules; no server changes were needed (`DELETE /devices/:id` already existed, with RBAC and audit).
- Not built: bulk select / bulk actions.

## Decisions

| Topic           | Decision                                                                                                                                                                                                                                                     |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| RBAC            | Opening sessions and SFTP need **operator** (as in the ARCHITECTURE API table). Viewers see inventory and status only: a shell is a write capability. Admins list/end all sessions and are the only ones who forget host keys.                               |
| Secrets         | Decrypted on the server only at WebSocket attach time, passed to `ssh2` and dropped. Never in API responses, WebSocket messages, logs or audit. Locking the vault blocks new sessions; open sessions keep running.                                           |
| Host key policy | TOFU per `host:port` with an explicit browser prompt (no silent accept); mismatch is a hard stop; forgetting a key is admin-only and audited.                                                                                                                |
| Audit           | `session.open` (success/failure with the reason), `session.close` (duration, bytes in/out, reason), `session.terminate`, `hostkey.trust/reject/mismatch/delete`, `sftp.upload/download/mkdir/rename/delete`. No keystrokes, output or commands are recorded. |
| CSP             | Kept strict (`style-src 'self'`). xterm writes its CSS into `<style>` elements; `cspStyleBridge.ts` copies that CSS into a constructable stylesheet (`document.adoptedStyleSheets`), which CSP does not block.                                               |
| Dependencies    | `ssh2` 1.17.0 (server), `@xterm/xterm` 6.0.0, `@xterm/addon-fit` 0.11.0, `@xterm/addon-search` 0.16.0, `@xterm/addon-web-links` 0.12.0 (web); dev: `@types/ssh2` 1.15.6. All MIT, exact versions.                                                            |
| Native builds   | `ssh2`'s optional `cpu-features` addon is not built (`allowBuilds: false`); ssh2 then uses Node's own crypto. No compiler or sudo needed.                                                                                                                    |
| Bind defaults   | Unchanged: `127.0.0.1:8080`.                                                                                                                                                                                                                                 |

## Testing on nmsserver

nmsserver itself is a fine SSH target: the PitikaConsole server runs on it, so the device host
is `127.0.0.1` (or `192.168.77.129`), port 22.

```bash
cd ~/projects/PitikaConsole
git fetch origin
git checkout phase-2-ssh
git pull
pnpm install --frozen-lockfile   # downloads ssh2 + xterm, no compiler needed
pnpm build:shared
pnpm --filter @pitikaconsole/server dev
```

Second terminal on nmsserver:

```bash
cd ~/projects/PitikaConsole/apps/web
pnpm exec vite --port 5174
```

On FOX-PC (Git Bash): `ssh -L 5174:localhost:5174 nmsadmin@192.168.77.129`, then open exactly
`http://localhost:5174`.

1. Sign in (password + code) and **unlock the vault** from the yellow banner (sessions need it).
2. User menu → Credentials → add `nmsadmin` with the account's password (or a private key).
3. Add a device: host `127.0.0.1`, protocol SSH, port 22, credential `nmsadmin`. Save.
4. Click the device in the sidebar and pick **SSH**. Compare the fingerprint with
   `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on nmsserver (use the file matching the
   key type shown), then **Trust and connect**.
5. Try: `top` and resize the browser window, Copy/Paste, Find, close the tab, open again (no
   prompt this time), **Files** → upload, download, new folder, rename, delete.
6. Jump host: add a second device (for example another LAN machine, or `127.0.0.1` again under
   another name) and pick the first device's SSH connection as its jump host.
7. User menu → Sessions & host keys; Audit log shows `session.open`, `session.close`, `sftp.*`.

The database migration `0002_ssh_host_keys` runs by itself on start. Nothing else is needed on
nmsserver. If `sshd` only allows keys, add a key credential instead of a password.

## Results (2026-11-28, Node 24.22.1, pnpm 12.23.0)

| Step                                | Result                                                                                                                                                                                                                                                                                                                    |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm install --frozen-lockfile`    | pass                                                                                                                                                                                                                                                                                                                      |
| `pnpm lint`                         | pass (ESLint strict type-checked, Prettier clean)                                                                                                                                                                                                                                                                         |
| `pnpm typecheck`                    | pass                                                                                                                                                                                                                                                                                                                      |
| `pnpm test`                         | pass: **151 tests in 22 files** (shared 28, server 84, web 30, deploy 9)                                                                                                                                                                                                                                                  |
| `pnpm build`                        | pass                                                                                                                                                                                                                                                                                                                      |
| `pnpm audit --audit-level=high`     | pass; same single moderate dev-only advisory as Phase 1 (esbuild via drizzle-kit)                                                                                                                                                                                                                                         |
| Built-server smoke test (temp data) | `node apps/server/dist/index.js` + in-process SSH server: setup → MFA → credential → device → `POST /sessions` (no secret in response) → WS: prompt → trust → ready → typed input echoed, PTY 90×25 → SFTP list + mkdir → audit shows `hostkey.trust`, `session.open`, `sftp.mkdir`, `session.close`; secret not in audit |
| Vite dev server                     | starts; terminal, SFTP and sessions modules and xterm CSS transform; StrictMode covered by tests (one session per tab)                                                                                                                                                                                                    |
| Docker Compose                      | **not run** (no Docker on the build machine)                                                                                                                                                                                                                                                                              |

Integration tests (`apps/server/src/ssh/ssh.integration.test.ts`) run the real app on a loopback
port against in-process `ssh2` servers: password and key auth, wrong password, TOFU prompt and
storage, second connect without prompt, rejected prompt, changed key refused before auth,
admin forget, jump host by reference and inline (forward recorded, both prompts), resize,
token reuse 401, foreign Origin 403, viewer 403, per-user limit 429, locked vault 423, logout
closes the tunnel with 4401, and every SFTP operation with limits (Content-Length and
streamed 413), overwrite rules, control characters, missing confirm and ownership.

## Known gaps

- **Not checked in a real browser here** (no browser on the build machine): please check the
  terminal look (fonts, colours), clipboard and resize on nmsserver.
- **24-bit (true-colour) cell colours** fall back to the default colour: xterm's DOM renderer
  sets them as inline `style` attributes, which the strict CSP blocks. 16/256-colour output
  (most tools) is unaffected. The browser console shows CSP reports for xterm's `<style>`
  elements; the bridge applies the same CSS, so they are harmless.
- **Saved snippets** (listed for Phase 2 in the API outline) are not built; moved to a later
  phase.
- No prompt for a password when a connection has no saved credential (one is required now).
- One jump hop only; no agent forwarding, port forwarding or X11.
- No recursive folder delete, no upload progress bar (status text only), no drag-and-drop
  upload, no SFTP-only tab without a terminal.
- Terminal font and theme settings are fixed.
- A reconnect starts a new shell (use `tmux`/`screen` on the device to keep work).
- No end-to-end browser tests (Playwright) yet; Docker Compose still not run.
