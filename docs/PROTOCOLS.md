# Protocols

How each connection type is carried. Only the control channel exists in Phase 0.

| Protocol         | Browser side                                      | Server side                                                                            | Engine          | Phase |
| ---------------- | ------------------------------------------------- | -------------------------------------------------------------------------------------- | --------------- | ----- |
| Control channel  | native `WebSocket`                                | `/api/v1/ws` (`@fastify/websocket`)                                                    | server          | **0** |
| SSH              | xterm.js + fit, search, web-links                 | `/api/v1/tunnels/ssh` ↔ `ssh2` shell channel                                           | server (`ssh2`) | 2     |
| SFTP             | file browser panel                                | SFTP subsystem on the same SSH connection; uploads/downloads stream through the server | server (`ssh2`) | 2     |
| RDP              | `guacamole-common-js`                             | `/api/v1/tunnels/guac` ↔ guacd `rdp`                                                   | guacd           | 3     |
| VNC              | `guacamole-common-js`                             | `/api/v1/tunnels/guac` ↔ guacd `vnc`                                                   | guacd           | 3     |
| Telnet           | `guacamole-common-js`                             | `/api/v1/tunnels/guac` ↔ guacd `telnet`                                                | guacd           | 3     |
| Web UI           | `<iframe>` with address bar, back/forward, reload | `/proxy/<connectionId>/…` reverse proxy                                                | server          | 4     |
| systemd          | Services panel                                    | `systemctl` / `journalctl -f` over SSH                                                 | server (`ssh2`) | 5     |
| Windows services | Services panel                                    | PowerShell over SSH (preferred); WinRM helper if needed                                | server          | 5     |
| Docker           | Services panel                                    | Docker Engine API over an SSH tunnel or TCP+TLS                                        | server          | 5     |

## Control channel messages (Phase 0)

Schemas live in `packages/shared/src/schemas.ts`.

| Direction       | Message                                                 | Meaning                                  |
| --------------- | ------------------------------------------------------- | ---------------------------------------- |
| server → client | `{ "type": "hello", "apiVersion": "v1", "serverTime" }` | sent once after the handshake            |
| client → server | `{ "type": "ping", "id" }`                              | `id` is 1–64 chars                       |
| server → client | `{ "type": "pong", "id", "serverTime" }`                | echoes the ping `id`                     |
| server → client | `{ "type": "error", "code", "message" }`                | `invalid_message` or `message_too_large` |

Frames above 4 KiB close the socket with code 1009. Handshakes from an unexpected `Origin`
receive HTTP 403.

## guacd

`guacamole/guacd:1.6.0` runs only on the `backend` Docker network on port 4822. The full
Guacamole Java web application is not used. From Phase 3 the server opens the TCP connection to
guacd, performs the `select` / `args` / `connect` handshake with parameters it builds from the
inventory and vault, and then relays instructions between guacd and the browser.
