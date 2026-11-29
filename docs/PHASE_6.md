# Phase 6, part A: UI polish

Phase 6 in the plan is "discovery scan, importers, command palette, session recording playback,
tab restore, themes, responsive/mobile layout, PWA". It is split into two PRs:

- **Part A (this PR):** command palette, tab restore, themes, responsive/mobile layout, PWA.
- **Part B (next):** network discovery scan, importers (mRemoteNG, PuTTY, Guacamole), session
  recording playback.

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
- Tablet/desktop: the same button hides or shows the sidebar.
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
  the user asked that the design not be changed. Android shows the normal icon on a white disc.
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

## Test on nmsserver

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

From FOX-PC keep the tunnel `ssh -L 5174:localhost:5174 nmsadmin@192.168.77.129` and open
exactly **http://localhost:5174**. Unlock the vault, then:

1. Ctrl+K → type a device name → Enter opens it. In an SSH tab press Ctrl+K (goes to bash),
   then Ctrl+Shift+K (palette). Try as a viewer: sessions are greyed out.
2. User menu → Settings: pick Pitika neon in dark mode, change terminal colours and font size
   with an SSH tab open.
3. Open Devices, an SSH tab and a web tab, split one to the side, reload the page: the tabs come
   back, connections show Reconnect. Delete a test connection and reload: "no longer exists".
4. Sign out and in as another user: their own tabs and theme.

### Phone layout

The phone probably can't reach 192.168.77.129 (VMware NAT network), and the dev server only
listens on the server's localhost. Ways to test, easiest first:

- **Chrome DevTools device mode on FOX-PC** (F12 → Toggle device toolbar, Ctrl+Shift+M; pick a
  Pixel or set 390 × 844, and enable touch). Reload after switching so the phone layout starts
  fresh.
- **Real Android phone over USB** (no network changes): turn on USB debugging on the phone,
  connect it to FOX-PC, open `chrome://inspect/#devices` in Chrome on the PC → Port
  forwarding → add `5174` → `localhost:5174` → enable. On the phone open
  **http://localhost:5174**. Traffic goes phone → USB → PC → SSH tunnel → nmsserver, and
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

Tunnel port 8080 (`ssh -L 8080:localhost:8080 nmsadmin@192.168.77.129`) and open
**http://localhost:8080** on FOX-PC (or forward 8080 the same way for the phone). Chrome shows
an Install icon in the address bar (Android: ⋮ → Install app / Add to Home screen). DevTools →
Application → Service workers / Cache storage shows `pitika-shell-<version>`, and Network shows
`/api` requests never coming "from service worker". Rebuild and restart to see the "New
version" prompt. Over a plain-HTTP LAN IP the app works but can't be installed; that needs
HTTPS.
