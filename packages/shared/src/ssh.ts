import { z } from "zod";
import { IdSchema, TimestampSchema } from "./domain.js";

// ───────────────────────────── Sessions ─────────────────────────────

/** Typed at connect for "ask" (or AD / personal when nothing is saved). Never stored. */
export const ConnectLoginSchema = z.object({
  username: z.string().trim().min(1).max(256),
  password: z.string().min(1).max(4096),
});
export type ConnectLogin = z.infer<typeof ConnectLoginSchema>;

export const CreateSessionRequestSchema = z.object({
  connectionId: IdSchema,
  /** "ask" connections, or the AD password when the server no longer holds it. */
  login: ConnectLoginSchema.optional(),
  /** "personal" connections: use this login from your personal vault (and remember the choice). */
  personalCredentialId: IdSchema.optional(),
});
export type CreateSessionRequest = z.infer<typeof CreateSessionRequestSchema>;

export const TunnelSessionStateSchema = z.enum(["pending", "connecting", "ready", "closed"]);
export type TunnelSessionState = z.infer<typeof TunnelSessionStateSchema>;

/**
 * Protocols that open a session sub-tab: SSH directly, RDP/VNC/Telnet through engine, and web
 * UIs through the built-in reverse proxy.
 */
export const SessionProtocolSchema = z.enum(["ssh", "rdp", "vnc", "telnet", "web"]);
export type SessionProtocol = z.infer<typeof SessionProtocolSchema>;

/** An open (or about to open) remote session. Never contains credentials. */
export const TunnelSessionSchema = z.object({
  id: IdSchema,
  protocol: SessionProtocolSchema,
  connectionId: IdSchema,
  deviceId: IdSchema,
  deviceName: z.string(),
  host: z.string(),
  port: z.number().int(),
  userId: IdSchema,
  username: z.string(),
  state: TunnelSessionStateSchema,
  createdAt: TimestampSchema,
  readyAt: TimestampSchema.nullable(),
  jumpHost: z.string().nullable(),
  sftpOpen: z.boolean(),
  /** True when this session is being recorded (the tab shows a REC badge). */
  recording: z.boolean().optional(),
  /** Set when the session runs on PitikaEngine (absent = the Classic engine or SSH/web). */
  engine: z.literal("pitika").optional(),
});
export type TunnelSession = z.infer<typeof TunnelSessionSchema>;

/**
 * Web tabs: where the proxied site lives. `proxyBase` ("/proxy/<connectionId>/<token>") is a
 * per-tab capability; the frame loads `proxyBase + startPath`.
 */
export const WebSessionInfoSchema = z.object({
  proxyBase: z.string().startsWith("/proxy/"),
  startPath: z.string().startsWith("/"),
  /** The device origin the tab is locked to, e.g. "https://192.168.1.1". */
  targetOrigin: z.string(),
});
export type WebSessionInfo = z.infer<typeof WebSessionInfoSchema>;

export const CreateSessionResponseSchema = z.object({
  session: TunnelSessionSchema,
  /** Present for web sessions only. */
  web: WebSessionInfoSchema.optional(),
  /** Single-use, short-lived token for `WS /tunnels/ssh?token=` or `WS /tunnels/remote?token=`. */
  token: z.string().min(32),
  expiresAt: TimestampSchema,
});
export type CreateSessionResponse = z.infer<typeof CreateSessionResponseSchema>;

export const TunnelSessionListSchema = z.object({ items: z.array(TunnelSessionSchema) });

// ───────────────────────────── Host keys ─────────────────────────────

export const HostKeySchema = z.object({
  id: IdSchema,
  host: z.string(),
  port: z.number().int(),
  deviceId: IdSchema.nullable(),
  algorithm: z.string(),
  /** OpenSSH style, e.g. "SHA256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU". */
  fingerprint: z.string(),
  createdAt: TimestampSchema,
  lastSeenAt: TimestampSchema,
});
export type HostKey = z.infer<typeof HostKeySchema>;

export const HostKeyListSchema = z.object({ items: z.array(HostKeySchema) });

// ───────────────────────────── Tunnel messages ─────────────────────────────
// Terminal bytes travel as binary WebSocket frames in both directions. Text frames carry the
// JSON control messages below.

/** Upper bound for one tunnel frame. The browser splits larger pastes. */
export const SSH_TUNNEL_MAX_FRAME_BYTES = 64 * 1024;

export const SshClientMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("resize"),
    cols: z.number().int().min(1).max(1000),
    rows: z.number().int().min(1).max(500),
  }),
  z.object({ type: z.literal("hostkey.answer"), accept: z.boolean() }),
  z.object({ type: z.literal("ping") }),
]);
export type SshClientMessage = z.infer<typeof SshClientMessageSchema>;

export const SshHostKeyPromptSchema = z.object({
  type: z.literal("hostkey.prompt"),
  /** "jump" while verifying the jump host, "target" for the device itself. */
  role: z.enum(["target", "jump"]),
  host: z.string(),
  port: z.number().int(),
  algorithm: z.string(),
  fingerprint: z.string(),
});
export type SshHostKeyPrompt = z.infer<typeof SshHostKeyPromptSchema>;

