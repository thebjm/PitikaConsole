# Phase 5: Services (systemd, Windows, Docker) and the audit log viewer

## What was built

**Services sub-tab.** Each device gets a Services panel per source:

| Source                       | How it is reached                                                                   | What it lists                    |
| ---------------------------- | ----------------------------------------------------------------------------------- | -------------------------------- |
| SSH connection, Linux/other  | the same ssh2 path as SSH tabs (vault credential, host keys, jump host)             | systemd `*.service` units        |
| SSH connection, Windows      | PowerShell over OpenSSH Server (`powershell -NonInteractive -EncodedCommand …`)     | Windows services                 |
| Docker connection, mode ssh  | the device's SSH login, forwarding `/var/run/docker.sock` (streamlocal) + HTTP      | containers (running and stopped) |
| Docker connection, `tcp-tls` | Engine API on the connection port (2376) with CA from options, client cert in vault | containers                       |

- **Panel:** table with name, description (image for Docker), state with sub-state,
  enabled/startup (health for Docker), search, state filter, Refresh, per-row Start / Stop /
  Restart, Logs and Details. Details open in a side drawer (systemd: `systemctl show` fields +
  `systemctl status --lines=0`; Windows: Get-Service + Win32_Service; Docker: a short, safe
  subset of `inspect`, never `Env`, labels or the command line).
- **Confirmation:** every action opens an in-app dialog (never `window.confirm`); the API also
  requires `confirm: true` in the body and rejects requests without it.
- **Live logs:** `journalctl -o short-iso -n 200 -f -u <unit>` (in a pty so it stops with the
  channel), Docker `logs?follow=1&timestamps=1&tail=200` (multiplexed frames decoded, TTY
  containers handled), Windows: a PowerShell loop polling `Get-WinEvent` (System log, "Service
  Control Manager" events mentioning the service) every 3 s. The browser gets a single-use
  ticket (30 s) and opens `WS /api/v1/tunnels/logs?token=…`; follow/pause (lines held while
  paused), filter, line cap (500 / 2,000 / 10,000), clear, reconnect. Closing the logs pane, the
  tab or signing out closes the socket and the remote command.
- **Entry points:** the device chooser (sidebar and Devices page) lists "Services (systemd)" or
  "Windows services" under each SSH connection with a credential, and Docker connections open the
  container list directly. WinRM connections stay in the list but are disabled with "use OpenSSH
  Server and an SSH connection instead".
- **Connection options** (device form): SSH → _Services panel_ (Auto from OS type / systemd /
  Windows / Off), _Use sudo for service actions and logs_ and, under it, _Use the SSH
  credential's password for sudo_ (password credentials only); Docker → _Reach Docker via_ (SSH /
  TCP + TLS), socket path, CA certificate, ignore certificate errors. Advanced JSON:
  `sshConnectionId` on a Docker connection picks which SSH connection to tunnel through.
- **Audit log viewer** (admin menu → Audit log; extended, not duplicated): filters for user,
  device, action (exact, or a prefix with a trailing `*` such as `service.*`; suggestions
  included), result, and a from/until date range; "Load older entries" pagination; Device column;
  **Export CSV** of the loaded rows (cells quoted, spreadsheet formulas neutralised). The API
  gained `result`, `from`, `to` and prefix matching.

### API

| Route                                                        | Role     | Notes                                                                             |
| ------------------------------------------------------------ | -------- | --------------------------------------------------------------------------------- |
| `GET /api/v1/services/:connectionId`                         | viewer   | list; up to 3,000 items, `truncated` flag                                         |
| `GET /api/v1/services/:connectionId/items/:name`             | viewer   | details + status text (capped at 16,000 chars)                                    |
| `POST /api/v1/services/:connectionId/items/:name/actions`    | operator | `{ "action": "start"\|"stop"\|"restart", "confirm": true, "sudoPassword"?: "…" }` |
| `POST /api/v1/services/:connectionId/items/:name/logs`       | operator | optional body `{ "sudoPassword"?: "…" }`; 201 `{ token, expiresAt }`              |
| `WS /api/v1/tunnels/logs?token=…`                            | ticket   | Origin checked (403), token single-use (401)                                      |
| `GET /api/v1/audit?…&result=&from=&to=` (`action=service.*`) | admin    | new filters                                                                       |

