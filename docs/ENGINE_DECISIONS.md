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
