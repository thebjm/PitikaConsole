# Phase 3: RDP, VNC and Telnet through remote engine

## What was built

**Remote sub-tab** (`apps/web/src/features/remote/RemotePanel.tsx`)

- One dockview sub-tab per session for RDP, VNC and Telnet, drawn by the browser remote client (`packages/remote-client`)
  (loaded on demand as its own ~77 kB chunk, so the first page load is unchanged). Open it from
  the device's connect chooser (sidebar click or **Connect** on the Devices page) or the
  "Open RDP/VNC/Telnet" buttons on the device edit tab.
- **Scaling:** **Fit** (default) scales the remote screen down to the tab; **1:1** shows real
  pixels with scrollbars. **RDP follows the tab size**: the first size comes from the tab and
  later resizes are sent as `size` (remote engine uses the RDP display-update channel). Only real size
  changes are sent (even width, at least 8 px difference, 400 ms after the layout settles).
  The connection's **Resize** option picks "Follow the tab live" (default, display-update),
  "Reconnect at the new size" or "Keep the first size and scale"; a fixed width/height also
  turns it off. VNC and Telnet keep their size and are scaled.
- **Focus and Full screen** (RDP/VNC/Telnet and SSH tabs): **Focus** hides the header, user
  menu, sidebar, banners, status bar and the sub-tab strip so the session fills the browser
  window; **Full screen** puts the session on the whole monitor (browser Fullscreen API). In
  both, a small bar at the top shows for a moment, then tucks into a handle that comes back
  when the pointer reaches the top edge (or the handle is tapped). It has the status,
  **Keys** (the special keys bar), **Clipboard**, **Upload**, a switch to the other mode and
  **Exit**. Esc leaves Full screen (browser rule); **Ctrl+Alt+Enter** toggles Focus (and leaves
  Full screen) without reaching the remote computer. If the browser refuses full screen, Focus
  is used instead. Keyboard focus returns to the session after every switch.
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
  browser as downloads. Progress is listed over the top right of the screen. Uploads run one
  at a time, one 6 KiB blob per remote engine acknowledgement.
- **Sign-in prompt:** if a connection has no saved credential (or the remote asks again), the
  tab asks for username/password/domain and sends them to remote engine through the server. They are
  not saved.
- **Messages float over the screen** (notices, errors, the Clipboard box, transfers) instead of
  pushing it down, so they never resize the remote desktop.
- **Connection health:** the tab watches the WebSocket tunnel itself (remote engine.Client does not):
  "Connection unstable" when nothing arrived for a while, and Disconnected (plus auto-reconnect
  where it applies) when the tunnel drops, instead of a frozen picture labelled Connected.
- **Reconnect:** a Reconnect button after any close; a drop after the session was connected
  (remote engine/upstream timeout or error) reconnects automatically with backoff (1, 2, 4, 8, 16 s,
  5 tries). Wrong passwords, admin "end session" and sign-out never auto-reconnect. Errors use
  plain wording ("Sign-in failed…", "Cannot reach remote engine…").
- The status bar counts remote tabs together with SSH tabs; the **Sessions** page lists them
  with a protocol badge and admins can end them.

**Device form** (`features/inventory/ProtocolOptionsFields.tsx`)

- RDP: domain, security (any/NLA/TLS/RDP), colour depth, fixed width/height (blank = follow
  the tab), remote keyboard layout, **Ignore the server certificate** (with a warning text and
  an amber notice while on), clipboard, file transfer drive, sound, admin console session.
- VNC: colour depth, mouse pointer drawn locally or by the server, clipboard, view only.
- Telnet: terminal type, font size, colours, username/password prompt regexes (blank = remote engine
  defaults), scrollback, clipboard.
- The fields edit the same JSON as "Advanced options", so nothing set there is lost; the shared
  zod schemas still validate everything (unknown keys are rejected).