Error codes (`error.code`): `vault_locked` 423, `hostkey_unknown` 409 (message carries the
fingerprint), `hostkey_mismatch` 409, `auth_failed` 502, `connect_failed` 502, `timeout` 504,
`sudo_password_required` 428 (sudo wants a password: the UI shows the password field),
`sudo_password_incorrect` 422 (the typed password was not accepted), `permission_denied` 502, `not_found` 404, `docker_unavailable` 502,
`config_invalid` 400, `limit_reached` 429.

## Decisions

- **RBAC.** Viewers may list services and read status/details (same as the existing
  "GET services: viewer" row in ARCHITECTURE.md; it is read-only state, like device status).
  Viewers can not start/stop/restart and can not open live logs, because logs can contain
  sensitive data and keep a remote command running. Operators and admins can do both. A denied
  attempt is audited as `access.denied`.
- **No shell injection.** Names are checked against allowlists before anything connects:
  systemd: letters, digits and `: _ . @ - \` ending in `.service` (no leading `-`, no
  uninstantiated `foo@.service`); Windows: letters, digits, space and `_ . - $ @ # { } + ( )`
  (no quotes, backticks, `;`, `|`, no leading space or `-`); Docker: a 12-64 character hex id or
  `[A-Za-z0-9][A-Za-z0-9_.-]*`. Commands are fixed templates; the unit is single-quoted after `--`. PowerShell scripts
  are sent as `-EncodedCommand` (UTF-16LE base64) so no remote shell parses them. Docker uses
  fixed API paths with URL-encoded names. Users can not type commands.