export const SshErrorCodeSchema = z.enum([
  "hostkey_mismatch",
  "hostkey_rejected",
  "auth_failed",
  "connect_failed",
  "timeout",
  "vault_locked",
  "config_invalid",
  "session_ended",
  "invalid_message",
  "internal_error",
]);
export type SshErrorCode = z.infer<typeof SshErrorCodeSchema>;

export const SshServerMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("status"),
    state: z.enum(["connecting", "authenticating", "ready"]),
    message: z.string().optional(),
    /** With "ready": whether this session is actually being recorded. */
    recording: z.boolean().optional(),
  }),
  SshHostKeyPromptSchema,
  z.object({
    type: z.literal("error"),
    code: SshErrorCodeSchema,
    message: z.string(),
    /** For hostkey_mismatch: the stored and the presented fingerprints. */
    expected: z.string().optional(),
    received: z.string().optional(),
  }),
  z.object({
    type: z.literal("exit"),
    code: z.number().int().nullable(),
    signal: z.string().nullable(),
  }),
  z.object({ type: z.literal("pong") }),
]);
export type SshServerMessage = z.infer<typeof SshServerMessageSchema>;

/** WebSocket close codes used by the SSH tunnel (4000–4999 are application codes). */
export const TUNNEL_CLOSE = {
  normal: 1000,
  sessionEnded: 4401,
  invalidToken: 4403,
  error: 4500,
} as const;

export function parseSshClientMessage(
  raw: string,
): { ok: true; message: SshClientMessage } | { ok: false } {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { ok: false };
  }
  const result = SshClientMessageSchema.safeParse(data);
  return result.success ? { ok: true, message: result.data } : { ok: false };
}

export function parseSshServerMessage(
  raw: string,
): { ok: true; message: SshServerMessage } | { ok: false } {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { ok: false };
  }
  const result = SshServerMessageSchema.safeParse(data);
  return result.success ? { ok: true, message: result.data } : { ok: false };
}

// ───────────────────────────── SFTP ─────────────────────────────

export const SFTP_MAX_PATH_LENGTH = 4096;
export const SFTP_MAX_NAME_LENGTH = 255;

/** A remote path as typed by the user. The server normalises it; see sanitizeRemotePath. */
export const RemotePathSchema = z
  .string()
  .min(1)
  .max(SFTP_MAX_PATH_LENGTH)
  .refine((value) => !hasControlCharacters(value), {
    error: "Paths cannot contain control characters",
  });

export const SftpEntryTypeSchema = z.enum(["file", "directory", "symlink", "other"]);
export type SftpEntryType = z.infer<typeof SftpEntryTypeSchema>;

export const SftpEntrySchema = z.object({
  name: z.string(),
  path: z.string(),
  type: SftpEntryTypeSchema,
  size: z.number().nonnegative(),
  /** ISO timestamp of the last modification, null when the server did not report it. */
  modifiedAt: TimestampSchema.nullable(),
  /** Unix permission bits as "rwxr-xr-x", or null. */
  permissions: z.string().nullable(),
});
export type SftpEntry = z.infer<typeof SftpEntrySchema>;

export const SftpListResponseSchema = z.object({
  path: z.string(),
  parent: z.string().nullable(),
  entries: z.array(SftpEntrySchema),
  /** True when the directory had more entries than the listing limit. */
  truncated: z.boolean(),
});
export type SftpListResponse = z.infer<typeof SftpListResponseSchema>;

export const SftpPathRequestSchema = z.object({ path: RemotePathSchema });
export type SftpPathRequest = z.infer<typeof SftpPathRequestSchema>;

export const SftpRenameRequestSchema = z.object({ from: RemotePathSchema, to: RemotePathSchema });
export type SftpRenameRequest = z.infer<typeof SftpRenameRequestSchema>;

/** Deletes one file or one empty directory. `confirm: true` is required on purpose. */
export const SftpDeleteRequestSchema = z.object({
  path: RemotePathSchema,
  confirm: z.literal(true, { error: "Deleting needs confirm: true" }),
});
export type SftpDeleteRequest = z.infer<typeof SftpDeleteRequestSchema>;

export const SftpOkResponseSchema = z.object({ ok: z.literal(true), path: z.string() });
export type SftpOkResponse = z.infer<typeof SftpOkResponseSchema>;

export const SftpLimitsSchema = z.object({
  maxUploadBytes: z.number().int().positive(),
  maxDownloadBytes: z.number().int().positive(),
});
export type SftpLimits = z.infer<typeof SftpLimitsSchema>;

export function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** True for a single file or folder name (no slashes, not "." or ".."). */
export function isValidRemoteName(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= SFTP_MAX_NAME_LENGTH &&
    name !== "." &&
    name !== ".." &&
    !name.includes("/") &&
    !hasControlCharacters(name)
  );
}

/** Join a directory and a name with POSIX rules (no normalisation of the directory). */
export function joinRemotePath(directory: string, name: string): string {
  return directory.endsWith("/") ? `${directory}${name}` : `${directory}/${name}`;
}

/** Parent of a normalised absolute POSIX path, or null for "/". */
export function parentRemotePath(path: string): string | null {
  if (path === "/" || path === "") return null;
  const trimmed = path.replace(/\/+$/, "");
  const index = trimmed.lastIndexOf("/");
  return index <= 0 ? "/" : trimmed.slice(0, index);
}

/** Human-readable byte count, e.g. "1.5 MiB". */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unit] ?? "TiB"}`;
}
