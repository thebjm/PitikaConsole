# PitikaEngine display protocol (version 1)

PitikaEngine is PitikaConsole's own remote-display engine (© 2026 Bhaskar J Mudoi, Apache-2.0).
This document is the wire format between the three parts:

```
browser (@pitikaconsole/display)  ⇄  WebSocket  ⇄  PitikaConsole server  ⇄  stdin/stdout  ⇄  pitika-engine
```

The protocol was designed for PitikaConsole from scratch. It is a small binary format, not a
text format, and is not compatible with any other remote-desktop gateway protocol.

Reference implementations: `engine/crates/pitika-protocol` (Rust) and
`packages/shared/src/engine.ts` (TypeScript). Both have round-trip tests, and the server test
`apps/server/src/pitikaengine/engine.integration.test.ts` runs the real binary against the
TypeScript decoder.

## 1. Sessions and security

- **One engine process per session.** The server starts `pitika-engine session` for each tab. If
  the process crashes, only that tab closes; the browser is told the exit code or signal.
- **Secrets stay on the server.** The server resolves the connection, its credential and the
  vault on its own side and sends them to the engine in `START` over stdin. They are never put on
  the command line, in the environment, in logs, or sent to the browser.
- **The browser gets a ticket, not a credential.** Sessions are opened like every other
  PitikaConsole session: `POST /api/v1/sessions` (operators and admins; from phase E1, for
  connections whose Engine is PitikaEngine) returns a single-use, short-lived token, and the browser opens
  `WS /api/v1/tunnels/engine?token=…&width=…&height=…&dpi=…&cols=…&rows=…` with the WebSocket
  subprotocol `pitika-engine.v1`. The same origin check as the other tunnels applies. The admin-only
  test display uses `POST /api/v1/engine/demo` instead.
- **The server filters.** The browser may only send the input messages listed in §5; anything
  else is dropped. Control messages from the engine (`READY`, `ERROR`, `BYE`, `LOG`) never reach the
  browser; the server turns them into `STATUS`. Clipboard messages are dropped in both directions
  when the connection's clipboard sharing is off. Browser messages over 64 KiB close the session.
- **Back-pressure.** When more than 4 MiB is waiting to go to the browser, the server stops
  reading the engine's stdout until it drops below 1 MiB. Display engines also wait for
  `FRAME_ACK` before sending optional updates (see §4).

## 2. Framing

Every message is **one opcode byte followed by its payload**. All integers are **big-endian**;
`u16`/`u32` are unsigned, `i8` is signed. Text is UTF-8.

- **WebSocket (browser ⇄ server):** each binary WebSocket message carries exactly one protocol
  message. Text frames are ignored.
- **stdio (server ⇄ engine):** each message is preceded by a `u32` length (opcode + payload).
  A length of 0 or more than 16 MiB is a protocol error and ends the session.

## 3. Opcodes

| Range       | Purpose                                                     |
| ----------- | ----------------------------------------------------------- |
| `0x01–0x0F` | Control (server ⇄ engine; `STATUS` to browser)              |
| `0x10–0x1F` | Display output (engine → browser)                           |
| `0x20–0x2F` | Input and clipboard (browser → engine; clipboard both ways) |
| `0x30–0x3F` | Terminal streams and keep-alive                             |
| `0x40–0x4F` | Files for the RDP shared drive (server ⇄ browser only, E4)  |
| `0x50–0x5F` | Sound (engine → browser, E4)                                |

### 3.1 Control

