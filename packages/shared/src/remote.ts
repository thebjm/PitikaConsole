import { z } from "zod";

// Shared constants for the engine tunnel (RDP, VNC, Telnet). The tunnel itself speaks the plain
// remote display protocol (text WebSocket frames, subprotocol "guacamole"), so @pitikaconsole/remote-client in
// the browser can use it unchanged. See docs/PROTOCOLS.md.

/** Protocols carried through engine. */
export const REMOTE_PROTOCOLS = ["rdp", "vnc", "telnet"] as const;
export type RemoteProtocol = (typeof REMOTE_PROTOCOLS)[number];

export function isRemoteProtocol(protocol: string): protocol is RemoteProtocol {
  return (REMOTE_PROTOCOLS as readonly string[]).includes(protocol);
}

/** WebSocket subprotocol @pitikaconsole/remote-client asks for. */
export const REMOTE_SUBPROTOCOL = "guacamole";

/** RemoteClient status codes (subset used by PitikaConsole), as in RemoteClient.Status.Code. */
export const REMOTE_STATUS = {
  success: 0x0000,
  unsupported: 0x0100,
  serverError: 0x0200,
  serverBusy: 0x0201,
  upstreamTimeout: 0x0202,
  upstreamError: 0x0203,
  resourceNotFound: 0x0204,
  resourceClosed: 0x0206,
  upstreamNotFound: 0x0207,
  upstreamUnavailable: 0x0208,
  sessionConflict: 0x0209,
  sessionClosed: 0x020b,
  clientBadRequest: 0x0300,
  clientUnauthorized: 0x0301,
  clientForbidden: 0x0303,
  clientTimeout: 0x0308,
  clientOverrun: 0x030d,
  clientTooMany: 0x031d,
} as const;

/** Limits for the initial screen size sent in the tunnel URL. */
export const REMOTE_SIZE_LIMITS = {
  minWidth: 64,
  maxWidth: 7680,
  minHeight: 64,
  maxHeight: 4320,
  minDpi: 48,
  maxDpi: 480,
} as const;

/** RemoteClient client instructions the server forwards to engine; everything else is dropped. */
export const REMOTE_CLIENT_OPCODES = [
  "ack",
  "blob",
  "clipboard",
  "disconnect",
  "end",
  "file",
  "key",
  "mouse",
  "nop",
  "size",
  "sync",
  "touch",
] as const;

/** `GET /remote/info`: limits the remote desktop tab shows before a transfer starts. */
export const RemoteInfoSchema = z.object({
  engine: z.string(),
  maxUploadBytes: z.number().int(),
  maxDownloadBytes: z.number().int(),
  driveAvailable: z.boolean(),
});
export type RemoteInfo = z.infer<typeof RemoteInfoSchema>;
