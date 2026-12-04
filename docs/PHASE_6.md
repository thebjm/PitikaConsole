# Phase 6, part A: UI polish

Phase 6 in the plan is "discovery scan, importers, command palette, session recording playback,
tab restore, themes, responsive/mobile layout, PWA". It is split into two PRs:

- **Part A (PR #7, merged):** command palette, tab restore, themes, responsive/mobile layout, PWA.
- **Part B (PR #8):** network discovery scan, importers, session recording and playback. See
  [Part B](#phase-6-part-b-discovery-importers-session-recording) below.

No new dependencies. One new database table (`user_preferences`); its migration runs by itself
when the server starts.

## What was built

### Command palette

- **Ctrl+K** (Cmd+K on a Mac) or the search button in the header. Inside a terminal or a remote
  screen Ctrl+K belongs to the remote shell (bash: cut to end of line), so the palette uses
  **Ctrl+Shift+K** there; that works everywhere.
- Finds: connections (`SSH: nas`, `RDP: pc`, `Web: router`, services), devices (edit / view),
  open tabs (a tab switcher, handy on a phone), pages (Devices, Credentials, Sessions, Users,
  Audit log, Settings, Account security, Server, Welcome, New device) and actions (theme
  dark/light/system, Focus mode for the current session tab, Lock vault, Sign out).
- Same rules as the menus and the connect chooser (one shared `connectionBlockReason`):
  viewers see sessions greyed out with "Viewers can't open sessions"; missing credentials say
  "No credential: pick one in Edit device"; admin pages and Lock vault only for admins; New
  device, Credentials and Sessions only for operators and admins.
- Fuzzy matching (letters in order; prefixes, whole words and runs score higher; host names and
  tags count). Arrow keys, Home/End, Enter, Esc. Usable items before greyed-out ones.
- Recent items: the last 10 things opened from the palette are shown first with an empty query
  (saved per user; items that no longer exist are skipped).

### Tab restore

- The dockview layout is saved per user (debounced) on the server, with a copy in this
  browser's localStorage (`pitika.layout.<userId>`) so a reload right after a change doesn't
  lose it; the newer copy wins.
- After a reload or the next sign-in the tabs come back where they were:
  - pages (Devices, Audit log, Edit · device, Settings, …) as they were;
  - **SSH, RDP/VNC/Telnet, web and services tabs as "Reconnect" placeholders**. Nothing connects
    until the user clicks Reconnect; the real tab then replaces the placeholder in the same spot.
  - SFTP tabs are dropped (they belong to a live SSH session).
- A deleted device or connection shows "This connection no longer exists" with Close tab. A
  viewer's restored SSH tab says why it can't reconnect.
- Only panel ids, titles and whitelisted params (`connectionId`, `deviceId`, `protocol`, `kind`,
  `label`) are kept; session ids, tickets and form drafts never are. Layouts over 48 KiB are not
  saved. Floating/popout groups are not restored.
- Settings → Tabs: turn restoring off, or "Forget saved tabs".
- StrictMode-safe: dockview fires `onReady` once; the restore runs there, the API stays in a ref
  and the tab area waits for the preferences to load before mounting.

### Themes and terminal settings

- Settings page (user menu → Settings, or the palette): **theme** follow system / dark / light;
  **accent** Sky (default), **Pitika neon** (from the logo: navy background in dark mode, neon
  cyan highlights, yellow underline on the active tab), Emerald, Violet, Amber, Teal.
- **SSH terminal** colours (follow the app, Pitika, classic dark/light, Solarized dark/light) and
  **font size** 10–24 px with a live preview. Open terminals change immediately.
- Saved per user on the server (`GET/PUT /api/v1/me/preferences`), applied right after sign-in;
  the sign-in screen uses the last look picked in this browser. The header theme toggle still
  works. "Follow system" tracks the OS setting live. The browser's theme-color follows too.
- CSP unchanged: accents are CSS variables (`html[data-accent]` remaps Tailwind's sky palette),
  swatches and the preview are inline SVG.

### Phone and tablet layout

- Breakpoints: phone < 768 px, tablet 768–1023 px, desktop ≥ 1024 px (Tailwind `md`/`lg`).
- Phone: the device list is a drawer (Devices button, dimmed backdrop, closes after opening
  something); every tab shares **one tab strip** that scrolls sideways; drag-to-split is off (a
  long press would start a drag); restored split layouts are merged into one strip.
- Tablet/desktop: the same button hides or shows the sidebar (and its icon strip). The strip,
  the pin and auto-hide are described in [SIDEBAR.md](SIDEBAR.md).
- Touch: bigger menu items, buttons and dockview tab/close targets on coarse pointers; dialogs
  and the palette fit the screen width.
- Tables (Devices, Audit, Users, Services, Sessions, SFTP) scroll sideways inside their panel;
  the Services details drawer overlays the table on narrow screens.
- Remote tabs keep the touch keyboard and special-keys bar from Phase 3.

### Installable app (PWA)

- Manifest with `id`, name, standalone display, theme colour and the logo icons (192, 512,
  apple-touch).
- A small hand-written service worker (`apps/web/sw/sw.js`), only in production builds:
  - precaches the app shell (`index.html`), hashed `/assets/*`, brand icons, the manifest and
    favicon; the build fills in the list and a version hash;
  - page loads: network first, the cached shell only when offline;
  - **never** handles `/api/*`, `/proxy/*`, `/sw.js`, WebSockets, non-GET, cross-origin requests
    or frame loads (web tabs); only complete same-origin `200` answers are cached.
- New version: the new worker waits and the app shows **"New version of PitikaConsole —
  Reload / Later"**. Reload switches to it and reloads once.
- The server now sends `Cache-Control: no-cache` for `index.html`, `sw.js` and other unhashed
  files and `public, max-age=31536000, immutable` for hashed assets.

## Decisions

- **Server-side preferences** (one JSON document per user) instead of localStorage only, so the
  look and tabs follow the user across browsers; the layout also has a local copy. Not audited
  (UI state, not an action on a device).
- **Placeholders, not auto-reconnect:** opening SSH/RDP silently after a reload would surprise
  the user and could hit a locked vault, a changed host key or the session limit.
- **Ctrl+Shift+K inside sessions:** keeps Ctrl+K for the remote shell.
- **No new dependencies:** the fuzzy matcher is 30 lines; the service worker is ~120 lines of plain
  JS (vite-plugin-pwa/Workbox would have added a large tool chain for the same few rules).
- **No maskable icon:** the logo has artwork up to the edges; a maskable icon would crop it, and
  the design is kept unchanged. Android shows the normal icon on a white disc.
- **Rose accent dropped** in favour of Teal: rose is the error colour.
- **No service worker in `vite dev`:** it would cache dev modules. Test PWA on a production build.

## Known gaps

- Floating/popout dockview groups and tab-group chips are not restored.
- The palette doesn't search inside services or SFTP folders, and has no per-command shortcuts.
- The tab layout saves after each change; with two browsers open for the same user the last one
  to change wins.
- Phone: split views are turned off; dockview drag is off on phones.
- PWA: no offline data (by design); push notifications and share targets aren't used.
- Part B items: discovery scan, importers, recordings.

## Tests

405 tests (server 194, web 145, shared 56, deploy 10). New in this part:

- palette items and filtering, role rules (admin/operator/viewer, missing credential, Focus mode
  only for session tabs), fuzzy ranking, recent items, shortcut rules (Ctrl+K vs Ctrl+Shift+K);
  palette UI: search, keyboard, Enter opens, blocked items don't run;
- tab restore serialisation (placeholders, whitelisted params, dropped SFTP, empty groups,
  idempotent, size limit, phone merge), restoring in a StrictMode dockview without connecting,
  restore off → Welcome; RestorePanel reconnect in place, deleted connection, viewer blocked;
- preferences store: load applies theme/accent/terminal, debounced and batched PUT, first
  sign-in keeps the local look, offline fallback, local layout copy, sign-out reset; theme
  resolution; server routes: defaults, partial merge, per-user isolation, viewer can write,
  anonymous 401, CSRF 403, unknown key 400, oversized 400/413, cache headers;
- service worker: runs the real `sw.js` in a sandbox and checks `/api`, `/proxy`, cross-origin,
  POST, frame and document navigations, assets, icons and what gets cached; precache list;
- layout breakpoints; phone drawer with backdrop and Ctrl+K in the app shell.

Also checked: lint, Prettier, typecheck, production build (`dist/sw.js` with 19 precached files),
`pnpm audit --audit-level=high` (clean; 1 moderate as before), the built server serving
`/sw.js`, the manifest and hashed assets with the right cache headers and the migration
creating `user_preferences`, and `vite` dev serving the new modules.

## Test on pitika-host

Nothing new to install (`pnpm install` is only needed if `pnpm-lock.yaml` changed; it didn't).

```bash
cd ~/projects/PitikaConsole
git fetch origin
git checkout phase-6a-polish
git pull
pnpm build:shared
# restart the API (Ctrl+C in its terminal first); the new migration runs on start
pnpm --filter @pitikaconsole/server dev
# second terminal: restart vite with --force (new modules)
cd apps/web && pnpm exec vite --port 5174 --force
```

From your PC keep the tunnel `ssh -L 5174:localhost:5174 admin@192.168.1.129` and open
exactly **http://localhost:5174**. Unlock the vault, then:

1. Ctrl+K → type a device name → Enter opens it. In an SSH tab press Ctrl+K (goes to bash),
   then Ctrl+Shift+K (palette). Try as a viewer: sessions are greyed out.
2. User menu → Settings: pick Pitika neon in dark mode, change terminal colours and font size
   with an SSH tab open.
3. Open Devices, an SSH tab and a web tab, split one to the side, reload the page: the tabs come
   back, connections show Reconnect. Delete a test connection and reload: "no longer exists".
4. Sign out and in as another user: their own tabs and theme.

### Phone layout

The phone probably can't reach 192.168.1.129 (VMware NAT network), and the dev server only
listens on the server's localhost. Ways to test, easiest first:

- **Chrome DevTools device mode on your PC** (F12 → Toggle device toolbar, Ctrl+Shift+M; pick a
  Pixel or set 390 × 844, and enable touch). Reload after switching so the phone layout starts
  fresh.
- **Real Android phone over USB** (no network changes): turn on USB debugging on the phone,
  connect it to your PC, open `chrome://inspect/#devices` in Chrome on the PC → Port
  forwarding → add `5174` → `localhost:5174` → enable. On the phone open
  **http://localhost:5174**. Traffic goes phone → USB → PC → SSH tunnel → pitika-host, and
  localhost counts as a secure origin.
- **Over Wi-Fi** needs PitikaConsole reachable on the LAN the proper way: the production
  Compose stack with Caddy HTTPS (`PITIKA_SITE_ADDRESS`, a certificate the phone trusts), 2FA on,
  and the VM on bridged networking (or a VMware NAT port forward). Don't bind the dev server to
  `0.0.0.0` over plain HTTP.

### Installable app (PWA)

The service worker only exists in a production build:

Stop the dev API first (both use port 8080), then:

```bash
cd ~/projects/PitikaConsole
pnpm build
PITIKA_WEB_DIST_DIR=$PWD/apps/web/dist pnpm --filter @pitikaconsole/server start
```

Tunnel port 8080 (`ssh -L 8080:localhost:8080 admin@192.168.1.129`) and open
**http://localhost:8080** on your PC (or forward 8080 the same way for the phone). Chrome shows
an Install icon in the address bar (Android: ⋮ → Install app / Add to Home screen). DevTools →
Application → Service workers / Cache storage shows `pitika-shell-<version>`, and Network shows
`/api` requests never coming "from service worker". Rebuild and restart to see the "New
version" prompt. Over a plain-HTTP LAN IP the app works but can't be installed; that needs
HTTPS.

# Phase 6, part B: discovery, importers, session recording

The rest of Phase 6. No new dependencies. One migration (`0004`: `app_settings`,
`session_recordings`) runs by itself when the server starts. Two new settings live in the
database and are changed by admins on the Recordings page: the recording mode and retention, and
whether discovery may scan public ranges.

## What was built

### Network discovery (user menu → Network discovery; palette "Discovery")

- Admins and operators only. Viewers get 403, and the menu hides the page from them.
- Enter a CIDR (`192.168.1.0/24`), a range (`192.168.1.10-192.168.1.50` or
  `192.168.1.10-50`) or one IPv4 address. **At most 1024 addresses (a /22).** Network and
  broadcast addresses are skipped for blocks of 4 addresses or more.
- **Private ranges only** by default: 10/8, 172.16/12, 192.168/16, 100.64/10 (CGNAT),
  169.254/16 and 127/8. Both ends must be in the same block. An admin can allow public ranges on
  the Recordings page ("Allow discovery scans of public (internet) address ranges"); only scan networks
  you are allowed to scan.
- **The server runs the scan**, so it sees pitika-host's network. It uses plain TCP connects only:
  no ICMP, no raw sockets, no root. Default ports: 22, 23, 80, 443, 445, 3389, 5900, 5985, 5986,
  8080, 8443, 2375, 2376 and 9090 (edit the list per scan, up to 32 ports). Limits: 64 connects
  at a time, 800 ms timeout, at most 400 new connects a second. Each user can run one scan at a
  time and the server two in total. Starting scans is rate-limited (20 a minute).
- **Details phase** for hosts that answered: optional reverse DNS, the SSH banner, and the HTTP(S)
  page title and `Server` header. Redirects are **never followed**; a redirect is shown as
  "Redirects to …". At most 64 KiB is read, 8 hosts at a time, with a 2 s timeout.
- Progress is polled every second, and a running scan can be cancelled. Results stay in server
  memory for an hour (the last 20 scans) and are not written to the database.
- In the results table, hosts that are already in the inventory (same address or DNS name) get
  an **In inventory** badge. Tick rows, choose a group (existing, or a new name) and press
  **Add N as devices**. Suggested connections: SSH 22, RDP 3389, VNC 5900, Telnet 23, and Web
  with the scheme and port that answered and start page `/`. The OS is guessed from the
  ports and banners. No credentials are attached.
- Audited: `discovery.scan.start` (range, ports), `discovery.scan.finish` (state, hosts
  scanned, hosts found) and `inventory.import` with source `discovery`.

### Importers (user menu → Import devices; palette "Import")

Admins and operators. Pick a format, upload (or paste) the file, then **Preview**. Nothing is
written until **Import**. **Dry run** reports what would happen.

| Format         | What is read                                                                                                                |
| -------------- | --------------------------------------------------------------------------------------------------------------------------- |
| CSV            | `name,host,group,os_type,tags,favorite,notes,protocol,port,username,options_json`; one row per connection (template button) |
| OpenSSH config | `Host` (no wildcards), `HostName`, `Port`, `User`, the first `ProxyJump` hop → jump host                                    |
| mRemoteNG      | `confCons.xml`: folders → groups ("Parent / Child"), RDP/VNC/SSH2/Telnet/HTTP(S) connections, ports, usernames              |
| Remmina        | One or more `.remmina` files: RDP, VNC, SSH/SFTP, WWW; `group=` → group                                                     |
| PuTTY          | A `.reg` export: `reg export HKCU\Software\SimonTatham\PuTTY\Sessions putty.reg` (SSH and Telnet sessions)                  |
| remote engine  | `user-mapping.xml`: every connection with its protocol, host, port and username                                             |

- **Passwords are never imported or read into anything.** Imports never create credentials.
  The preview counts the passwords it skipped ("3 password(s) in the file were skipped"). Saved
  mRemoteNG passwords are encrypted by mRemoteNG and are skipped too; a file with full-file
  encryption has to be saved without it first.
- **Usernames:** if exactly one saved credential has that username, it is selected for the
  connection. You can change the pick in the preview. Otherwise the username goes into the
  device notes ("Usernames from import (attach a credential): ssh: root") so a credential can
  be attached later. (Decision: no empty "username-only" credentials, which would clutter the
  vault.)
- **Duplicates:** a row whose host and name match an existing device is marked "exists", and a
  repeated row inside the file is marked "repeated". Both are unticked, and "Skip devices that
  already exist" is on by default.
- Rows with errors (no host, a bad port, an unknown protocol) are shown with the reason and
  cannot be ticked. Limits: 500 devices per import and 4 MB of text per file. The XML reader
  refuses `DOCTYPE`/`ENTITY` (no XXE).
- Groups are matched by name, or created at the top level. A "Group for rows without one" can be
  chosen.
- Audited as `inventory.import` (source, created, skipped, groups created).
- **CSV export** (admins): user menu → "Export inventory (CSV, no secrets)", or the button on
  the Import page (`GET /api/v1/export?format=csv`). It uses the same columns as the import, so
  it round-trips. Cells starting with `= + - @` are prefixed with `'` so spreadsheets don't run
  them.

### Session recording and playback (user menu → Recordings)

- **Off unless an admin turns it on.** The Recordings page has a global mode:
  - **Off**: nothing is recorded.
  - **Per connection** (default): only connections where an admin ticked **Record sessions** in
    the connection options (SSH, RDP, VNC, Telnet).
  - **Every session**.

  Only admins can tick the option; the server refuses it from anyone else (403, audited).
  Imports drop it.

- **Users always know:** a red **REC** badge shows in the session tab's toolbar and in the
  full-screen bar while recording.
- **SSH**: the terminal output is written as an
  [asciicast v2](https://docs.asciinema.org/manual/asciicast/v2/) file (`<id>.cast`, mode 0600) in `PITIKA_RECORDING_DIR` (default `<PITIKA_DATA_DIR>/recordings`). **Output only:
  keystrokes are never recorded**, because they include passwords typed at sudo or login
  prompts (anything the remote side echoes back is in the output, as on screen). Resizes are
  recorded.
- **RDP / VNC / Telnet**: remote engine writes the recording itself. Because remote engine runs in its own
  container, it needs a folder shared with the server (see the pitika-host steps below):
  - `PITIKA_ENGINE_RECORDING_DIR`: the folder as remote engine sees it, e.g. `/recordings`.
  - `PITIKA_RECORDING_LOCAL_DIR`: the same folder as the server sees it.

  Without both, recording RDP/VNC/Telnet is unavailable and the Recordings page says why. remote engine
  is told `recording-path`, `recording-name` (`<id>.remote`, chosen by the server) and
  `create-recording-path`, and never `recording-include-keys`, so no key events are recorded.

- **Playback** opens in a tab ("Replay · device"):
  - **SSH**: the built-in player on xterm.js has play/pause, speed (0.5×–8×) and a seek slider.
    Idle gaps longer than 2 s are shortened.
  - **RDP/VNC/Telnet**: the browser remote client `remote engine.SessionRecording` has play/pause and
    seek. Download is available too.
- **Who sees what:** admins see all recordings and can delete them (`recording.delete`
  audited). Operators see only their own. Viewers see none. Every file view/download is
  audited (`recording.view`).
- **Open from the audit log:** `session.open` / `session.close` rows carry the recording id and
  get a **Play recording** button.
- **Retention**: recordings older than N days (default 30) are deleted every hour and when the
  setting changes (`recording.cleanup` audited). **Size caps:** `PITIKA_RECORDING_MAX_MB`
  (default 100) per SSH recording; past it, recording stops with a marker and the status
  becomes "Size limit reached". `PITIKA_RECORDING_MAX_TOTAL_MB` (default 10240) for all
  recordings; above it, new sessions are not recorded. Rows left "recording" by a crash are
  settled when the server starts.

## Decisions

- Discovery results live in memory only: they are a snapshot of the network, not inventory.
- TCP connect only: works without root inside a container, and does no ICMP or SYN scanning.
- Importers parse on the server (one parser per format, shared validation). The browser only
  shows the preview, so nothing secret goes through extra code paths.
- Usernames go in notes or match an existing credential. No placeholder credentials.
- PuTTY uses a `.reg` export because PuTTY keeps sessions in the Windows registry.
- The asciicast player is written on the existing xterm.js (about 200 lines) instead of adding
  `asciinema-player`, so there are no new dependencies.
- Recording files are named by the server (UUIDs), never from user input. The metadata table
  has no foreign keys, so recordings outlive a deleted device or user, until retention removes
  them.

## Known gaps

- Discovery: no ICMP ping sweep, mDNS or nmap integration (from the plan), and no IPv6/ULA
  ranges (IPv4 only).
- Importers: OpenSSH `Match`/`Include` are not evaluated, and only the first `ProxyJump` hop is
  used. No JSON importer (JSON export exists). mRemoteNG files with full-file encryption can't
  be read.
- RDP/VNC/Telnet recordings can be played only after the session ends (remote engine finishes the file),
  and that player has no speed control. remote engine recording was tested only against the fake remote engine
  in the test suite (the build machine has no Docker). It needs checking on pitika-host with the
  real remote engine.
- Recordings are not encrypted at rest. They rely on folder permissions (0600 files for SSH).
- Port probes and banners were tested against local test listeners, not a real LAN.

## Tests

- 477 tests: shared 74, server 230, web 163, end-to-end 10.
- Discovery: CIDR/range parsing, the 1024 cap, private-only and the admin override, port
  probes against local listeners, rate limiting, cancel, RBAC, audit, the inventory badge and
  import.
- Importers: every format with fixtures, including malformed files, XXE refusal, password
  skipping, dedupe, dry run, credential matching, RBAC and CSV round-trip.
- Recording: the asciicast writer/reader, size caps, retention, RBAC and audit, the SSH
  integration test recording a real session, and remote engine params only when configured (fake remote engine).
- Web: the player engine (play, pause, speed, seek, idle cap, input skipped), the discovery,
  import and recordings pages, the Record option (admin only), audit **Play recording**, and
  StrictMode double mounts.
- `vite` dev server smoke: the new modules served, and migration 0004 created both tables.

## Test on pitika-host (part B)

```bash
cd ~/projects/PitikaConsole
git fetch origin
git checkout phase-6b-discovery-import-recording
git pull
pnpm build:shared
# restart the API (Ctrl+C first); migration 0004 runs on start
pnpm --filter @pitikaconsole/server dev
# second terminal
cd apps/web && pnpm exec vite --port 5174 --force
```

Tunnel from your PC as before (`ssh -L 5174:localhost:5174 admin@192.168.1.129`), open
**http://localhost:5174** and unlock the vault.

1. **Discovery**: user menu → Network discovery → `192.168.1.0/24` → Scan. pitika-host should
   show as In inventory. Tick a new host → Add as devices → it appears under "Discovered". Try
   `8.8.8.0/24` (refused as public) and `10.0.0.0/16` (too big).
2. **Import**: Import devices → CSV template → fill in two rows → Preview → Dry run → Import.
   Paste a small `~/.ssh/config`. If you have mRemoteNG on your PC, upload `confCons.xml`: the
   preview should say how many passwords were skipped.
3. **SSH recording**: Recordings page (as admin): leave "Per connection" on. Edit the
   pitika-host SSH connection → tick **Record sessions** → open SSH: the REC badge shows. Run a
   few commands and close the tab. Recordings → Play: try pause, 4× and dragging the slider.
   Audit log → session.close row → Play recording.
4. **RDP/VNC recording (optional, needs the remote engine change below)**: tick Record sessions on the
   Windows RDP connection and connect: REC shows. Disconnect, wait a few seconds, then
   Recordings → Play.

### Optional: let remote engine save RDP/VNC/Telnet recordings

remote engine runs in its own container and can only write inside it, so the server can't read its
recordings unless both see the same folder. This is the only part that needs a change outside
the app; SSH recording works without it. It is a folder plus a container flag, not a system
setting.

1. Check which user remote engine runs as, and the image tag you run:

   ```bash
   docker exec pitika-engine id
   docker inspect -f '{{.Config.Image}}' pitika-engine
   id
   ```

2. Create the folder. If remote engine's uid is the same as `admin`'s (both are usually 1000), no
   sudo is needed:

   ```bash
   mkdir -p ~/pitika-recordings && chmod 700 ~/pitika-recordings
   ```

   If the uids differ, let remote engine's uid write and your group read:
   `sudo mkdir -p /srv/pitika/recordings && sudo chown <engine-uid>:$(id -g) /srv/pitika/recordings && sudo chmod 2770 /srv/pitika/recordings`,
   then use that path below.

3. Recreate the container with the same name, the same localhost-only port and restart policy,
   plus the volume (use the image tag from step 1 if it isn't `1.6.0`):

   ```bash
   docker rm -f pitika-engine
   docker run -d --name pitika-engine --restart unless-stopped \
     -p 127.0.0.1:4822:4822 \
     -v "$HOME/pitika-recordings:/recordings" \
     guacamole/guacd:1.6.0
   ```

   If you started remote engine with other flags before, such as a drive folder volume, add them
   again.

4. Start the API with the two variables:

   ```bash
   PITIKA_ENGINE_RECORDING_DIR=/recordings \
   PITIKA_RECORDING_LOCAL_DIR=$HOME/pitika-recordings \
   pnpm --filter @pitikaconsole/server dev
   ```

   The Recordings page then stops showing the "RDP/VNC/Telnet recording needs a folder shared with
   remote engine" hint.

For the Compose stack, `deploy/docker-compose.yml` has the matching lines commented out.

# Phase 6, part B follow-up: recording storage (folder, SFTP, SMB)

Added after part B testing: create the recordings folder from the Recordings page, choose
the location there, and allow a network drive, both SFTP and SMB.

## What was built

The Recordings page (admins) has a new **Recording storage** section:

- **Built-in folder on this server** (default): as before, `PITIKA_RECORDING_DIR` for SSH and
  the remote engine shared folder for RDP/VNC/Telnet.
- **Folder on this server**: type a full path or **Browse…** (a folder picker that lists the
  server's folders, not files). **Create folder** makes it with its parents (mode 0700).
  **Test** shows whether it exists, whether PitikaConsole can write there (a probe file is
  written and removed) and the free space. If it can't write, the message names the user the
  server runs as (for example `admin`): choose a folder that user owns or fix the
  permissions yourself; PitikaConsole never uses sudo. **A NAS or Windows share mounted on the
  server** (for example with `/etc/fstab` or `mount -t cifs`) works through this option too.
- **SFTP server**: pick an SSH connection from the inventory (add the NAS or backup box as a
  device with an SSH connection and a saved credential first) and a folder on it (relative
  paths start in that login's home). **Test** / **Create folder** as above. On the first test
  the server's host key is shown with its fingerprint; compare it and click **Trust this key**
  (the same trust-on-first-use rule as SSH tabs). A changed key is refused.
- **Windows share / NAS (SMB)**: server, share, folder in the share, a saved **password
  credential** (its username is the share login), optional domain/workgroup, port (445) and
  **Require SMB3 encryption** (on by default; turn it off only for an old NAS that can't
  encrypt). It uses Samba's `smbclient` on the server, so install it once:

  ```bash
  sudo apt install smbclient
  ```

  Without it the SMB option is disabled and the page shows that command. The server checks
  again every 30 s, so no restart is needed after installing it.

**How recordings get there:** sessions always record to the built-in folder first. When a
session ends (for RDP/VNC/Telnet, once remote engine has finished writing the file and its size stops
changing), the server moves the file to the chosen location: a rename or copy for folders, an
upload for SFTP/SMB, then a size check, then the staging copy is deleted. The list shows
**Stored in** for every recording, with "waiting to move", "moving…" or "move failed: reason".
If the location can't be reached, the file stays in the built-in folder (it still plays) and the
server retries after 30 s, 2, 10, 30 and 60 minutes. After 6 tries it is marked failed and
admins get a **Retry** button. A locked vault doesn't use up tries. The staging size caps still
apply.

**Playback, download, delete and retention** work wherever the file is: read from the folder,
streamed over SFTP, or fetched with smbclient to a temporary file that is streamed and then
deleted. Changing the location only affects new recordings; each recording remembers where it
was saved.

**Caps in the page:** "Stop a recording at (MB)" and "Keep all recordings under (MB)" can now be
set on the Recordings page (with the global mode and retention, which were already there).

### Settings precedence

| Setting                          | Recordings page                 | Environment (default)                                                         |
| -------------------------------- | ------------------------------- | ----------------------------------------------------------------------------- |
| Mode, retention days             | page value                      | built-in defaults (per connection, 30 days)                                   |
| Per-recording / total cap        | page value; empty = environment | `PITIKA_RECORDING_MAX_MB` (100), `PITIKA_RECORDING_MAX_TOTAL_MB` (10240)      |
| Storage location                 | page value                      | built-in folder                                                               |
| Staging folder (SSH)             | —                               | `PITIKA_RECORDING_DIR` (`<data dir>/recordings`)                              |
| remote engine shared folder      | —                               | `PITIKA_ENGINE_RECORDING_DIR` + `PITIKA_RECORDING_LOCAL_DIR`                  |
| smbclient path, transfer timeout | —                               | `PITIKA_SMBCLIENT_PATH` (`smbclient`), `PITIKA_STORAGE_TIMEOUT_SECONDS` (600) |

The staging and remote engine folders stay in the environment because remote engine's container mount is a
one-time change outside the app; the page shows both paths.

## Decisions

- SMB uses the maintained Samba `smbclient` instead of a JS SMB library (the npm ones were last
  updated in 2022 and lack SMB3 encryption). The password goes through a 0600 auth file in a
  private temp folder that is deleted right after, never argv or the environment.
- SFTP targets are inventory SSH connections, so host keys, credentials and jump-free reuse of
  the Phase 2 code come for free. A free host/user field was left out.
- "Move existing recordings" was not built: existing recordings keep their location and keep
  working.
- If deleting at the target fails, the recording row is kept (and the failure audited) instead
  of leaving an orphaned file.
- Migration 0005 adds the location and transfer state to `session_recordings`; existing rows
  become "Built-in folder / stored".

## Known gaps

- **SMB was tested only against a fake smbclient** (a script in the test suite that imitates
  smbclient's commands and output). The build machine has no Samba. It needs checking on
  pitika-host against a real share.
- remote engine recordings are still tested only against the fake remote engine.
- Moves run one at a time; very large RDP recordings over slow links take a while (the
  timeout is `PITIKA_STORAGE_TIMEOUT_SECONDS`).
- SMB free space comes from smbclient's `ls` summary, which some servers report loosely.
- Recordings are still not encrypted at rest; SMB without encryption also sends them in the
  clear.

## Tests (storage)

- 497 tests: shared 74, server 248, web 165, end-to-end 10.
- Path rules for folders, SFTP paths, SMB host/share/folder and smbclient quoting.
- Local folder: missing → Create folder (0700) → writable probe and free space; a file in the
  way; a permission error naming the server's user; the folder browser lists folders only.
- SFTP: against the in-process SSH test server: unknown host key → wrong fingerprint refused →
  trust → create, store, play back, delete; admin-only (403 for operators); audit entries.
- SMB: against a **fake smbclient** script: no password in arguments, auth file 0600 in a 0700
  folder and removed afterwards, `-m SMB3` and the encryption flag (or `-e` on old Samba), wrong
  password, missing encryption support, missing smbclient, line breaks refused; store, play
  back and delete through the API.
- Queue: target unreachable → stays in staging and still plays → backoff → failed after 6 tries
  (audited) → Retry; a locked vault doesn't use up tries; a changed target only affects new
  recordings.
- Web: picking a folder with Browse…, Create folder, Save, Retry on a failed move, the SFTP
  fingerprint and Trust this key, the smbclient hint, StrictMode double mount.
- Dev smoke: the server started on an empty data folder and applied migration 0005; vite served
  the new modules.
- The end-to-end `.gitignore` test now expects the anchored `/recordings/` rule (it still
  expected the bare rule that part B replaced, so it failed on the part B commit).

## Test on pitika-host (storage)

```bash
cd ~/projects/PitikaConsole
git pull
pnpm build:shared
# restart the API (Ctrl+C first); migration 0005 runs on start. Keep the two remote engine
# variables if you use RDP recording:
PITIKA_ENGINE_RECORDING_DIR=/recordings PITIKA_RECORDING_LOCAL_DIR=$HOME/pitika-recordings \
  pnpm --filter @pitikaconsole/server dev
# second terminal
cd apps/web && pnpm exec vite --port 5174 --force
```

Open **http://localhost:5174** through the tunnel and unlock the vault, then Recordings:

1. **Local folder**: Keep finished recordings in → Folder on this server → Browse… → pick your
   home folder → change the path to `/srv/pitika-archive` → **Create folder** (green,
   with free space) → **Save location**. Open an SSH session with Record sessions on, run a few
   commands, close it. Refresh: **Stored in** shows `Folder /srv/pitika-archive`;
   `ls -l /srv/pitika-archive` shows the `.cast` file. Play it. Try `/root/x` → Test: a clear
   permission message, no sudo.
2. **SFTP**: add a device with an SSH connection (another Linux box, or pitika-host itself at
   192.168.1.129 with your SSH credential). Storage → SFTP server → pick it → folder
   `pitika-sftp` → **Test** → compare the fingerprint (`ssh-keygen -lf
/etc/ssh/ssh_host_ed25519_key.pub` on that box) → **Trust this key** → **Create folder** →
   Save. Record a session, close it, check Stored in and play it. Delete it and check the file
   is gone on the server.
3. **SMB**: `sudo apt install smbclient` (within 30 s the SMB option is enabled). Save the
   share's user and password as a password credential. Storage → Windows share / NAS → server
   (for example your PC's IP), share, folder `PitikaConsole`, the credential → **Test** →
   **Create folder** → Save. Record a session, close it, check the file appears in the share and
   plays. If an old NAS refuses, untick Require SMB3 encryption and test again.
4. **Failure and Retry**: point the storage at an SFTP/SMB target, stop that server (or unplug
   it), record a session: it shows "waiting to move" and still plays. Bring the target back and
   click **Retry**: it becomes stored.
5. **RDP** (if the remote engine folder is set up): record an RDP session; a few seconds after it ends
   it moves to the chosen location.