| Op     | Name     | Direction        | Payload                                                                                                                                                                                                                                                                                                                                                                                |
| ------ | -------- | ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0x01` | `START`  | server → engine  | JSON, see §3.1.1. Always the first message.                                                                                                                                                                                                                                                                                                                                            |
| `0x02` | `READY`  | engine → server  | JSON `{"kind":"display"\|"terminal", ...}` once connected.                                                                                                                                                                                                                                                                                                                             |
| `0x03` | `ERROR`  | engine → server  | JSON `{"code":"…","message":"…"}`; the engine then exits. `message` is shown to the user and never contains secrets.                                                                                                                                                                                                                                                                   |
| `0x04` | `BYE`    | engine → server  | JSON `{"reason":"…"}`: ended normally (remote side closed, logout).                                                                                                                                                                                                                                                                                                                    |
| `0x05` | `LOG`    | engine → server  | JSON `{"level":"info"\|"warn","message":"…"}`: diagnostics, never user data. Not relayed.                                                                                                                                                                                                                                                                                              |
| `0x06` | `STOP`   | server → engine  | empty: end the session now. The server then closes stdin, sends SIGTERM after 1 s and SIGKILL 2 s later if needed. End of stdin also means stop.                                                                                                                                                                                                                                       |
| `0x07` | `STATUS` | server → browser | JSON `{"state":"connecting"\|"ready"\|"closed", "kind"?, "clipboard"?, "recording"?, "notice"?, "drive"?, "maxUploadBytes"?, "code"?, "message"?}`. Generated by the server only. `drive`/`maxUploadBytes` (E4): the session has a shared drive and its upload limit. `notice` (≤ 500 characters): something the connection asks for that this engine cannot do yet; the tab shows it. |

#### 3.1.1 `START`

```json
{
  "v": 1,
  "protocol": "demo",
  "host": "192.168.1.20",
  "port": 23,
  "username": "admin",
  "password": "…",
  "width": 1280,
  "height": 720,
  "dpi": 96,
  "cols": 120,
  "rows": 32,
  "connectTimeoutMs": 15000,
  "compress": true,
  "options": { "terminalType": "xterm" }
}
```

`compress` (E4, default false): the engine may send `RECT_ZLIB` instead of `RECT_RAW` (§3.2). The
server sets it unless `PITIKA_PITIKAENGINE_COMPRESS=false`.

`v` must equal the engine's protocol version, otherwise the engine answers `ERROR`
`bad_start`. Unknown fields are ignored. `options` carries the connection's protocol options
(already validated by the server). Numbers out of range are clamped by the engine.

### 3.2 Display output (engine → browser)

| Op     | Name        | Payload                                                                                                    |
| ------ | ----------- | ---------------------------------------------------------------------------------------------------------- |
| `0x10` | `SIZE`      | `width u16, height u16`: new desktop size; the browser clears its surface.                                 |
| `0x11` | `RECT_RAW`  | `x u16, y u16, w u16, h u16`, then `w·h·4` bytes of RGBA, row by row. Exact length is checked.             |
| `0x12` | `RECT_FILL` | `x u16, y u16, w u16, h u16, r u8, g u8, b u8, a u8`.                                                      |
| `0x13` | `RECT_COPY` | `srcX u16, srcY u16, w u16, h u16, dstX u16, dstY u16`: copy within the surface (scrolling, window moves). |
| `0x14` | `CURSOR`    | `hotX u16, hotY u16, w u16, h u16`, then `w·h·4` RGBA bytes. `w = h = 0` means the default pointer.        |
| `0x15` | `FRAME_END` | `frame u32`: everything since the previous `FRAME_END` forms one frame; show it.                           |
| `0x16` | `BELL`      | empty.                                                                                                     |
| `0x17` | `RECT_ZLIB` | `x u16, y u16, w u16, h u16, codec u8`, then compressed pixels (E4, below).                                |

`RECT_ZLIB` (E4) is lossless. Codec `1` (`RGB_SUB`): the rectangle as RGB rows (no alpha; alpha is
255), every byte stored minus the same byte of the pixel to its left (the first pixel of a row
minus 0), all of it compressed as one zlib stream (RFC 1950). The browser inflates it (with
PitikaConsole's own decoder, `packages/display/src/inflate.ts`), undoes the subtraction and draws
it exactly like `RECT_RAW`. The engine only uses it for rectangles of at least 64 pixels and only
when the result is smaller than the raw pixels; a client must skip an unknown codec. Text stays
pixel-exact. Further encodings (e.g. JPEG tiles for photos) may get new codecs or opcodes; a client
that does not know an opcode ignores the message.

### 3.3 Input and clipboard

| Op     | Name        | Direction        | Payload                                                                                                                                                                                                                                                                                                          |
| ------ | ----------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0x20` | `KEY`       | browser → engine | `down u8 (0/1), keysym u32`, then the browser's `KeyboardEvent.code` as UTF-8 (may be empty). Keysyms are X11 keysym numbers; printable characters outside Latin-1 use `0x01000000 + code point`. `code` lets RDP backends send physical scancodes.                                                              |
| `0x21` | `MOUSE`     | browser → engine | `x u16, y u16, buttons u8, wheelY i8, wheelX i8`. Buttons: 1 left, 2 middle, 4 right, 8 back, 16 forward. Wheel values are notches; negative `wheelY` scrolls up.                                                                                                                                                |
| `0x22` | `RESIZE`    | browser → engine | `width u16, height u16, dpi u16`: the tab's new size. The engine answers with `SIZE` if the remote side follows.                                                                                                                                                                                                 |
| `0x23` | `FRAME_ACK` | browser → engine | `frame u32`: the frame was drawn.                                                                                                                                                                                                                                                                                |
| `0x24` | `CLIPBOARD` | both             | `kind u8`, then the data. Kinds: 0 = UTF-8 text (browser text is cut to 60 KiB); 1 = a whole PNG picture (E4, at most 8 MiB); 2 = part of a PNG (browser → server only: the browser sends parts of at most 60 KiB, the last one as kind 1, and the server joins them before the engine sees one kind-1 message). |

