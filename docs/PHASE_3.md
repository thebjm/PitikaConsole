# Phase 3: RDP, VNC and Telnet through guacd

## What was built

**Remote sub-tab** (`apps/web/src/features/remote/RemotePanel.tsx`)

- One dockview sub-tab per session for RDP, VNC and Telnet, drawn by `guacamole-common-js`
  (loaded on demand as its own ~77 kB chunk, so the first page load is unchanged). Open it from
  the device's connect chooser (sidebar click or **Connect** on the Devices page) or the
  "Open RDP/VNC/Telnet" buttons on the device edit tab.
- **Scaling:** **Fit** (default) scales the remote screen down to the tab; **1:1** shows real
  pixels with scrollbars. **RDP follows the tab size**: the first size comes from the tab and
  later resizes are sent as `size` (guacd uses the RDP display-update channel). Set a fixed
  width/height on the connection to turn that off. VNC and Telnet keep their size and are scaled.
- **Keyboard:** typing goes to the remote computer while the screen has focus (click it).
  The **special keys bar** sends Ctrl+Alt+Del, Win, Esc, Tab, Alt+Tab and the arrows. On
  phones/tablets **Keyboard** focuses a small text box that brings up the on-screen keyboard;
  each typed character is sent as a key press (Enter and Backspace too).
- **Mouse and touch:** mouse, wheel and touchscreen (tap = click, drag = drag) on the screen.
- **Clipboard (text):** text copied on the remote computer is put on this computer's clipboard
  when the browser allows it, and always shown in the **Clipboard** panel (with "Copy here").
  **Paste** reads this computer's clipboard and sends it to the remote one (then press Ctrl+V
  there); if the browser refuses, paste into the panel and press **Send**. Turned off per
  connection with the "Clipboard sharing" option (enforced on the server too).
- **File transfer (RDP):** with "File transfer drive" on the connection, the remote computer
  shows a drive named **PitikaConsole**. **Upload** puts files into it (size limit shown before
  sending); files the remote user copies into the drive's **Download** folder are sent to the
  browser as downloads. Progress is listed under the toolbar.
- **Sign-in prompt:** if a connection has no saved credential (or the remote asks again), the
  tab asks for username/password/domain and sends them to guacd through the server. They are
  not saved.
- **Reconnect:** a Reconnect button after any close; a drop after the session was connected
  (guacd/upstream timeout or error) reconnects automatically with backoff (1, 2, 4, 8, 16 s,
  5 tries). Wrong passwords, admin "end session" and sign-out never auto-reconnect. Errors use
  plain wording ("Sign-in failed…", "Cannot reach guacd…").
- The status bar counts remote tabs together with SSH tabs; the **Sessions** page lists them
  with a protocol badge and admins can end them.

**Device form** (`features/inventory/ProtocolOptionsFields.tsx`)

- RDP: domain, security (any/NLA/TLS/RDP), colour depth, fixed width/height (blank = follow
  the tab), remote keyboard layout, **Ignore the server certificate** (with a warning text and
  an amber notice while on), clipboard, file transfer drive, sound, admin console session.
- VNC: colour depth, mouse pointer drawn locally or by the server, clipboard, view only.
- Telnet: terminal type, font size, colours, username/password prompt regexes (blank = guacd
  defaults), scrollback, clipboard.
- The fields edit the same JSON as "Advanced options", so nothing set there is lost; the shared
  zod schemas still validate everything (unknown keys are rejected).