- A credential is **optional** for RDP/VNC/Telnet (you can sign in on the remote login screen
  or the tab's prompt) and still required for SSH. Key/token credentials are refused for
  remote engine protocols.

**Tunnel** (`apps/server/src/remote/`)

- `POST /api/v1/sessions { connectionId }` is shared with SSH and picks the engine by protocol.
  Same rules: operators and admins only (viewers 403), vault unlocked when a credential is used
  (423), a separate per-user limit for remote sessions (`PITIKA_REMOTE_MAX_SESSIONS_PER_USER`,
  default 5), single-use 30 s token (only its hash is kept).
- `WS /api/v1/tunnels/remote?token=<redacted>&width=&height=&dpi=&timezone=` (subprotocol `remote`)
  consumes the token before the upgrade (reuse → 401) and checks Origin (403).
- The server then opens TCP to remote engine and does the handshake itself: `select <protocol>`, reads
  `args`, sends `size`/`audio`/`video`/`image`/`timezone`/`name`, then `connect` with values
  built by the allowlisted parameter builder (`params.ts`) from the inventory and the vault
  secret. It waits for `ready`, then relays instructions both ways with backpressure. The
  password exists only in that `connect` instruction; it never reaches the browser, the logs or
  the audit.
- **Browser → remote engine filter:** only key, mouse, touch, size (range-checked), sync, nop,
  disconnect, ack, clipboard (if allowed), file/blob/end (if the drive is on, with the upload
  limit), argv (username/password/domain only). Anything else, such as another `select`,
  `connect` or a `put` into the drive, is dropped. Pings are answered locally.
- **remote engine → browser:** `ready` is consumed; clipboard is dropped when turned off; downloads are
  counted against the download limit.
- **Parameter allowlist:** only the parameters PitikaConsole sets (per protocol) are sent; the
  rest of remote engine's `args` get empty values. Recording, typescript, SFTP, gateway, Wake-on-LAN,
  printing, `initial-program` and similar are never set. The drive path is always
  `<PITIKA_ENGINE_DRIVE_ROOT>/pitika-<session id>` built by the server.
- **Close:** the WebSocket closes with code 1000 and the remote engine status as the reason (what
  the browser remote client (`packages/remote-client`) expects); errors are sent as an `error` instruction with a readable
  message first. Sign-out, admin end and idle sweep close the tunnel and remote engine connection.
- **Audit:** `session.open` (success/failure with a reason code), `session.close` (reason,
  duration, who ended it), `session.terminate`, `file.upload` and `file.download` (name and size). Keystrokes and
  clipboard contents are never recorded.
- `GET /api/v1/remote/info` (operators/admins): remote engine address, upload/download limits and whether
  drives are available, so the tab can show limits.

**Deploy**

- `deploy/docker-compose.yml`: the server reaches remote engine as `remote engine:4822` on the `backend`
  network (remote engine still has no published port). remote engine gets a tmpfs `/tmp` (size
  `PITIKA_ENGINE_DRIVE_TMPFS_SIZE`, default 1g) for per-session drives, so they vanish with the
  container. Upload/download limits are passed through.
- CSP: `img-src` gained `blob:` (the browser remote client's fallback image decoding in browsers
  without `createImageBitmap`). Nothing else changed.

## Configuration (all optional)

| Variable                                | Default     | Meaning                                                                                     |
| --------------------------------------- | ----------- | ------------------------------------------------------------------------------------------- |
| `PITIKA_ENGINE_HOST`                    | `127.0.0.1` | remote engine address (Compose: the remote engine)                                          |
| `PITIKA_ENGINE_PORT`                    | `4822`      | remote engine port                                                                          |
| `PITIKA_ENGINE_CONNECT_TIMEOUT_SECONDS` | `15`        | Reach remote engine and finish the handshake within this time                               |
| `PITIKA_REMOTE_MAX_SESSIONS_PER_USER`   | `5`         | Open RDP/VNC/Telnet sessions per user (separate from SSH)                                   |
| `PITIKA_ENGINE_DRIVE_ROOT`              | `/tmp`      | Folder **inside the remote engine container** for per-session drives; `""` turns drives off |
| `PITIKA_ENGINE_DRIVE_LOCAL_DIR`         | (unset)     | Same folder as the server sees it (shared volume), so finished drives are deleted           |
| `PITIKA_REMOTE_MAX_UPLOAD_MB`           | `200`       | Largest single upload                                                                       |
| `PITIKA_REMOTE_MAX_DOWNLOAD_MB`         | `2048`      | Largest single download                                                                     |

## Decisions

- **the browser remote client 1.6.0 from npm (exact pin, Apache-2.0).** Apache does not publish the
  JS library to npm itself. The `the browser remote client@1.6.0` package (published 2026-11-23 by a
  community maintainer) contains the official 1.6.0 modules concatenated, plus an ES module
  `export default`. Its `dist/esm/remote-common.js` was compared against the official
  `remote-client-1.6.0` source release (checksum-verified): same code. The ASF GPG signature
  was not checked. Local TypeScript types live in `apps/web/src/types/the browser remote client.d.ts`
  (the `@types` package does not match the default export). No other new dependency.
- **The server speaks the remote display protocol directly** (`protocol.ts`: streaming parser with
  code-point lengths and size limits, encoder). No remote engine Java web app, no remote-lite.
- **Credentials optional** for remote engine protocols: Windows and many VNC servers show their own
  login; a wrong or missing password is answered with the tab's sign-in prompt.
- **Drives live inside remote engine**, not the server: remote engine writes the files, so the folder has to be
  in its filesystem. Compose gives it a tmpfs; from source the container's `/tmp` works.
- **Upload goes through the remote engine file stream**, not a separate HTTP endpoint (the
  ARCHITECTURE table had planned `POST /sessions/:id/files`); one path, same limits and audit.
- **Separate session limit** for remote desktops so SSH tabs and RDP tabs do not starve each
  other.

## Follow-up (2026-11-28): "the remote window freezes after Upload or sending the clipboard"

Found during real-host testing with the real remote engine 1.6.0 and a Windows 11 PC: after **Send** on the
clipboard (the "Clipboard sent…" notice appeared) or an **Upload**, the picture stopped
updating while the status still said Connected.

**Root causes found**

1. **The tab never noticed a dead tunnel.** `remote engine.Client` only hooks its tunnel's
   `oninstruction`; it ignores the tunnel's `onerror`/`onstatechange`. Whenever the WebSocket
   closed or the browser remote client closed it itself, the panel kept showing "Connected" over the
   last frame: the "freeze". Now the panel watches the tunnel (Disconnected + auto-reconnect,
   "Connection unstable" on silence).
2. **Uploads broke the tunnel.** remote engine 1.6.0 acknowledges the `file` instruction itself
   ("OK (STREAM BEGIN)", `src/protocols/rdp/upload.c`) and then every blob. `remote engine.BlobWriter`
   treats every ack as "send the next chunk", so the extra first ack starts a second read on the
   same `FileReader`. With a busy RDP screen the next ack arrives while that read is still running,
   `readAsArrayBuffer` throws `InvalidStateError` inside the WebSocket message handler, and
   the browser remote client closes the tunnel with "The object is in an invalid state." (reproduced
   with the real library in `upload.test.ts`, and end-to-end with real the browser remote client,
   the real server and a engine-like fake). Replaced by `upload.ts`: wait for remote engine's first ack,
   exactly one blob in flight, no parallel reads, one `end`, uploads queued one at a time.
3. **Every notice resized the remote desktop.** The notice line, the Clipboard box and the
   transfers list were rows above the screen, so showing them shrank it and sent an RDP
   display-update resize (the screenshot shows the desktop scaled down to the new, narrower
   size). Each resize makes Windows re-layout the desktop, and remote engine 1.6.0 has open bugs around
   resizes (e.g. REMOTEAMOLE-2183, remote engine crashing when the browser window is resized). Now those
   float over the screen, and only real size changes are sent (see Scaling). If a PC still has
   trouble, set the connection's **Resize** to "Reconnect at the new size" or "Keep the first
   size and scale".
4. **remote engine hanging up was reported as success.** If remote engine's connection process exits without a
   word (a crash), the server closed the WebSocket with status 0, which the browser remote client
   treats as a clean close. Now the browser gets an error ("The remote desktop service (remote engine)
   dropped the connection unexpectedly. Check the remote engine container log.", status 0x0203) and the
   audit log's `session.close` reason says so. A normal `disconnect`/`error` from remote engine still
   closes quietly.

Also: keyboard focus goes back to the screen after Send, Upload, Fit and the keys bar, and held
keys are released on the remote side when the screen or the window loses focus (no stuck
Ctrl/Alt).

The server relay itself was checked against remote engine/the browser remote client 1.6.0 behaviour and was
correct: acks for client streams are forwarded, stream indexes for each direction are tracked
separately, lengths are counted in code points, the internal ping is answered locally, and
backpressure pauses/resumes remote engine reads. New integration tests pin that down with a fake remote engine
that behaves like the real one (frames on its own, upload acks with remote engine's exact messages,
no clipboard acks, non-ASCII clipboard text and mimetypes).

**Not verifiable here:** a real remote engine/Windows pair. If the freeze still happens, the tab should
now say Disconnected (with the reason) instead of freezing; check
`docker logs pitika-engine` and the audit log's `session.close` reason, and try Resize = "Keep
the first size and scale" on the connection.

## Testing on pitika-host

remote engine is already running there (`pitika-engine`, `127.0.0.1:4822`), which matches the defaults,
so no env vars are needed.

```bash
cd ~/projects/PitikaConsole
git fetch origin
git checkout phase-3-remote engine
git pull
pnpm install                 # new web dependency: the browser remote client 1.6.0
pnpm build:shared
pnpm --filter @pitikaconsole/server dev     # terminal 1 (restart it)
cd apps/web && pnpm exec vite --port 5174 --force   # terminal 2 (restart with --force once)
```

From your PC keep the SSH tunnel (`ssh -L 5174:127.0.0.1:5174 admin@192.168.1.129`) and
open <http://localhost:5174>. Unlock the vault if the connection uses a saved credential.

Check remote engine first: `docker ps --filter name=pitika-engine` should show it Up with
`127.0.0.1:4822->4822/tcp`. remote engine connects to the targets itself, so the targets must be
reachable **from inside the container** (a LAN IP such as `192.168.1.x` is fine; `127.0.0.1`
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
   from the keys bar, copy text both ways (Clipboard → Send several times: the screen keeps
   updating and keeps its size), resize the tab.
5. Focus and Full screen: **Focus** (or Ctrl+Alt+Enter) and **Full screen** in the toolbar;
   move the pointer to the top edge for the floating bar, try **Keys** → Ctrl+Alt+Del, **Exit**,
   Esc in Full screen, Ctrl+Alt+Enter again. The desktop should resize once to the new size.
6. File transfer: tick **File transfer drive**, reconnect, upload a file (try a few MB and
   several files at once), open "This PC" → **PitikaConsole** on Windows; copy a file into its
   **Download** folder to get it in the browser. The screen should keep updating meanwhile.
7. Sessions page: the RDP session is listed; **End** closes it with a message in the tab.

**VNC** (for example on pitika-host itself or another Linux VM)

```bash
sudo apt install x11vnc xvfb
x11vnc -create -forever -passwd 'choose-one' -rfbport 5900   # or TigerVNC / a NAS / Proxmox VM console
```

Add a **VNC** connection on port 5900 with a credential whose password is the VNC password
(username only if the server asks for one). If the target is pitika-host itself, use its LAN IP
`192.168.1.129`, not 127.0.0.1.

**Telnet** — a switch/router/old device, or a throw-away test server:
`sudo apt install busybox && sudo busybox telnetd -F -p 2323 -l /bin/login` (stop it with Ctrl+C
afterwards; Telnet is unencrypted). Add a **Telnet** connection on that port; with a credential
the login is typed automatically when the prompts match the default regexes.

**Docker Compose** (optional, the full stack): `cd deploy && docker compose up -d --build`.
The server then talks to `remote engine:4822` inside the network and drives use the remote engine tmpfs. On
pitika-host stop the stand-alone `pitika-engine` first only if you want to avoid two remote engine
containers (they do not conflict: the Compose one has no published port).

## Results (2026-11-28, Node 24, pnpm 12.23.0)

- `pnpm lint` (eslint + prettier), `pnpm typecheck`, `pnpm build`: pass.
- `pnpm test`: **222 passed** (server 120, web 59, shared 33, deploy 10).
  - Server: parser/encoder unit tests, parameter builder tests (mapping per protocol, allowlist,
    drive path, size/timezone checks), and integration tests against an in-process **fake
    remote engine** (handshake and parameter mapping, relay both ways, token reuse 401, bad Origin 403,
    viewer 403, locked vault 423, session limit, logout closes the tunnel, remote engine unreachable →
    clear error and audited failure, upload limit/drive rules).
  - Web: the remote tab opens exactly one session under StrictMode and disconnects on close,
    error + Reconnect, failed session request; chooser enables RDP/VNC/Telnet (without a
    credential) but not SSH without one; device form option fields.
- `pnpm audit --audit-level=high`: no high/critical. (One moderate, the existing esbuild
  advisory under `drizzle-kit`, dev only.)
- Vite dev mode starts and serves the app and the remote module.

### Follow-up results (2026-11-28, after the freeze report)

- `pnpm lint`, `pnpm typecheck`, `pnpm build`: pass. `pnpm audit --audit-level=high`: no
  high/critical (same moderate dev-only esbuild advisory).
- `pnpm test`: **242 passed** (server 125, web 74, shared 33, deploy 10). New: uploader unit
  tests plus a test showing the stock `BlobWriter` throwing under remote engine's ack order; panel tests
  for tunnel loss/instability, overlays not resizing, focus returning, uploads one blob per ack,
  resize de-duplication, Focus/Full screen/Ctrl+Alt+Enter (StrictMode); AppShell hiding its
  chrome in Focus; SSH Focus; server tests with a engine-like fake (upload acks, display keeps
  flowing, non-ASCII clipboard both ways, remote engine hang-up reported as an error, normal remote engine
  disconnect); `resizeMethod` schema/params. The panel and server tests fail on the previous
  code.
- Vite dev mode serves every changed module.

## Not verified here (no Docker, remote engine or remote targets on the build machine)

- A real remote engine 1.6.0 handshake. The fake remote engine follows the 1.6.0 source (`VERSION_1_5_0`,
  `select`/`args`/`connect`/`ready`), but real remote engine behaviour still needs the pitika-host test.
- Actual RDP/VNC/Telnet sessions: NLA/TLS negotiation, ignore-cert, display-update resizing,
  colour depth, keyboard layouts, audio, the admin console session.
- Drawing and input in a real browser (jsdom has no canvas): scaling, mouse/touch, on-screen
  keyboard, clipboard permission behaviour per browser.
- RDP drive redirection: the drive appearing on Windows, uploads landing there, Download-folder
  transfers, and the limits with real file sizes.
- Docker Compose with the tmpfs drive folder.

## Known gaps

- Per-session drive folders are deleted only when `PITIKA_ENGINE_DRIVE_LOCAL_DIR` points at the
  same folder (shared volume). Otherwise they stay in remote engine's `/tmp` until the container
  restarts (Compose uses tmpfs, so they are in memory and capped by its size).
- No file transfer for VNC (remote engine does not support it) or Telnet; no SFTP-over-RDP.
- Text clipboard only (no images or files through the clipboard).
- No session recording (planned for Phase 6), no RDP gateway, no multi-monitor, no audio input
  (microphone), no printing.
- Reconnecting starts a new remote engine connection; an RDP session usually resumes on Windows, VNC
  and Telnet start fresh.
- Remote keyboard layout must match the target's layout setting for non-US keyboards.