### 3.4 Terminal streams and keep-alive

| Op     | Name          | Direction        | Payload                                                              |
| ------ | ------------- | ---------------- | -------------------------------------------------------------------- |
| `0x30` | `TERM_OUTPUT` | engine → browser | raw bytes for the terminal emulator (xterm.js).                      |
| `0x31` | `TERM_INPUT`  | browser → engine | bytes typed or pasted.                                               |
| `0x32` | `TERM_RESIZE` | browser → engine | `cols u16, rows u16`.                                                |
| `0x3E` | `PING`        | browser → server | up to 64 bytes; answered by the server with `PONG`, never forwarded. |
| `0x3F` | `PONG`        | server → browser | the `PING` bytes.                                                    |

### 3.5 Shared drive files (server ⇄ browser, E4)

The engine never sees these: the server handles them for the RDP shared drive (§6.2). Browser
uploads use ids below 2³¹; the server numbers downloads from 2³¹.

| Op     | Name          | Direction | Payload                                                                                                   |
| ------ | ------------- | --------- | --------------------------------------------------------------------------------------------------------- |
| `0x40` | `FILE_BEGIN`  | both      | `id u32, sizeHigh u32, sizeLow u32`, then the file name (UTF-8). Uploads land in the drive's top folder.  |
| `0x41` | `FILE_DATA`   | both      | `id u32`, then bytes (browser chunks ≤ 48 KiB; server chunks ≤ 256 KiB).                                  |
| `0x42` | `FILE_END`    | both      | `id u32`: the whole file was sent.                                                                        |
| `0x43` | `FILE_STATUS` | both      | `id u32, code u8 (0 done, 1 failed)`, then a message (≤ 300 characters). From the browser: cancel upload. |

### 3.6 Sound (engine → browser, E4)

| Op     | Name    | Payload                                                                     |
| ------ | ------- | --------------------------------------------------------------------------- |
| `0x50` | `AUDIO` | `rate u32, channels u8`, then signed 16-bit little-endian PCM, interleaved. |

Text protocols (Telnet in E1) use `READY` kind `"terminal"` and the `TERM_*` messages, shown with
the same xterm.js terminal as SSH. Graphical protocols (VNC in E2, RDP in E3) use kind
`"display"` and the display/input messages.

## 4. Flow control

The engine numbers frames with `FRAME_END`; the browser answers each with `FRAME_ACK` after
drawing. An engine must not let more than about 30 frames go unacknowledged for optional updates
(pointer trails, animations, idle refreshes); it may still send updates the user is waiting for.
Together with the server's back-pressure this keeps a slow browser or network from building up an
unbounded queue.

## 5. What the browser may send

`KEY`, `MOUSE`, `RESIZE`, `FRAME_ACK`, `CLIPBOARD`, `TERM_INPUT`, `TERM_RESIZE` (forwarded to the
engine), `PING` (answered by the server) and, for a session with a shared drive, the `FILE_*`
messages (handled by the server). Everything else is dropped by the server. View-only sessions
drop keyboard, mouse, clipboard and files.

## 6. Protocols carried

