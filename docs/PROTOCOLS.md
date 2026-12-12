# Protocols

How each connection type is carried. Built so far: the control channel (Phase 0/1), SSH and
SFTP (Phase 2), RDP/VNC/Telnet (Phase 3) and web UIs (Phase 4).

| Protocol              | Browser side                                         | Server side                                                                                            | Engine          | Phase |
| --------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | --------------- | ----- |
| Control channel       | native `WebSocket`                                   | `/api/v1/ws` (`@fastify/websocket`)                                                                    | server          | **0** |
| SSH                   | xterm.js + fit, search, web-links                    | `/api/v1/tunnels/ssh` ↔ `ssh2` shell channel                                                           | server (`ssh2`) | **2** |
| SFTP                  | file browser panel                                   | SFTP subsystem on the same SSH connection; uploads/downloads stream through the server                 | server (`ssh2`) | **2** |
| RDP (Classic)         | the browser remote client (`packages/remote-client`) | `/api/v1/tunnels/remote` ↔ remote engine `rdp` (connection option Engine = Classic)                    | remote engine   | **3** |
| VNC (Classic)         | the browser remote client (`packages/remote-client`) | `/api/v1/tunnels/remote` ↔ remote engine `vnc` (connection option Engine = Classic)                    | remote engine   | **3** |
| Telnet (Classic)      | the browser remote client (`packages/remote-client`) | `/api/v1/tunnels/remote` ↔ remote engine `telnet` (connection option Engine = Classic)                 | remote engine   | **3** |
| Telnet (PitikaEngine) | the SSH terminal (xterm.js)                          | `/api/v1/tunnels/engine` ↔ `pitika-engine` `telnet` (connection option Engine = PitikaEngine)          | `pitika-engine` | E1    |
| VNC (PitikaEngine)    | the display sub-tab (`packages/display`)             | `/api/v1/tunnels/engine` ↔ `pitika-engine` `vnc` (connection option Engine = PitikaEngine)             | `pitika-engine` | E2    |
| RDP (PitikaEngine)    | the display sub-tab (`packages/display`)             | `/api/v1/tunnels/engine` ↔ `pitika-engine` `rdp` via IronRDP (connection option Engine = PitikaEngine) | `pitika-engine` | E3    |
| Web UI                | `<iframe>` with address bar, back/forward, reload    | `/proxy/<connectionId>/…` reverse proxy                                                                | server          | **4** |
| systemd               | Services panel                                       | `systemctl` / `journalctl -f` over SSH (optional sudo: `-n`, or a one-time password via `-S`)          | server (`ssh2`) | **5** |
| Windows services      | Services panel                                       | PowerShell over OpenSSH (`-EncodedCommand`) or WinRM ([WINRM.md](WINRM.md))                            | server (`ssh2`) | **5** |
| Docker                | Services panel                                       | Engine API over SSH-forwarded `/var/run/docker.sock`, or TCP+TLS (2376)                                | server          | **5** |

**Engine per connection.** RDP, VNC and Telnet connections have an _Engine_ option:
_PitikaEngine_ (PitikaConsole's own engine) or _Classic_ (the older bundled engine, kept as a
fallback). New connections get the engine chosen in Settings → PitikaEngine → _Default engine for
new connections_ (PitikaEngine unless an admin changes it), stored in the connection's options.
Connections saved before 2026-12-12 have no Engine option and stay on Classic until changed (per
connection, or with Settings → PitikaEngine → _Switch existing connections to PitikaEngine_).

## Control channel messages (Phase 0)

Schemas live in `packages/shared/src/schemas.ts`.

| Direction       | Message                                                 | Meaning                                  |
| --------------- | ------------------------------------------------------- | ---------------------------------------- |
| server → client | `{ "type": "hello", "apiVersion": "v1", "serverTime" }` | sent once after the handshake            |
| client → server | `{ "type": "ping", "id" }`                              | `id` is 1–64 chars                       |
| server → client | `{ "type": "pong", "id", "serverTime" }`                | echoes the ping `id`                     |
| server → client | `{ "type": "error", "code", "message" }`                | `invalid_message` or `message_too_large` |

Frames above 4 KiB close the socket with code 1009. Handshakes from an unexpected `Origin`
receive HTTP 403.

## SSH tunnel (Phase 2)

Schemas live in `packages/shared/src/ssh.ts`.

1. `POST /api/v1/sessions { "connectionId" }` → `201 { session, token, expiresAt }`.
2. `WS /api/v1/tunnels/ssh?token=<token>&cols=<n>&rows=<n>`: token single-use, 30 s; Origin
   checked; 401 for a missing/used/expired token.
3. **Binary frames** carry terminal bytes in both directions (UTF-8 from the browser, raw from
   the shell). **Text frames** carry JSON control messages. Frames are capped at 64 KiB
   (control messages at 4 KiB).