- A credential is **optional** for RDP/VNC/Telnet (you can sign in on the remote login screen
  or the tab's prompt) and still required for SSH. Key/token credentials are refused for
  guacd protocols.

**Tunnel** (`apps/server/src/guac/`)

- `POST /api/v1/sessions { connectionId }` is shared with SSH and picks the engine by protocol.
  Same rules: operators and admins only (viewers 403), vault unlocked when a credential is used
  (423), a separate per-user limit for remote sessions (`PITIKA_GUAC_MAX_SESSIONS_PER_USER`,
  default 5), single-use 30 s token (only its hash is kept).
- `WS /api/v1/tunnels/guac?token=<redacted>&width=&height=&dpi=&timezone=` (subprotocol `guacamole`)
  consumes the token before the upgrade (reuse → 401) and checks Origin (403).
- The server then opens TCP to guacd and does the handshake itself: `select <protocol>`, reads
  `args`, sends `size`/`audio`/`video`/`image`/`timezone`/`name`, then `connect` with values
  built by the allowlisted parameter builder (`params.ts`) from the inventory and the vault
  secret. It waits for `ready`, then relays instructions both ways with backpressure. The
  password exists only in that `connect` instruction; it never reaches the browser, the logs or
  the audit.
- **Browser → guacd filter:** only key, mouse, touch, size (range-checked), sync, nop,
  disconnect, ack, clipboard (if allowed), file/blob/end (if the drive is on, with the upload
  limit), argv (username/password/domain only). Anything else, such as another `select`,
  `connect` or a `put` into the drive, is dropped. Pings are answered locally.
- **guacd → browser:** `ready` is consumed; clipboard is dropped when turned off; downloads are
  counted against the download limit.
- **Parameter allowlist:** only the parameters PitikaConsole sets (per protocol) are sent; the
  rest of guacd's `args` get empty values. Recording, typescript, SFTP, gateway, Wake-on-LAN,
  printing, `initial-program` and similar are never set. The drive path is always
  `<PITIKA_GUACD_DRIVE_ROOT>/pitika-<session id>` built by the server.
- **Close:** the WebSocket closes with code 1000 and the Guacamole status as the reason (what
  `guacamole-common-js` expects); errors are sent as an `error` instruction with a readable
  message first. Sign-out, admin end and idle sweep close the tunnel and guacd connection.
- **Audit:** `session.open` (success/failure with a reason code), `session.close` (reason,
  duration, who ended it), `session.terminate`, `file.upload` and `file.download` (name and size). Keystrokes and
  clipboard contents are never recorded.
- `GET /api/v1/guac/info` (operators/admins): guacd address, upload/download limits and whether
  drives are available, so the tab can show limits.

**Deploy**

- `deploy/docker-compose.yml`: the server reaches guacd as `guacd:4822` on the `backend`
  network (guacd still has no published port). guacd gets a tmpfs `/tmp` (size
  `PITIKA_GUACD_DRIVE_TMPFS_SIZE`, default 1g) for per-session drives, so they vanish with the
  container. Upload/download limits are passed through.
- CSP: `img-src` gained `blob:` (guacamole-common-js's fallback image decoding in browsers
  without `createImageBitmap`). Nothing else changed.

## Configuration (all optional)

| Variable                               | Default     | Meaning                                                                             |
| -------------------------------------- | ----------- | ----------------------------------------------------------------------------------- |
| `PITIKA_GUACD_HOST`                    | `127.0.0.1` | guacd address (Compose: `guacd`)                                                    |
| `PITIKA_GUACD_PORT`                    | `4822`      | guacd port                                                                          |
| `PITIKA_GUACD_CONNECT_TIMEOUT_SECONDS` | `15`        | Reach guacd and finish the handshake within this time                               |
| `PITIKA_GUAC_MAX_SESSIONS_PER_USER`    | `5`         | Open RDP/VNC/Telnet sessions per user (separate from SSH)                           |
| `PITIKA_GUACD_DRIVE_ROOT`              | `/tmp`      | Folder **inside the guacd container** for per-session drives; `""` turns drives off |
| `PITIKA_GUACD_DRIVE_LOCAL_DIR`         | (unset)     | Same folder as the server sees it (shared volume), so finished drives are deleted   |
| `PITIKA_GUAC_MAX_UPLOAD_MB`            | `200`       | Largest single upload                                                               |
| `PITIKA_GUAC_MAX_DOWNLOAD_MB`          | `2048`      | Largest single download                                                             |

## Decisions

- **guacamole-common-js 1.6.0 from npm (exact pin, Apache-2.0).** Apache does not publish the
  JS library to npm itself. The `guacamole-common-js@1.6.0` package (published 2026-11-23 by a
  community maintainer) contains the official 1.6.0 modules concatenated, plus an ES module
  `export default`. Its `dist/esm/guacamole-common.js` was compared against the official
  `guacamole-client-1.6.0` source release (checksum-verified): same code. The ASF GPG signature
  was not checked. Local TypeScript types live in `apps/web/src/types/guacamole-common-js.d.ts`
  (the `@types` package does not match the default export). No other new dependency.
- **The server speaks the Guacamole protocol directly** (`protocol.ts`: streaming parser with
  code-point lengths and size limits, encoder). No Guacamole Java web app, no guacamole-lite.
- **Credentials optional** for guacd protocols: Windows and many VNC servers show their own
  login; a wrong or missing password is answered with the tab's sign-in prompt.
- **Drives live inside guacd**, not the server: guacd writes the files, so the folder has to be
  in its filesystem. Compose gives it a tmpfs; from source the container's `/tmp` works.
- **Upload goes through the Guacamole file stream**, not a separate HTTP endpoint (the
  ARCHITECTURE table had planned `POST /sessions/:id/files`); one path, same limits and audit.
- **Separate session limit** for remote desktops so SSH tabs and RDP tabs do not starve each
  other.

## Testing on nmsserver

guacd is already running there (`pitika-guacd`, `127.0.0.1:4822`), which matches the defaults,
so no env vars are needed.

```bash
cd ~/projects/PitikaConsole
git fetch origin
git checkout phase-3-guacd
git pull
pnpm install                 # new web dependency: guacamole-common-js 1.6.0
pnpm build:shared
pnpm --filter @pitikaconsole/server dev     # terminal 1 (restart it)
cd apps/web && pnpm exec vite --port 5174 --force   # terminal 2 (restart with --force once)
```

From FOX-PC keep the SSH tunnel (`ssh -L 5174:127.0.0.1:5174 nmsadmin@192.168.77.129`) and
open <http://localhost:5174>. Unlock the vault if the connection uses a saved credential.

Check guacd first: `docker ps --filter name=pitika-guacd` should show it Up with
`127.0.0.1:4822->4822/tcp`. guacd connects to the targets itself, so the targets must be
reachable **from inside the container** (a LAN IP such as `192.168.77.x` is fine; `127.0.0.1`
would mean the container itself).

**RDP to a Windows PC**

1. On Windows: Settings → System → Remote Desktop → on (Windows Pro/Enterprise/Server; Home
   cannot host RDP). Keep "Require Network Level Authentication" on. Note the PC's IP.
2. Allow it through the firewall if needed (the toggle normally adds the rule; port 3389).
3. In PitikaConsole add a device with that IP, an **RDP** connection, a password credential
   with the Windows username (local account `user`, or `user@domain`/the Domain field; for a
   Microsoft account use the account e-mail and its password). Security **Any** or **NLA**;
   tick **Ignore the server certificate** (Windows uses a self-signed cert).
4. Open RDP from the chooser: the desktop should appear and follow the tab size. Try Ctrl+Alt+Del
   from the keys bar, copy text both ways, resize the tab.
5. File transfer: tick **File transfer drive**, reconnect, upload a file, open "This PC" →
   **PitikaConsole** on Windows; copy a file into its **Download** folder to get it in the browser.
6. Sessions page: the RDP session is listed; **End** closes it with a message in the tab.

**VNC** (for example on nmsserver itself or another Linux VM)

```bash
sudo apt install x11vnc xvfb
x11vnc -create -forever -passwd 'choose-one' -rfbport 5900   # or TigerVNC / a NAS / Proxmox VM console
```

Add a **VNC** connection on port 5900 with a credential whose password is the VNC password
(username only if the server asks for one). If the target is nmsserver itself, use its LAN IP
`192.168.77.129`, not 127.0.0.1.

**Telnet** — a switch/router/old device, or a throw-away test server:
`sudo apt install busybox && sudo busybox telnetd -F -p 2323 -l /bin/login` (stop it with Ctrl+C
afterwards; Telnet is unencrypted). Add a **Telnet** connection on that port; with a credential
the login is typed automatically when the prompts match the default regexes.

**Docker Compose** (optional, the full stack): `cd deploy && docker compose up -d --build`.
The server then talks to `guacd:4822` inside the network and drives use the guacd tmpfs. On
nmsserver stop the stand-alone `pitika-guacd` first only if you want to avoid two guacd
containers (they do not conflict: the Compose one has no published port).

## Results (2026-11-28, Node 24, pnpm 12.23.0)

- `pnpm lint` (eslint + prettier), `pnpm typecheck`, `pnpm build`: pass.
- `pnpm test`: **222 passed** (server 120, web 59, shared 33, deploy 10).
  - Server: parser/encoder unit tests, parameter builder tests (mapping per protocol, allowlist,
    drive path, size/timezone checks), and integration tests against an in-process **fake
    guacd** (handshake and parameter mapping, relay both ways, token reuse 401, bad Origin 403,
    viewer 403, locked vault 423, session limit, logout closes the tunnel, guacd unreachable →
    clear error and audited failure, upload limit/drive rules).
  - Web: the remote tab opens exactly one session under StrictMode and disconnects on close,
    error + Reconnect, failed session request; chooser enables RDP/VNC/Telnet (without a
    credential) but not SSH without one; device form option fields.
- `pnpm audit --audit-level=high`: no high/critical. (One moderate, the existing esbuild
  advisory under `drizzle-kit`, dev only.)
- Vite dev mode starts and serves the app and the guacamole module.

## Not verified here (no Docker, guacd or remote targets on the build machine)

- A real guacd 1.6.0 handshake. The fake guacd follows the 1.6.0 source (`VERSION_1_5_0`,
  `select`/`args`/`connect`/`ready`), but real guacd behaviour still needs the nmsserver test.
- Actual RDP/VNC/Telnet sessions: NLA/TLS negotiation, ignore-cert, display-update resizing,
  colour depth, keyboard layouts, audio, the admin console session.
- Drawing and input in a real browser (jsdom has no canvas): scaling, mouse/touch, on-screen
  keyboard, clipboard permission behaviour per browser.
- RDP drive redirection: the drive appearing on Windows, uploads landing there, Download-folder
  transfers, and the limits with real file sizes.
- Docker Compose with the tmpfs drive folder.

## Known gaps

- Per-session drive folders are deleted only when `PITIKA_GUACD_DRIVE_LOCAL_DIR` points at the
  same folder (shared volume). Otherwise they stay in guacd's `/tmp` until the container
  restarts (Compose uses tmpfs, so they are in memory and capped by its size).
- No file transfer for VNC (guacd does not support it) or Telnet; no SFTP-over-RDP.
- Text clipboard only (no images or files through the clipboard).
- No session recording (planned for Phase 6), no RDP gateway, no multi-monitor, no audio input
  (microphone), no printing.
- Reconnecting starts a new guacd connection; an RDP session usually resumes on Windows, VNC
  and Telnet start fresh.
- Remote keyboard layout must match the target's layout setting for non-US keyboards.