| `protocol` | Phase | Kind     | Notes                                                                                                                                                                                                                                              |
| ---------- | ----- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `demo`     | E0    | display  | Built-in test display (admins: Settings → PitikaEngine (beta) → Open test display). Colour bars, a raw-pixel gradient, dots where the pointer moves, a colour square per key, clipboard echo, redraw on resize/Esc/right-click, a heartbeat strip. |
| `telnet`   | E1    | terminal | In-house Telnet (RFC 854 + options).                                                                                                                                                                                                               |
| `vnc`      | E2    | display  | In-house RFB (RFC 6143).                                                                                                                                                                                                                           |
| `rdp`      | E3/E6 | display  | Through the `RdpBackend` slot: IronRDP since E3, PitikaRDP later (E6). A build without a backend answers `ERROR rdp_unavailable`.                                                                                                                  |

`pitika-engine --capabilities` prints `{"name":"PitikaEngine","version":…,"protocol":1,"protocols":[…],"rdpBackend":…,"features":[…]}`
(`features` since E4: `rectZlib`, `rdpDrive`, `imageClipboard`, `rdpAudio`);
the server reads it for Settings → PitikaEngine (beta) and refuses an engine whose protocol
version differs from its own.

### 6.1 `vnc` (E2)

`START` for VNC carries `host`, `port`, `password` (from the vault, VNC Authentication or VeNCrypt
Plain), `username` (VeNCrypt Plain only), `width`, `height`, `dpi` and these `options`:

| Option              | Values                    | Meaning                                                                                          |
| ------------------- | ------------------------- | ------------------------------------------------------------------------------------------------ |
| `colorDepth`        | 8, 16, 24, 32             | Pixel format asked of the server (default 24/32 bits).                                           |
| `readOnly`          | bool                      | View only: the engine sends no key, pointer or clipboard messages (the server drops them too).   |
| `cursor`            | `"local"` / `"remote"`    | `local` asks for the Cursor pseudo-encoding and sends `CURSOR`.                                  |
| `clipboardEncoding` | `ISO8859-1`, `UTF-8`, …   | Encoding for classic cut text (RFB says Latin-1). Extended clipboard is always UTF-8.            |
| `jpegQuality`       | 0–9 (absent = off)        | Lets Tight use JPEG at that quality. Off by default: lossless.                                   |
| `remoteResize`      | bool (default false)      | Ask the server to change its desktop size to the tab (SetDesktopSize, ExtendedDesktopSize only). |
| `encodings`         | e.g. `"zrle,hextile"`     | Hidden test option: restrict encodings (Raw is always added).                                    |
| `rfbVersion`        | `"3.3"`, `"3.7"`, `"3.8"` | Hidden test option: force an older protocol version.                                             |
| `extendedClipboard` | bool (default true)       | Hidden test option: turn off the extended (UTF-8) clipboard.                                     |