- **sudo.** Optional per SSH connection; only actions and `journalctl` use it (listing and
  status don't need root). Three ways to satisfy a password-protected sudo, no sudoers edit
  required (see "sudo passwords" below). Without sudo, `systemctl --no-ask-password` turns a
  polkit prompt into `permission_denied`.
- **Docker over SSH via socket forwarding, not the CLI.** The server asks sshd to forward the
  remote `/var/run/docker.sock` (OpenSSH `direct-streamlocal@openssh.com`, ssh2's
  `openssh_forwardOutStreamLocal`) and speaks Engine API HTTP over it with Node's `http`. JSON is
  structured (no CLI format drift), the `docker` CLI is not needed on the device, nothing is
  shell-parsed, and log demuxing is exact. Needs `AllowStreamLocalForwarding yes` (OpenSSH
  default) and an SSH user that can open the socket (docker group).
- **Host keys are not trusted from the Services panel.** Only keys already trusted (from an SSH
  terminal's trust-on-first-use prompt or the host keys page) are accepted. An unknown key is
  refused with its fingerprint and a hint; a changed key is refused and audited
  `hostkey.mismatch`.
- **One SSH connection per request** (list, details, action, log stream); no pooling. Simple and
  nothing is left open; costs a handshake per refresh.
- **Audit.** `service.start|stop|restart|logs`, with device, protocol (`ssh`/`docker`), target
  `<kind>:<name>`, result, and detail `{kind, connectionId, state | error}`. Command output and
  log lines are never stored. Listing and details are not audited (read-only, frequent).
- **WinRM deferred.** No maintained, MIT/Apache Node WinRM client with NTLM/Kerberos and message
  encryption exists; OpenSSH Server ships with Windows 10 1809+/Server 2019+, so PowerShell over
  SSH covers the same features with the existing, tested SSH path.
- **No new dependencies.** Everything uses ssh2, Node `http`/`https`, ws, zod and React Query
  already in the tree.

### Limits (environment, all optional)

| Variable                                   | Default | Meaning                                   |
| ------------------------------------------ | ------- | ----------------------------------------- |
| `PITIKA_SERVICES_COMMAND_TIMEOUT_SECONDS`  | 45      | list/details/action command timeout       |
| `PITIKA_SERVICES_MAX_LOG_STREAMS_PER_USER` | 5       | concurrent live log streams per user      |
| `PITIKA_SERVICES_LOG_TAIL_LINES`           | 200     | history lines when a stream starts        |
| `PITIKA_SERVICES_LOG_MAX_LINES_PER_SECOND` | 500     | above this, lines are dropped and counted |
| `PITIKA_SERVICES_LOG_MAX_MINUTES`          | 120     | a stream ends after this long             |

Output is capped at 4 MiB per command, log lines at 4,000 characters; a slow browser (over 1 MiB
buffered) gets lines dropped rather than unbounded memory.

## sudo passwords

When "Use sudo" is ticked, each start/stop/restart (and each live-log stream) picks one of:

1. **Ask each time (default).** The command first runs as `sudo -n` (never prompts). If sudo
   says a password is required, the API answers `428 sudo_password_required` and the confirm
   dialog shows a **sudo password** field; the user types it and presses the action button
   again. A wrong password answers `422 sudo_password_incorrect`, the field is cleared and the
   user can try again. For **Logs**, the log panel shows the same field ("Show logs").
2. **Use the SSH credential's password** (connection option). The server reads the password of
   the connection's own vault credential and gives it to sudo, so nobody is asked (the usual case:
   the login password is also the sudo password). Only for password credentials: with a key
   credential the option is disabled and the prompt is used. If sudo rejects the saved password,
   the user gets the prompt (`428`, "sudo did not accept the SSH credential's password"). A typed
   password always wins over the saved one. Locked vault → `423`.
3. **Passwordless sudoers rule (optional).** A `NOPASSWD` rule (below) still works without any
   prompt, because `sudo -n` succeeds and no password is ever sent.

How a password is used: the command runs as `sudo -S -p '#pitika-sudo-prompt#' systemctl …`
(no pty for actions) or with the pty that `journalctl -f` uses. The server writes the password
to sudo's **stdin only after it sees that prompt marker**, so it is never sent to a command that
did not ask (NOPASSWD rules, cached sudo timestamps), and by then sudo has switched terminal echo
off. The marker and sudo's "Sorry, try again." are removed from output. A second prompt means the
password was wrong: for actions stdin is already closed (sudo gives up), for logs the stream is
closed, so there is **one attempt per request** and no retry loop that could lock the account.
`LC_ALL=C` keeps sudo's messages in English for detection; requiretty systems get a clear error
(`Defaults:<user> !requiretty`).

What happens to the password: sent once in the JSON body of the action (or log-ticket) request,
over the normal CSRF-protected session (HTTPS in production); validated as one line (no CR/LF/NUL,
≤ 1024 chars); never put on the command line, in the environment, in the WebSocket URL, in audit
rows (`detail` only gets the error code) or in logs (`sudoPassword` is a redacted log key). On the
server it is wrapped at once into a buffer that is handed out once and zero-filled after use (the
original JSON string cannot be wiped in JavaScript; no reference is kept). For logs it is held in
the single-use ticket for at most 30 s. In the browser the field is uncontrolled: its value is read
when the request starts and cleared at once; it is not part of React or TanStack Query state, and
the field has `autocomplete="off"`.

## Device setup

**sudo for systemd.** Tick "Use sudo" on the SSH connection. Then either type the sudo password
when asked, or tick "Use the SSH credential's password for sudo". Optionally, to never be asked,
allow exactly these commands without a password (`sudo visudo -f /etc/sudoers.d/pitikaconsole`):

```
nmsadmin ALL=(root) NOPASSWD: /usr/bin/systemctl start *, /usr/bin/systemctl stop *, /usr/bin/systemctl restart *, /usr/bin/journalctl *
```

The wildcards allow any unit; for tighter control list units explicitly, e.g.
`/usr/bin/systemctl restart nginx.service`. Use `command -v systemctl` to check the path
(`/bin/systemctl` on older systems). Reading another unit's journal without sudo needs the
user in the `systemd-journal` (or `adm`) group.

**Docker over SSH.** `sudo usermod -aG docker nmsadmin`, then log out and back in (new SSH
sessions pick up the group). Membership in `docker` is effectively root on that host.

**Windows.** Settings → System → Optional features → add **OpenSSH Server**, then in an admin
PowerShell: `Start-Service sshd; Set-Service sshd -StartupType Automatic`. Add an SSH connection
(port 22, Windows account credential) to the Windows device. Start/stop needs an account that
may control the service (usually an administrator; with UAC, a local admin account over SSH gets
an elevated token).

## Known gaps

- WinRM (deferred, see above). Windows log tail shows Service Control Manager events, not the
  service's own log files.
- No pooling of SSH connections; each refresh is a new SSH login (audited by sshd, not by us).
- No enable/disable (systemd) or startup type changes, no Docker pull/remove/exec, no
  `docker compose` awareness: only start/stop/restart.
- systemd user units (`--user`), timers, sockets and other unit types are not listed.
- Host keys must be trusted from an SSH terminal first.
- The audit CSV contains the rows loaded in the viewer (load older pages first for more).
- Tested only against fakes here (in-process ssh2 server answering systemctl/journalctl/
  powershell, and a fake Engine API on a UNIX socket); real systemd, Windows and Docker need the
  checks below.

## Tests

New: command builders and name validation (`commands.test.ts`), parsers for `systemctl
list-units/list-unit-files/show`, PowerShell `ConvertTo-Json` (array, single object, numeric
enums, BOM), Docker list/inspect (no env leak), frame demuxing across chunk boundaries, stderr
classification (`parsers.test.ts`); shared schemas (`services.test.ts`); integration
(`services.integration.test.ts`): systemd list/details/actions with audit rows, injection names
rejected before any exec, `confirm` required, sudo password required (428), typed sudo password
over stdin (wrong → 422 with one attempt, right → done, never in commands/audit/logs/responses,
line breaks refused, not sent when sudo does not ask, ignored without "Use sudo"), the SSH
credential's password for sudo (accepted, rejected → prompt, typed wins, locked vault 423), key
credential → `sudo -n` + prompt, journalctl with a typed password via the ticket body (missing /
wrong / right, prompt marker and "Sorry" stripped), polkit refusal, viewer 200
on list / 403 on actions and logs, locked vault 423, unknown host key 409, journalctl streaming
over a ticket, ticket reuse 401, foreign Origin 403, the remote command stopped on close,
per-user stream limit 429 and streams ended on sign-out, Windows list/start/details/event logs,
Docker list/inspect/start (incl. 304) and demuxed logs through SSH socket forwarding, refused
socket path, WinRM refused, audit result/date/prefix filters. Web: Services panel (search,
filter, in-app confirm, error in dialog, details drawer, StrictMode-safe single ticket, pause/
follow/filter, viewer read-only, host key hint), audit viewer filters and CSV, chooser entries.

## Test on nmsserver

```bash
cd ~/projects/PitikaConsole
git fetch origin
git checkout phase-5-services
pnpm install            # no new packages; quick
pnpm build:shared       # required: shared types changed
# terminal 1 (API)
pnpm --filter @pitikaconsole/server dev
# terminal 2 (web) – restart vite
cd apps/web && pnpm exec vite --port 5174
```

If the browser shows stale code or import errors, restart vite with `--force` once. No database
migration (new options live in the existing JSON column) and no required environment
variables. From FOX-PC: `ssh -L 5174:localhost:5174 nmsadmin@192.168.77.129` (or the VM's
current IP), then open `http://localhost:5174` and unlock the vault.

1. **systemd on nmsserver itself:** use (or add) a device with host `192.168.77.129` and an SSH
   connection with the `nmsadmin` credential. Open an SSH tab once if its host key isn't trusted
   yet. Click the device → **Services (systemd)**: units appear with state and enabled. Search
   `ssh`, filter **Failed**, open **Details** of `cron.service`. **Restart** `cron.service`
   (confirm in the dialog). Without sudo this usually fails with an "Interactive authentication
   required" / permission message: then tick **Use sudo** on the SSH connection. The dialog
   then asks for the **sudo password** (nmsadmin's password): type it and press Restart again;
   try a wrong one first to see "sudo did not accept that password". Or tick **Use the SSH
   credential's password for sudo** on the connection and restart without being asked. Click **Logs** on
   `ssh.service`, open another SSH tab to the server, and watch the login lines arrive; try
   Pause/Follow and the filter. Don't stop `ssh.service` (that's your way in).
2. **Docker on nmsserver:** `sudo usermod -aG docker nmsadmin`, log out and back in. Edit the
   device, **Add connection → Docker**, leave _Reach Docker via_ = SSH. Click the device →
   **Docker containers**: `pitika-engine` (running) and `pitika-nginx` (if it still exists; else
   `docker run -d --name pitika-nginx -p 8081:80 nginx`). Stop and start `pitika-nginx`, open its
   Logs, then load `http://192.168.77.129:8081/` in another tab to see access lines. Restarting
   `pitika-engine` drops any open RDP/VNC tab for a moment.
3. **Windows (optional):** on the Windows PC (e.g. 10.10.9.175) enable OpenSSH Server as above,
   add an SSH connection to that device (OS type Windows), accept its host key from an SSH tab
   (a PowerShell prompt), then **Windows services**: restart **Print Spooler**, watch Logs show
   the Service Control Manager events.
4. **Audit log:** user menu → **Audit log**, action `service.*`: every action and log stream is
   there with device, target, result; try the user/device/result/date filters and **Export
   CSV**. Sign in as a viewer: Services shows the list read-only, no action or Logs buttons.
