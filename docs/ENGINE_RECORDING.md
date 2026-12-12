# PitikaEngine session recording (E4)

PitikaEngine sessions are recorded under the same rules as Classic sessions: Settings →
Recordings → _Record sessions_ (Off / Per connection / All sessions), the connection's _Record
sessions_ tick for “Per connection”, the chosen storage (built-in folder, local/NFS folder, SMB,
SFTP, S3) and the retention settings (days and total size). Recordings appear in the Recordings
list and play in its player; recordings made earlier (SSH, Classic RDP/VNC/Telnet) keep their own
players.

| Protocol on PitikaEngine | Recording format                                       | Player                     |
| ------------------------ | ------------------------------------------------------ | -------------------------- |
| Telnet                   | asciicast v2 (`.cast`), the same as SSH                | terminal player            |
| VNC, RDP                 | PitikaEngine recording (`.pitikarec`, format `pitika`) | PitikaEngine screen player |

## What is recorded, and what never is

The server (not the engine) writes the file. It records every **display message** that goes to
the browser: `SIZE`, `RECT_RAW`, `RECT_ZLIB`, `RECT_FILL`, `RECT_COPY`, `CURSOR`, `FRAME_END`,
`BELL` ([ENGINE_PROTOCOL.md](ENGINE_PROTOCOL.md) §3.2), exactly as sent.

Never recorded: keyboard and mouse input, the clipboard (text or pictures), sound, files moved
through the shared drive, and the `START` message (which carries the vault password). So a typed
password cannot end up in a recording, matching what Classic does for keystrokes. The recording
does show whatever the remote computer draws on its screen (for example the dots of a password
field, or a document that is open).

Telnet recordings hold the terminal output only, never what was typed (same as SSH).

## File format (version 1)

All numbers are big-endian.

```
"PITIKAREC1\n"                                   11 bytes, magic
{"version":1,"protocol":"rdp","width":1280,"height":800,"timestamp":1765530000,"title":"…"}\n
record*
```

- Header: one line of JSON. `version` is 1; `protocol` is `vnc` or `rdp`; `width`/`height` is the
  screen size when the recording started; `timestamp` is the start in Unix seconds; `title` is
  `user@device (host)`. Readers ignore unknown fields.
- Record: `ms u32` (milliseconds since the start), `length u32`, then `length` bytes: one display
  message (opcode byte + payload) as defined in ENGINE_PROTOCOL.md.
- The first records are the last `SIZE` seen before recording began, then the screen as it is
  drawn. A file cut short (crash, power loss) is still playable up to its last complete record;
  the player says the end is incomplete.
- Size limit: when the next record would pass the recordings size limit, recording stops (the
  session goes on) and the recording is marked “stopped at the size limit”.
- Files are created with mode 0600 and never overwrite an existing file.

## Player

The Recordings player (`apps/web/src/features/recordings/pitikaPlayback.ts`) draws the messages
with the same code as a live session (`applyDisplayMessage` in `@pitikaconsole/display`): play,
pause, speed (0.5×–8×) and seek. Pauses longer than 2 seconds are shortened to 2 seconds, like
the SSH player. Seeking backwards redraws from the start, so seeking in a very long recording can
take a moment. A recording can be played once its session has ended.

## Size

Screen updates are stored compressed when the engine compresses them (`RECT_ZLIB`, on by
default), so a recording is about as large as the data that went to the browser, and almost
nothing is stored while the screen is still. Measured on test servers (2026-12-12, Linux desktops,
not Windows): a 1280×800 TigerVNC session with an xterm printing 400 lines came to 36 KB (833 KB
with compression turned off); a 1024×768 xrdp session to 42 KB. Busy Windows desktops (video,
scrolling pictures) will be much larger; check the Recordings size limit.