The engine speaks RFB 3.3/3.7/3.8; security None, VNC Authentication and VeNCrypt (X509/TLS
subtypes with None, VNC or Plain inside; Plain without TLS is refused; anonymous-TLS subtypes are
unsupported); encodings Raw, CopyRect, RRE, Hextile, ZRLE, Tight (+ JPEG) and pseudo-encodings
DesktopSize, ExtendedDesktopSize, Cursor and LastRect. Decoded pictures go to the browser as
`RECT_RAW`/`RECT_FILL`/`RECT_COPY` (`RECT_ZLIB` instead of `RECT_RAW` when `compress` is on, E4);
at most 3 frames are left unacknowledged before the engine
stops asking the server for updates. Errors: `connect_failed`, `password_required`, `auth_failed`
(with the server's reason), `unsupported_security`, `protocol_error`. Since E4 VNC sessions are
recorded like other sessions ([ENGINE_RECORDING.md](ENGINE_RECORDING.md)). The clipboard stays
text-only: the RFB extended clipboard also defines RTF/HTML/DIB formats, but TigerVNC and most
servers only exchange text, so pictures are not offered for VNC.

### 6.2 `rdp` (E3, E4)

The server resolves the credential exactly like the Classic engine (Shared, AD pass-through, My
credentials; vault locked → HTTP 423) and puts it in `START`; the browser never sees it. `START`
for RDP carries `host`, `port`, `username` (may be `DOMAIN\user` or a UPN), `password`, `width`,
`height` (the tab, or the connection's fixed size), `dpi`, `connectTimeoutMs` and these `options`:

| Option                                                                                                                                | Values                        | Meaning                                                                                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `security`                                                                                                                            | `any` (default), `nla`, `tls` | `any` offers TLS and NLA (CredSSP with NTLM); `nla`/`tls` offer only that one. `rdp` (Standard RDP Security) is refused with `security_unsupported`.              |
| `ignoreCert`                                                                                                                          | bool (default false)          | false: the certificate must chain to a system root and match the host name (fails on self-signed certificates, like Classic). true: any certificate is accepted.  |
| `certTofu`                                                                                                                            | bool                          | Not implemented yet (E4); only changes the `cert_untrusted` message.                                                                                              |
| `domain`                                                                                                                              | string                        | Sign-in domain. When absent, `DOMAIN\user` in `username` is split.                                                                                                |
| `width`, `height`                                                                                                                     | numbers                       | Fixed desktop size from the connection (then `resize` is false).                                                                                                  |
| `resize`                                                                                                                              | bool (default true)           | Change the remote desktop to the tab size through the Display Control channel; without it (or if the server does not confirm) the browser scales the picture.     |
| `colorDepth`                                                                                                                          | 8, 15, 16, 24, 32             | Colour depth asked of the server (default 32).                                                                                                                    |
| `clipboard`                                                                                                                           | bool (default true)           | Clipboard both ways (CLIPRDR): text (CF_UNICODETEXT, then CF_TEXT; at most 1 MiB) and, since E4, pictures (CF_DIB/CF_DIBV5 ⇄ PNG; at most 8 MiB / 16 megapixels). |
| `drive`                                                                                                                               | `{path, name}` (E4)           | Share the server folder `path` with the computer as a drive called `name` (RDPDR, MS-RDPEFS). Set by the server, never by the browser.                            |
| `audio`                                                                                                                               | bool (E4)                     | Play the computer's sound in the browser (RDPSND, PCM 44.1/22.05 kHz stereo 16-bit) as `AUDIO` messages.                                                          |
| `console`                                                                                                                             | bool (default false)          | Administrative console session, like `mstsc /admin`: sends Client Cluster Data with session 0.                                                                    |
| `readOnly`                                                                                                                            | bool                          | No input is sent (RDP connections have no view-only option today; honoured if sent).                                                                              |
| `enableWallpaper`, `enableTheming`, `enableFontSmoothing`, `enableFullWindowDrag`, `enableDesktopComposition`, `enableMenuAnimations` | bool (default false)          | RDP performance flags, as in the Classic options.                                                                                                                 |

Keys: `KEY.code` becomes a set-1 scancode (with the extended flag where needed); a key without a
`code` (the special-key bar, typed text) uses the keysym: modifiers and named keys map to
scancodes, other characters are sent as Unicode keyboard events. Mouse: left/middle/right,
back/forward (extended buttons), vertical and horizontal wheel (120 per notch). The picture is
whatever IronRDP decodes (bitmap updates, RemoteFX); no RDP graphics pipeline (GFX) yet. Pointer
shapes go out as `CURSOR` (0×0 = default arrow, 1×1 transparent = hidden).

Errors: `auth_failed` (NLA refused the user name, password or domain), `security_unsupported`
(the computer wants a security mode that was not offered), `cert_untrusted`, `tls_failed`,
`connect_failed` (cannot reach the computer or the connection sequence failed),
`redirect_unsupported` (server redirection / RD Connection Broker), `connection_lost`, `protocol`,
`bad_start`. A session the computer ends (log off, disconnect by an administrator) closes with
`BYE`. The server refuses before starting the engine (HTTP 400): `security_unsupported`
(Security mode RDP). `drive_failed`: the drive
folder could not be created or is missing.

Shared drive (E4, same behaviour as the Classic engine): the server creates
`<PITIKA_ENGINE_DRIVE_ROOT>/pitika-<session id>` with a `Download` folder and passes it as
`options.drive`. Uploads from the browser are written there (safe file name, never overwriting:
` (1)` is added); a plain file put in `Download` on the computer is sent to the browser once its
size stops changing, then deleted. Upload/download limits are `PITIKA_REMOTE_MAX_UPLOAD_MB` /
`PITIKA_REMOTE_MAX_DOWNLOAD_MB`; each file is audited (`file.upload` / `file.download`). The folder
is deleted when the session ends.

Recording (E4): see [ENGINE_RECORDING.md](ENGINE_RECORDING.md).
