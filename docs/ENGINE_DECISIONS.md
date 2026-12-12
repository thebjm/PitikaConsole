# PitikaEngine — decisions

Decisions about PitikaConsole's own remote-display engine, with the date each was made by the
project owner, Bhaskar J Mudoi. Newest at the bottom.

## 2026-12-11

1. **Own engine, own name: PitikaEngine.** PitikaConsole gets its own remote-display engine,
   written from scratch, as an alternative to the Apache Guacamole server (`guacd`) under a
   different name. It is not a fork or a rename of `guacd`: forking would keep the Apache
   Software Foundation's copyright on that code, while PitikaEngine's code is PitikaConsole's
   own (© 2026 Bhaskar J Mudoi, Apache-2.0). No code is copied from Apache Guacamole, `guacd`,
   `guacamole-common-js` or other remote-desktop projects.
2. **Server-side engine.** PitikaEngine runs on the PitikaConsole server (one `pitika-engine`
   process per session, started and supervised by the server), not in the browser. Vault secrets
   (passwords, keys) are handed to the engine over stdin and never reach the browser. A crashed
   engine process ends only its own session.
3. **Own display protocol and browser client.** Engine and browser talk PitikaEngine's own
   binary protocol (`docs/ENGINE_PROTOCOL.md`) over the existing WebSocket ticket flow, drawn by
   PitikaConsole's own browser client (`packages/display`), which will replace
   `guacamole-common-js` once PitikaEngine reaches parity.
4. **Telnet and VNC written in-house.** Telnet (RFC 854 and its options) and VNC (RFB,
   RFC 6143) are implemented in PitikaEngine's own code.
5. **RDP: IronRDP first, own PitikaRDP later.** RDP is far larger than Telnet or VNC. It first
   goes through IronRDP (Rust, MIT/Apache-2.0) used as a library behind an `RdpBackend` slot
   (phase E3); PitikaConsole's own RDP stack, PitikaRDP, can replace it later through the same
   slot (phase E6).
6. **Classic stays the default.** Each connection gets an **Engine** setting:
   _Classic (default)_ or _PitikaEngine (beta)_, shown only for protocols PitikaEngine can carry.
   It is stored in the connection's existing options (no database migration). `guacd` stays the
   default until PitikaEngine reaches parity (phase E4). _Superseded for new connections on
   2026-12-12: see “PitikaEngine default for new connections” below._
7. **Phases.** E0 foundations → E1 Telnet → E2 VNC → E3 RDP via IronRDP → E4 parity
   (file transfer, recording, audio, performance) → E5 native installers (only when asked) →
   E6 PitikaRDP. One feature branch and pull request per phase; nothing is merged without the
   owner testing it. The owner said “Start E0 + E1” on 2026-12-11.
8. **Licences.** Only permissive dependencies (MIT, Apache-2.0, BSD, ISC, MPL-2.0); each is
   listed in `THIRD_PARTY_NOTICES.md`. Adding Rust for the engine is the only change to the
   existing stack.

## Implementation notes (E0, 2026-12-11)

- The engine's environment variables use the prefix `PITIKA_PITIKAENGINE_` (for example
  `PITIKA_PITIKAENGINE_PATH`), because `PITIKA_ENGINE_*` already configures the Classic engine.
- The admin-only built-in test display (Settings → PitikaEngine → Open test display; “(beta)” until 2026-12-12)
  proves the whole chain — browser client, WebSocket, server manager, engine process — without a
  remote machine.

## Implementation notes (E1 Telnet, 2026-12-11)

- Telnet is written in-house (`engine/crates/pitika-engine/src/telnet.rs`): RFC 854 with
  BINARY, ECHO, SUPPRESS-GO-AHEAD, TERMINAL-TYPE and NAWS negotiation; everything else is refused.
  It runs in the same xterm.js terminal as SSH (copy, paste, find, Focus/Full screen, recording as
  asciicast, output only, never keystrokes).
