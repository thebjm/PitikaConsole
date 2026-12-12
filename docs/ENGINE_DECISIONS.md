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
   default until PitikaEngine reaches parity (phase E4).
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
- The admin-only built-in test display (Settings → PitikaEngine (beta) → Open test display)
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
