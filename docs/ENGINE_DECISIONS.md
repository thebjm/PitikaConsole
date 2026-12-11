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