| Direction       | Message                                                                                              | Meaning                                               |
| --------------- | ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| server → client | `{ "type": "status", "state": "connecting"\|"authenticating"\|"ready", "message"?, "recording"? }`   | progress; `recording: true` shows the REC badge       |
| server → client | `{ "type": "hostkey.prompt", "role": "target"\|"jump", "host", "port", "algorithm", "fingerprint" }` | unknown host key: wait for an answer                  |
| client → server | `{ "type": "hostkey.answer", "accept": true\|false }`                                                | trust (stored) or reject (`hostkey_rejected`, closes) |
| client → server | `{ "type": "resize", "cols": 1–1000, "rows": 1–500 }`                                                | PTY window change                                     |
| client → server | `{ "type": "ping" }` / server → client `{ "type": "pong" }`                                          | keepalive (the web client pings every 25 s)           |
| server → client | `{ "type": "exit", "code", "signal" }`                                                               | remote shell ended                                    |
| server → client | `{ "type": "error", "code", "message", "expected"?, "received"? }`                                   | see codes below; the socket closes afterwards         |

Error codes: `hostkey_mismatch` (with the trusted and offered fingerprints), `hostkey_rejected`,
`auth_failed`, `connect_failed`, `timeout`, `vault_locked`, `config_invalid`, `session_ended`,
`invalid_message`, `internal_error`.

Close codes: `1000` normal (tab closed, shell exited, session ended by `DELETE`), `4401` the
browser session ended (sign-out, user disabled, role change, expiry), `4403` invalid token,
`4500` error (an `error` message precedes it).

Jump hosts: the server connects to the jump host, opens `direct-tcpip` to the target and runs
the target handshake over that channel (`ssh2` `forwardOut` + `sock`). One hop.

## SFTP (Phase 2)

REST over the session's SSH connection; owner only; paths may start with `~`.

| Call                                                          | Result / errors                                                          |
| ------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `GET /api/v1/sftp/limits`                                     | `{ maxUploadBytes, maxDownloadBytes }`                                   |
| `GET /api/v1/sftp/:sessionId/list?path=`                      | `{ path, parent, entries[], truncated }` (folders first, max 5000)       |
| `GET /api/v1/sftp/:sessionId/download?path=`                  | file stream; 400 for a folder, 413 over the limit                        |
| `POST /api/v1/sftp/:sessionId/upload?path=&name=&overwrite=`  | `application/octet-stream` body; 409 exists, 413 too big, 415 wrong type |
| `POST /api/v1/sftp/:sessionId/mkdir { path }`                 | 409 exists                                                               |
| `POST /api/v1/sftp/:sessionId/rename { from, to }`            | 409 target exists                                                        |
| `POST /api/v1/sftp/:sessionId/delete { path, confirm: true }` | file or empty folder; 400 without `confirm` or for `/`, 409 not empty    |

Common: 404 unknown session / not the owner / remote path missing, 409 `session_not_ready`
before the shell is ready, 403 `remote_permission_denied`, 400 for control characters.

## Remote engine

The remote engine (the upstream open-source guacd 1.6.0, unmodified; see THIRD_PARTY_NOTICES.md)
runs inside the PitikaConsole image on `127.0.0.1:4822` and is never published. The upstream Java
web application is not used. From Phase 3 the server opens the TCP connection to the engine,
performs the `select` / `args` / `connect` handshake with parameters it builds from the inventory
and vault, and then relays instructions between the engine and the browser.

### remote engine tunnel (Phase 3)

1. `POST /api/v1/sessions { connectionId }` (RDP/VNC/Telnet connection) → `{ session, token }`.
2. `WS /api/v1/tunnels/remote?token=…&width=&height=&dpi=&timezone=`, subprotocol `remote`.
   Token reuse/expiry → 401 before the upgrade, foreign Origin → 403.
3. Server → remote engine: `select`, (remote engine `args`), `size`, `audio`, `video`, `image`, `timezone`
   (protocol 1.1+), `name` (1.3+), `connect`; remote engine answers `ready`.
4. The server sends the browser the internal `0.,36.<session uuid>;` instruction (tunnel UUID)
   and then relays remote engine instructions unchanged in both directions (text frames, whole
   instructions only). The browser's `0.,4.ping,…` keep-alives are answered by the server.
5. Close: an `error` instruction (`message`, `status`) when there is a reason, then WebSocket
   close code 1000 with the numeric remote engine status as the reason. Common statuses: `0x0208`
   remote engine unreachable, `0x0202` timeout, `0x0301` vault locked / sign-in failed, `0x0300` invalid
   connection settings, `0x020B` session ended (sign-out, admin, idle), `0x030D` transfer over
   the limit.

Option → remote engine parameter mapping:

| Option (connection)                                                                                                                   | RDP                                                                                                                                              | VNC                   | Telnet                                                                                         |
| ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------- | ---------------------------------------------------------------------------------------------- |
| host / port                                                                                                                           | `hostname` / `port`                                                                                                                              | same                  | same                                                                                           |
| credential username / password                                                                                                        | `username` / `password`                                                                                                                          | same                  | same (typed at the matching prompts)                                                           |
| `domain`                                                                                                                              | `domain`                                                                                                                                         |                       |                                                                                                |
| `security`, `ignoreCert`                                                                                                              | `security`, `ignore-cert`                                                                                                                        |                       |                                                                                                |
| `width`/`height` (else tab size)                                                                                                      | `width`/`height`, `resize-method=display-update` when unset                                                                                      |                       |                                                                                                |
| `colorDepth`                                                                                                                          | `color-depth`                                                                                                                                    | `color-depth`         |                                                                                                |
| `clipboard: false`                                                                                                                    | `disable-copy`/`disable-paste`                                                                                                                   | same                  | same                                                                                           |
| `driveRedirection`                                                                                                                    | `enable-drive`, `drive-name=PitikaConsole`, `drive-path` (server-built), `create-drive-path`                                                     |                       |                                                                                                |
| `keyboardLayout`                                                                                                                      | `server-layout`                                                                                                                                  |                       |                                                                                                |
| `audio: false` / `console`                                                                                                            | `disable-audio` / `console`                                                                                                                      |                       |                                                                                                |
| `certTofu`, `normalizeClipboard` (`preserve`/`windows`/`unix`)                                                                        | `cert-tofu`, `normalize-clipboard`                                                                                                               |                       |                                                                                                |
| `disableGfx`, `disableGlyphCaching`, `disableBitmapCaching`, `disableOffscreenCaching`                                                | `disable-gfx`, `disable-glyph-caching`, `disable-bitmap-caching`, `disable-offscreen-caching`                                                    |                       |                                                                                                |
| `enableWallpaper`, `enableTheming`, `enableFontSmoothing`, `enableFullWindowDrag`, `enableDesktopComposition`, `enableMenuAnimations` | `enable-wallpaper`, `enable-theming`, `enable-font-smoothing`, `enable-full-window-drag`, `enable-desktop-composition`, `enable-menu-animations` |                       |                                                                                                |
| `clipboardEncoding` (`ISO8859-1`/`UTF-8`/`UTF-16`/`CP1252`)                                                                           |                                                                                                                                                  | `clipboard-encoding`  |                                                                                                |
| `readOnly`, `cursor`                                                                                                                  |                                                                                                                                                  | `read-only`, `cursor` |                                                                                                |
| `terminalType`, `fontSize`, `colorScheme`, `scrollback`, `usernameRegex`, `passwordRegex`                                             |                                                                                                                                                  |                       | `terminal-type`, `font-size`, `color-scheme`, `scrollback`, `username-regex`, `password-regex` |

The extra RDP switches (certificate trust on first use, clipboard line endings, graphics
pipeline, caching and desktop experience) and the VNC clipboard encoding are all optional and
only sent when turned on, so connections saved before them behave exactly as before. They are
under **Advanced: display, performance and clipboard** in the RDP section of the device form; the
VNC encoding is **Clipboard text encoding**. Notes:

- **Trust the certificate on first use**: "Ignore the server certificate" wins when both are
  ticked. The remote engine keeps the remembered certificates in temporary storage inside the
  container, so they are learned again after a restart.
- **Turn off glyph caching**: the remote engine may keep glyph caching off on its own (its RDP
  library treats it as unstable), so this switch may make no visible difference.
- **Clipboard text encoding (VNC)**: the VNC standard only guarantees ISO 8859-1 (basic Latin);
  choose UTF-8 etc. only if the VNC server is known to support it.
- These desktop-experience and caching switches exist for RDP only; VNC and Telnet have no
  equivalent in the remote engine.

## Session recordings (Phase 6B)

- **SSH**: [asciicast v2](https://docs.asciinema.org/manual/asciicast/v2/). The first line is a
  header `{"version":2,"width","height","timestamp","title"?,"env"?}`; each further line is
  `[seconds, "o", data]` (output) or `[seconds, "r", "COLSxROWS"]` (resize). A `"m"` marker
  is written when the size cap stops the recording. Input (`"i"`) events are never written,
  and the player skips them in foreign files.
- **RDP / VNC / Telnet**: the remote display protocol stream as remote engine writes it (`recording-path`,
  `recording-name=<id>.remote`, `create-recording-path=true`; never `recording-include-keys`),
  played by `RemoteClient.SessionRecording`.
- `GET /api/v1/recordings/:id/file` serves either file (`application/x-asciicast` or
  `application/octet-stream`) to its owner or an admin, and audits `recording.view`.