- Automatic sign-in works like the Classic engine: when the connection has a credential, the
  engine types the user name at a `login:`/`username:` prompt and the password at a `password:`
  prompt (or the connection's own prompt patterns), each once, during the first minute.
- The Engine option is shown for Telnet only. Classic stays the default; switching a connection
  back to Classic needs no other change.

## Implementation notes (E2 VNC, 2026-12-11)

- The owner said “Start E2 VNC” on 2026-12-11 (about 23:21 IST). Adding the engine job to
  `ci.yml` is left for later at the owner's word (“We will do that later”).
- RFB is written in-house from RFC 6143 and the community RFB notes
  (`engine/crates/pitika-engine/src/vnc/`), including DES for VNC Authentication (`vnc/des.rs`,
  checked against the NIST test vectors). No code was taken from other VNC projects.
- Permissive crates added: `flate2` (pure-Rust `miniz_oxide` backend) for ZRLE/Tight zlib,
  `jpeg-decoder` for Tight JPEG, `rustls` with the `ring` provider for VeNCrypt TLS. The `ring`
  provider is used instead of `aws-lc-rs` because aws-lc-rs needs CMake and a C toolchain in the
  Alpine image; rustls marks the ring provider deprecated only because it lacks post-quantum key
  exchange, which VNC servers do not offer.
- VNC servers almost always use self-signed certificates, so the engine accepts any certificate
  for VeNCrypt X509 but still checks the handshake signatures (protects against passive sniffing,
  not against an active man in the middle). Anonymous-TLS subtypes (TLSNone/TLSVnc/TLSPlain) are
  not supported by rustls and give a clear `unsupported_security` error. VeNCrypt Plain is refused
  without TLS so a password never crosses the network in clear.
- Recording is not available for VNC on PitikaEngine yet: when recording applies to a VNC
  connection on PitikaEngine, the server refuses the session (`recording_unsupported`) instead of
  silently not recording. Deferred to E4.
- The engine sends the browser uncompressed RGBA (only solid areas become `RECT_FILL`), so
  bandwidth between server and browser is higher than Classic's; compressed tiles are an E4 item.
- New per-connection options only shown for PitikaEngine: _Picture quality_ (`jpegQuality`, off =
  lossless by default) and _Resize the remote screen to fit the tab_ (`remoteResize`, off by
  default). Existing VNC options (password from the vault, view only, colour depth, cursor,
  clipboard encoding, clipboard on/off) carry across. No database migration.

## Implementation notes (E3 RDP, 2026-12-12)

- The owner said “Start E3 RDP” on 2026-12-12 (about 12:58 IST), right after E2 VNC (PR #41) was
  merged. One branch and one pull request; the version stays 1.3.1.
- RDP goes through the IronRDP library (Devolutions, MIT OR Apache-2.0), approved by the owner as
  a library, behind PitikaEngine's own `RdpBackend` interface (`engine/crates/pitika-engine/src/rdp/`)
  so the in-house PitikaRDP (E6) can replace it piece by piece. PitikaConsole's own code here is
  the session loop, option mapping, key/mouse/clipboard translation, certificate handling, error
  messages and the display-protocol output. No code was taken from guacd, FreeRDP or
  guacamole-common-js; IronRDP's examples were read only to learn its API.
- Security: TLS and NLA (CredSSP with NTLM) are offered; Kerberos is not used (no KDC lookup), so
  domain accounts sign in through NTLM. Standard RDP Security
  (Security mode “RDP”) is refused: it is the old, weak encryption, and IronRDP does not offer it.
- Certificates: “Ignore the server certificate” off means a real check (trusted root + host
  name), which — like Classic — fails on the self-signed certificates most Windows PCs use; the
  error says to tick the option. Remembering a certificate on first use (`certTofu`) is E4.
- File transfer drive: **refused** (`drive_unsupported`) rather than opened with a notice. A user
  who ticked it expects to move files; a session that silently lacks the drive is more confusing
  than a clear message saying to untick it or use Classic. Same reasoning as recording.
- Recording: refused as in E2 when recording applies (Recordings → “All sessions”, or the
  connection's “Record sessions” with “Per connection”), naming both places.
- Sound and the console (admin) session are not available yet; such connections still open, with
  a visible notice in the tab (`notice` in the ready status). Printing, multi-monitor, image
  clipboard, RD Gateway and the RDP graphics pipeline (GFX/H.264) are not offered by PitikaEngine
  yet (E4/E6); keyboard layout, clipboard normalisation and the `disable*` cache options are
  ignored.
- Live resize uses the Display Control channel. xrdp 0.9 applies a resize without the
  Deactivation-Reactivation sequence, so the engine also accepts a server that simply starts
  drawing at the new size; if a resize is not confirmed within 4 seconds it asks for the old size
  back and scales for the rest of the session.
- The engine's minimum Rust version moved from 1.85 to 1.94 (IronRDP needs it); the pinned
  toolchain (1.100.1) and the Docker build stage are unchanged. No database migration.

## Implementation notes (E4 Parity, 2026-12-12)

- The owner said “Start E4 Parity” on 2026-12-12 (about 14:54 IST), right after E3 RDP (PR #42)
  was merged. One branch and one pull request; the version stays 1.3.1; Classic stays the default
  engine until the owner has confirmed parity on real PCs.
- **Recording.** The server (not the engine) records PitikaEngine sessions, under the existing
  Recordings modes, storage targets and retention. Telnet keeps asciicast (`.cast`, the SSH
  player). VNC and RDP use a new own format, the _PitikaEngine recording_ (`.pitikarec`, format
  `pitika`, [ENGINE_RECORDING.md](ENGINE_RECORDING.md)): the display messages exactly as sent to
  the browser, with timestamps. Reason: the server already sees every message, so recording needs
  no engine changes, works the same for every display protocol and replays with the same drawing
  code as a live session. Keyboard, mouse, clipboard, sound and files are never recorded, so typed
  passwords stay out (same principle as Classic's keystroke rule). The `recording_unsupported`
  refusal is gone. No database migration: the recordings `format` column is plain text, only the
  TypeScript enum gained `"pitika"`.
- **File transfer drive.** RDPDR drive redirection through IronRDP (`ironrdp-rdpdr` +
  `ironrdp-rdpdr-native`, MIT OR Apache-2.0): Windows sees a drive named “PitikaConsole” backed by a
  fresh per-session folder under `PITIKA_ENGINE_DRIVE_ROOT` (same folder rules as Classic).
  Upload/download go over the existing engine WebSocket as new `FILE_*` messages that the server
  handles itself (the engine never sees browser files); uploads land in the top folder, files put
  in `Download` come back to the browser and are deleted, like Classic. Limits, audit entries and
  folder clean-up are the Classic ones. The `drive_unsupported` refusal is gone.
- **Image clipboard.** RDP pictures both ways (CF_DIB/CF_DIBV5 on Windows ⇄ PNG in the browser),
  converted by PitikaEngine's own PNG/DIB code (no image crate), at most 8 MiB / 16 megapixels; the
  connection's clipboard-off setting and view-only still block it. VNC stays text-only: the RFB
  extended clipboard can carry DIB in theory, but TigerVNC (and most servers) only send text.
- **Sound.** IronRDP's RDPSND client (`ironrdp-rdpsnd`) handles the channel well enough for PCM, so
  sound is on (the connection's _Sound_ option): PCM 44.1/22.05 kHz stereo, sent to the browser as
  `AUDIO` and played with Web Audio after the first click or key in the tab (browser rule). No
  compressed audio codecs yet (more bandwidth than Classic's, about 1.4 Mbit/s while sound plays).
  Sound is no longer listed in the notice.
- **Bandwidth.** New lossless `RECT_ZLIB` message (RGB rows with a left-pixel subtraction, then
  zlib) used by the engine whenever it is smaller than raw pixels, for VNC and RDP alike; text stays
  pixel-exact. The browser decodes it with PitikaConsole's own inflate (no npm package). On by
  default; `PITIKA_PITIKAENGINE_COMPRESS=false` turns it off for comparisons. Lossy (JPEG) tiles
  were not added: the owner asked for lossless text by default, and lossless already gives the big
  win on desktop content (numbers in the pull request).
- **Notice.** The amber “Not yet on PitikaEngine” notice now lists only the console (admin)
  session. Multi-monitor and printing stay out (later), mentioned in the connection form's hint.
- New dependencies: five Rust crates (above, plus `nix` and `cfg_aliases`, MIT), listed in
  THIRD_PARTY_NOTICES.md. No npm packages. No Dockerfile change. No database migration.

## PitikaEngine default for new connections, 2026-12-12

The owner chose “Make PitikaEngine the default” on 2026-12-12, after confirming E1–E4 on real
machines (Telnet and VNC on nmsserver; RDP on a Windows Server including recording, the File
transfer drive, picture clipboard and sound). One branch, one pull request; the version stays
1.3.1 and nothing is released.

- **New connections only.** New Telnet, VNC and RDP connections get PitikaEngine. Existing
  connections stay on Classic: a connection without an Engine option still means Classic, exactly
  as before. Instead of reinterpreting “no option”, every create path now writes the engine into
  the connection's options explicitly (`engine: "pitika"` or `engine: "classic"`). Editing an
  existing connection never adds or changes it unless the person changes the Engine field.
- **Runtime setting, not a hard-code.** Settings → PitikaEngine → _Default engine for new
  connections_: PitikaEngine (default) or Classic. Stored in the existing `app_settings` JSON row
  (`engine.defaultEngine`), like the other server settings, so **no database migration**; a server
  whose stored settings predate it reads PitikaEngine. Changing it is admin-only (like every other
  server setting) and audited as `settings.update`. No `PITIKA_PITIKAENGINE_DEFAULT` environment
  variable: the setting already covers fresh installs and existing ones, and a second source of
  truth was not worth it.
- **Every create path follows the setting.** The connection form shows the default preselected for
  a new connection (also a connection added to an existing device) and saves it; the API
  (`POST /devices`, `POST /devices/:id/connections`) fills it in when a request names no engine;
  imports (CSV and the other importers) and Network discovery, which commits through the importer,
  create devices through the same server path, so they follow the setting too. An explicit choice
  in a request (`engine: "classic"`) is always kept. A CSV export of a connection saved before
  this change has no Engine option, so importing it again creates it with the current default.
- **Classic stays as the fallback.** `guacd` stays in the image and Classic stays selectable per
  connection, labelled just “Classic” (the older bundled engine) — no third-party product name in
  the interface, as decided for the branding.
- **“(beta)” removed** from the PitikaEngine labels (session badge, Engine field, Settings
  heading). The amber “Not yet on PitikaEngine” notice stays for what is still missing (the RDP
  console session); multi-monitor and printing are still mentioned in the Engine field's hint.
- **Opt-in bulk switch.** Settings → PitikaEngine → _Switch existing connections to
  PitikaEngine…_ (admins): first asks the server how many Telnet/VNC/RDP connections would change,
  shows that number in a confirm dialog, and only then switches them; never automatic. RDP
  connections with Security mode “RDP” are skipped (PitikaEngine refuses that mode) and reported.
  Recorded in the audit log as `engine.switch_existing` with the counts. Any connection can be set
  back to Classic in Edit device.
- No Dockerfile change, no new dependencies, engine (Rust) untouched.

## Admin console session on PitikaEngine, 2026-12-12

The owner chose “Add console session to PitikaEngine first” on 2026-12-12, before merging the
default-engine change, after seeing the amber notice on a Windows Server connection that has
_Admin console session (mstsc /admin)_ ticked. Stacked on the default-engine branch; the version
stays 1.3.1 and nothing is released.

- **How it is asked for.** As `mstsc /admin` does it ([MS-RDPBCGR] 2.2.1.3.5, Client Cluster
  Data): `REDIRECTED_SESSIONID_FIELD_VALID` with `RedirectedSessionID` 0, plus
  `REDIRECTION_SUPPORTED` and redirection version 4, the form Windows clients send. Written from
  Microsoft's specification and documentation; no code taken from FreeRDP or the Classic engine.
- **Through IronRDP's public API.** `ClientConnector::with_cluster_data` (ironrdp-connector 0.12)
  sends the block, so no patched or forked dependency and no new crate. The block is only sent
  when the option is ticked; without it the connection sequence is byte-for-byte as before.
- **What Windows does with it.** On Windows Server 2003 it is the physical console (session 0). On
  Windows Server 2008 and later, with the Remote Desktop Session Host role, it is an
  administrative session (no RDS licence used, no Connection Broker redirection); without that
  role (plain Remote Desktop for Administration) Windows ignores it, as with `mstsc /admin`. The
  client-side extras of `mstsc /admin` (Easy Print, time-zone redirection) do not apply here:
  PitikaEngine has no printing and sends no time zone.
- **Redirects.** `REDIRECTION_SUPPORTED` is set because Windows clients send it; a redirect the
  server still sends ends with the existing clear `redirect_unsupported` error.
- **Sound.** Unchanged: sound still plays in the browser when the connection's Sound option is on.
  The Classic engine's separate “console audio” switch was never offered in PitikaConsole, so
  there is nothing to match.
- **Notice.** With this, nothing an RDP connection can ask for is left out, so the amber “Not yet
  on PitikaEngine” notice no longer appears for RDP (the code stays for future items). The Engine
  field's hint still names several monitors and printing.
- No database migration, no Dockerfile change, no new dependencies.
