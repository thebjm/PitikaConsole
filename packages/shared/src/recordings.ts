import { z } from "zod";
import { EngineChoiceSchema, IdSchema, TimestampSchema } from "./domain.js";

// ───────────────────────────── Settings + recordings (Phase 6) ─────────────────────────────

/**
 * "off": nothing is recorded. "per-connection": only connections with the admin-set
 * "Record sessions" option. "all": every SSH, RDP, VNC and Telnet session.
 */
export const RecordingModeSchema = z.enum(["off", "per-connection", "all"]);
export type RecordingMode = z.infer<typeof RecordingModeSchema>;

// ───────────────────────────── Recording storage ─────────────────────────────

/** Characters never allowed in any storage path: control characters and the double quote. */
// eslint-disable-next-line no-control-regex
const UNSAFE_PATH_CHARS = /[\u0000-\u001f\u007f"]/;

/**
 * An absolute folder on the PitikaConsole server: starts with "/", no "." or ".." parts, no
 * control characters or quotes. Duplicate and trailing slashes are removed.
 */
export function normalizeLocalStoragePath(input: string): string | null {
  const value = input.trim();
  if (value.length === 0 || value.length > 1024 || !value.startsWith("/")) return null;
  if (UNSAFE_PATH_CHARS.test(value) || value.includes(";")) return null;
  const parts = value.split("/").filter((part) => part !== "");
  if (parts.some((part) => part === "." || part === "..")) return null;
  return `/${parts.join("/")}`;
}

/**
 * A folder on an SFTP server: absolute ("/srv/recordings") or relative to the login's home
 * ("recordings/pitika"). No "." or ".." parts, no control characters or quotes.
 */
export function normalizeRemoteStoragePath(input: string): string | null {
  const value = input.trim();
  if (value.length === 0 || value.length > 1024) return null;
  if (UNSAFE_PATH_CHARS.test(value) || value.includes(";")) return null;
  const parts = value.split("/").filter((part) => part !== "");
  if (parts.some((part) => part === "." || part === "..")) return null;
  if (parts.length === 0) return value.startsWith("/") ? "/" : null;
  return `${value.startsWith("/") ? "/" : ""}${parts.join("/")}`;
}

/** Characters Windows forbids in file names, plus ";" (smbclient's command separator). */
// eslint-disable-next-line no-control-regex
const SMB_BAD_SEGMENT = /[\u0000-\u001f\u007f"*:<>?|;\\/]/;

/**
 * A folder inside an SMB share, written with "/" or "\\" ("Recordings\\Pitika"). Empty means the
 * share's top folder. Returned with "/" separators.
 */
export function normalizeSmbFolder(input: string): string | null {
  const value = input.trim().replace(/\\/g, "/");
  if (value.length > 512) return null;
  const parts = value.split("/").filter((part) => part !== "");
  for (const part of parts) {
    if (part === "." || part === ".." || part.length > 255) return null;
    if (SMB_BAD_SEGMENT.test(part) || part !== part.trim() || part.endsWith(".")) return null;
  }
  return parts.join("/");
}

const LocalStoragePathSchema = z.string().transform((value, ctx) => {
  const normalized = normalizeLocalStoragePath(value);
  if (normalized === null) {
    ctx.addIssue({
      code: "custom",
      message: "Use a full folder path starting with / (no .. parts, quotes or ;)",
    });
    return z.NEVER;
  }
  return normalized;
});

const RemoteStoragePathSchema = z.string().transform((value, ctx) => {
  const normalized = normalizeRemoteStoragePath(value);
  if (normalized === null) {
    ctx.addIssue({
      code: "custom",
      message: "Use a folder like /srv/recordings or recordings (no .. parts, quotes or ;)",
    });
    return z.NEVER;
  }
  return normalized;
});

const SmbFolderSchema = z.string().transform((value, ctx) => {
  const normalized = normalizeSmbFolder(value);
  if (normalized === null) {
    ctx.addIssue({
      code: "custom",
      message: 'Folder names cannot contain " * : < > ? | ; or control characters, or be . or ..',
    });
    return z.NEVER;
  }
  return normalized;
});

/** A host name, IPv4 or IPv6 address (no brackets, ports, slashes or spaces). */
export const SmbHostSchema = z
  .string()
  .trim()
  .min(1)
  .max(253)
  .regex(
    /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,62})(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}))*|[0-9A-Fa-f:.]+)$/,
    { error: "Enter a host name or IP address only (no \\\\, / or port)" },
  );

/** A share name; "$" allowed for admin shares such as D$. */
export const SmbShareSchema = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[A-Za-z0-9_][A-Za-z0-9 _.$-]*$/, {
    error: "Share names use letters, digits, space, . _ - and $ only",
  });

export const SmbDomainSchema = z
  .string()
  .trim()
  .max(64)
  .regex(/^[A-Za-z0-9._-]*$/, { error: "Domain/workgroup uses letters, digits, . _ - only" });

/**
 * Where finished recordings are kept.
 * - staging: the built-in recordings folder(s) where sessions are written first (default).
 * - local: another folder on this server (a mounted NAS share also works here).
 * - sftp: a folder on an SSH/SFTP server from the inventory.
 * - smb: a Windows / NAS share, reached with Samba's smbclient on this server.
 */
export const RecordingStorageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("staging") }),
  z.object({ type: z.literal("local"), path: LocalStoragePathSchema }),
  z.object({ type: z.literal("sftp"), connectionId: IdSchema, path: RemoteStoragePathSchema }),
  z.object({
    type: z.literal("smb"),
    host: SmbHostSchema,
    port: z.number().int().min(1).max(65535).default(445),
    share: SmbShareSchema,
    folder: SmbFolderSchema,
    domain: SmbDomainSchema.default(""),
    credentialId: IdSchema,
    /** Require SMB3 encryption (default). Turn off only for old NAS boxes that lack it. */
    encrypt: z.boolean().default(true),
  }),
]);
export type RecordingStorage = z.output<typeof RecordingStorageSchema>;
export type RecordingStorageInput = z.input<typeof RecordingStorageSchema>;
export type RecordingStorageType = RecordingStorage["type"];

/** Short human description of a storage target (no secrets in it). */
export function describeStorage(storage: RecordingStorage, connectionLabel?: string): string {
  switch (storage.type) {
    case "staging":
      return "Built-in recordings folder";
    case "local":
      return `Folder ${storage.path}`;
    case "sftp":
      return `SFTP ${connectionLabel ?? "connection"}:${storage.path}`;
    case "smb":
      return `\\\\${storage.host}\\${storage.share}${storage.folder === "" ? "" : `\\${storage.folder.replace(/\//g, "\\")}`}`;
  }
}

/** Longest selectable vault auto-lock timeout (7 days); "never" is 0. */
export const VAULT_IDLE_MAX_MINUTES = 10_080;

export const EngineSettingsSchema = z.object({
  /**
   * Engine new Telnet/VNC/RDP connections get when they do not name one (Add connection, the
   * API, imports and discovery). Existing connections keep what they have; a connection without
   * an Engine option is Classic.
   */
  defaultEngine: EngineChoiceSchema,
});

export const AppSettingsSchema = z.object({
  recordings: z.object({
    mode: RecordingModeSchema,
    retentionDays: z.number().int().min(1).max(3650),
    /** Where finished recordings go. */
    storage: RecordingStorageSchema,
    /** Per-recording size cap in MB; null = the server default (PITIKA_RECORDING_MAX_MB). */
    maxRecordingMb: z.number().int().min(1).max(100_000).nullable(),
    /** Cap for all recordings together in MB; null = the server default. */
    maxTotalMb: z.number().int().min(10).max(10_000_000).nullable(),
  }),
  discovery: z.object({
    /** Allow scans of public (internet) IPv4 ranges. Off by default. */
    allowPublicRanges: z.boolean(),
  }),
  security: z.object({
    /**
     * Vault auto-lock after this many idle minutes; 0 = never auto-lock; null = the server default
     * (PITIKA_VAULT_IDLE_MINUTES).
     */
    vaultIdleMinutes: z.number().int().min(0).max(VAULT_IDLE_MAX_MINUTES).nullable(),
    /** Rules for sign-in passwords of local accounts (AD/LDAP passwords are the directory's). */
    loginPasswordPolicy: z.enum(["strong", "moderate", "weak", "none"]),
    /** Rules for vault master passwords. */
    masterPasswordPolicy: z.enum(["strong", "moderate", "weak", "none"]),
  }),
  /** Missing from servers older than this setting; then it is PitikaEngine. */
  engine: EngineSettingsSchema.default({ defaultEngine: "pitika" }),
});
export type AppSettings = z.infer<typeof AppSettingsSchema>;

export const DEFAULT_APP_SETTINGS: AppSettings = {
  recordings: {
    mode: "per-connection",
    retentionDays: 30,
    storage: { type: "staging" },
    maxRecordingMb: null,
    maxTotalMb: null,
  },
  discovery: { allowPublicRanges: false },
  security: {
    vaultIdleMinutes: null,
    loginPasswordPolicy: "moderate",
    masterPasswordPolicy: "moderate",
  },
  engine: { defaultEngine: "pitika" },
};

export const UpdateAppSettingsRequestSchema = z
  .object({
    recordings: AppSettingsSchema.shape.recordings.partial().optional(),
    discovery: AppSettingsSchema.shape.discovery.partial().optional(),
    security: AppSettingsSchema.shape.security.partial().optional(),
    engine: EngineSettingsSchema.partial().optional(),
  })
  .refine(
    (value) =>
      value.recordings !== undefined ||
      value.discovery !== undefined ||
      value.security !== undefined ||
      value.engine !== undefined,
    {
      error: "Nothing to update",
    },
  );
export type UpdateAppSettingsRequest = z.input<typeof UpdateAppSettingsRequestSchema>;

/** Merge stored (possibly partial or outdated) settings over the defaults, field by field. */
export function normalizeAppSettings(raw: unknown): AppSettings {
  const record = (v: unknown): Record<string, unknown> =>
    typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
  const value = record(raw);
  const recordings = record(value.recordings);
  const discovery = record(value.discovery);
  const security = record(value.security);
  const engine = record(value.engine);
  const defaultEngine = EngineChoiceSchema.safeParse(engine.defaultEngine);
  const vaultIdle = AppSettingsSchema.shape.security.shape.vaultIdleMinutes.safeParse(
    security.vaultIdleMinutes,
  );
  const policy = (raw: unknown) => {
    const parsed = AppSettingsSchema.shape.security.shape.loginPasswordPolicy.safeParse(raw);
    return parsed.success ? parsed.data : DEFAULT_APP_SETTINGS.security.loginPasswordPolicy;
  };
  const shape = AppSettingsSchema.shape.recordings.shape;
  const mode = RecordingModeSchema.safeParse(recordings.mode);
  const days = shape.retentionDays.safeParse(recordings.retentionDays);
  const storage = RecordingStorageSchema.safeParse(recordings.storage);
  const maxRecordingMb = shape.maxRecordingMb.safeParse(recordings.maxRecordingMb);
  const maxTotalMb = shape.maxTotalMb.safeParse(recordings.maxTotalMb);
  const defaults = DEFAULT_APP_SETTINGS.recordings;
  return {
    recordings: {
      mode: mode.success ? mode.data : defaults.mode,
      retentionDays: days.success ? days.data : defaults.retentionDays,
      storage: storage.success ? storage.data : defaults.storage,
      maxRecordingMb: maxRecordingMb.success ? maxRecordingMb.data : null,
      maxTotalMb: maxTotalMb.success ? maxTotalMb.data : null,
    },
    discovery: {
      allowPublicRanges:
        typeof discovery.allowPublicRanges === "boolean"
          ? discovery.allowPublicRanges
          : DEFAULT_APP_SETTINGS.discovery.allowPublicRanges,
    },
    security: {
      vaultIdleMinutes: vaultIdle.success ? vaultIdle.data : null,
      loginPasswordPolicy: policy(security.loginPasswordPolicy),
      masterPasswordPolicy: policy(security.masterPasswordPolicy),
    },
    engine: {
      defaultEngine: defaultEngine.success
        ? defaultEngine.data
        : DEFAULT_APP_SETTINGS.engine.defaultEngine,
    },
  };
}

export const AppSettingsResponseSchema = z.object({
  settings: AppSettingsSchema,
  recording: z.object({
    /** A recordings folder is configured on the server (SSH recording works). */
    sshAvailable: z.boolean(),
    /** engine and the server share a recordings folder (RDP/VNC/Telnet recording works). */
    remoteAvailable: z.boolean(),
    /** Why something is unavailable, for the UI. */
    hint: z.string().nullable(),
    /** Effective caps (panel value, else the server default). */
    maxRecordingMb: z.number(),
    maxTotalMb: z.number(),
    /** Server defaults from the environment, shown as placeholders. */
    defaultMaxRecordingMb: z.number(),
    defaultMaxTotalMb: z.number(),
    /** Where sessions are written first (SSH), as this server sees it. */
    stagingDir: z.string().nullable(),
    /** Where engine's recordings land on this server (RDP/VNC/Telnet), if configured. */
    remoteStagingDir: z.string().nullable(),
    /** Whether Samba's smbclient is installed (needed for SMB storage). */
    smbAvailable: z.boolean(),
    smbHint: z.string().nullable(),
    /** Recordings waiting to be moved to the storage target, and failed moves. */
    pendingTransfers: z.number().int(),
    failedTransfers: z.number().int(),
  }),
  discovery: z.object({
    maxHosts: z.number().int(),
    defaultPorts: z.array(z.number().int()),
  }),
  security: z.object({
    /** Auto-lock timeout in force now (minutes; 0 = never). */
    vaultIdleMinutes: z.number().int().min(0),
    /** Server default from PITIKA_VAULT_IDLE_MINUTES (used while the setting is null). */
    defaultVaultIdleMinutes: z.number().int().min(0),
  }),
});
export type AppSettingsResponse = z.infer<typeof AppSettingsResponseSchema>;

/** "pitika": a PitikaEngine screen recording (E4, docs/ENGINE_RECORDING.md). */
export const RecordingFormatSchema = z.enum(["asciicast", "remote", "pitika"]);
export type RecordingFormat = z.infer<typeof RecordingFormatSchema>;

export const RecordingStatusSchema = z.enum([
  "recording",
  "complete",
  "truncated",
  "missing",
  "failed",
]);
export type RecordingStatus = z.infer<typeof RecordingStatusSchema>;

export const RecordingTransferSchema = z.enum(["pending", "uploading", "stored", "failed"]);
export type RecordingTransfer = z.infer<typeof RecordingTransferSchema>;

export const RecordingSchema = z.object({
  id: IdSchema,
  sessionId: IdSchema,
  protocol: z.enum(["ssh", "rdp", "vnc", "telnet"]),
  format: RecordingFormatSchema,
  userId: IdSchema,
  username: z.string(),
  deviceId: IdSchema.nullable(),
  deviceName: z.string(),
  connectionId: IdSchema.nullable(),
  host: z.string(),
  startedAt: TimestampSchema,
  endedAt: TimestampSchema.nullable(),
  sizeBytes: z.number().int(),
  status: RecordingStatusSchema,
  /** Where the file is kept (or will be, once moved). */
  storageType: z.enum(["staging", "local", "sftp", "smb"]),
  storageLabel: z.string(),
  /** pending/uploading: still in the staging folder; failed: kept in staging, see the error. */
  transfer: RecordingTransferSchema,
  transferError: z.string().nullable(),
});
export type Recording = z.infer<typeof RecordingSchema>;

export const RecordingListSchema = z.object({ items: z.array(RecordingSchema) });

export const RecordingListQuerySchema = z.object({
  device: IdSchema.optional(),
  user: IdSchema.optional(),
  session: IdSchema.optional(),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});
export type RecordingListQuery = z.input<typeof RecordingListQuerySchema>;

// ───────────────────────────── Storage checks (admin API) ─────────────────────────────

export const StorageTargetRequestSchema = z.object({ target: RecordingStorageSchema });
export type StorageTargetRequest = z.input<typeof StorageTargetRequestSchema>;

export const StorageCheckResultSchema = z.object({
  ok: z.boolean(),
  /** The folder exists (false: "Create folder" can make it). */
  exists: z.boolean(),
  writable: z.boolean(),
  freeBytes: z.number().nullable(),
  /** Plain-language result or error. */
  message: z.string(),
  /** Machine-readable reason when ok is false. */
  code: z
    .enum([
      "not_found",
      "not_a_folder",
      "permission",
      "unreachable",
      "auth_failed",
      "hostkey_unknown",
      "hostkey_mismatch",
      "vault_locked",
      "smb_missing",
      "encryption",
      "config_invalid",
      "failed",
    ])
    .nullable(),
  location: z.string(),
  /** For hostkey_unknown: the key to show the admin before trusting it. */
  hostKey: z
    .object({
      host: z.string(),
      port: z.number().int(),
      algorithm: z.string(),
      fingerprint: z.string(),
    })
    .nullable(),
});
export type StorageCheckResult = z.infer<typeof StorageCheckResultSchema>;

export const StorageBrowseRequestSchema = z.object({ path: z.string().max(1024).optional() });
export const StorageBrowseResultSchema = z.object({
  path: z.string(),
  parent: z.string().nullable(),
  entries: z.array(z.object({ name: z.string(), path: z.string() })),
  truncated: z.boolean(),
});
export type StorageBrowseResult = z.infer<typeof StorageBrowseResultSchema>;

export const TrustOkSchema = z.object({ ok: z.literal(true) });

export const StorageTrustHostKeyRequestSchema = z.object({
  connectionId: IdSchema,
  fingerprint: z.string().min(10).max(200),
});

// ───────────────────────────── asciicast v2 ─────────────────────────────

export interface AsciicastHeader {
  version: 2;
  width: number;
  height: number;
  timestamp?: number;
  title?: string;
  env?: Record<string, string>;
}

/** "o" = output, "r" = resize ("COLSxROWS"), "m" = marker. Input ("i") is never recorded. */
export interface AsciicastEvent {
  time: number;
  type: "o" | "r" | "m" | "i";
  data: string;
}

export interface AsciicastFile {
  header: AsciicastHeader;
  events: AsciicastEvent[];
  /** Seconds from start to the last event. */
  duration: number;
  /** Lines that could not be read (a truncated last line after a crash, for instance). */
  skippedLines: number;
}

/** Parse an asciicast v2 file (newline-delimited JSON). Throws on a missing/invalid header. */
export function parseAsciicast(text: string): AsciicastFile {
  const lines = text.split("\n");
  const first = lines.shift() ?? "";
  let header: unknown;
  try {
    header = JSON.parse(first);
  } catch {
    throw new Error("Not an asciicast file (bad header)");
  }
  const h = header as Partial<AsciicastHeader> | null;
  if (
    h === null ||
    h.version !== 2 ||
    typeof h.width !== "number" ||
    typeof h.height !== "number"
  ) {
    throw new Error("Not an asciicast v2 file");
  }
  const events: AsciicastEvent[] = [];
  let skippedLines = 0;
  let last = 0;
  for (const line of lines) {
    if (line.trim() === "") continue;
    try {
      const value: unknown = JSON.parse(line);
      if (
        Array.isArray(value) &&
        typeof value[0] === "number" &&
        (value[1] === "o" || value[1] === "r" || value[1] === "m" || value[1] === "i") &&
        typeof value[2] === "string"
      ) {
        // Times never go backwards, even in a hand-edited file.
        const [at, type, data] = value as [number, AsciicastEvent["type"], string];
        const time = Math.max(last, at);
        last = time;
        events.push({ time, type, data });
      } else {
        skippedLines += 1;
      }
    } catch {
      skippedLines += 1;
    }
  }
  return {
    header: { ...h, version: 2, width: h.width, height: h.height },
    events,
    duration: last,
    skippedLines,
  };
}

/**
 * Cap long idle gaps (like `asciinema play -i`): returns events with adjusted times so a coffee
 * break in the recording does not mean minutes of nothing during playback.
 */
export function capIdle(events: AsciicastEvent[], maxGapSeconds: number): AsciicastEvent[] {
  let shift = 0;
  let previous = 0;
  return events.map((event) => {
    const gap = event.time - previous;
    if (gap > maxGapSeconds) shift += gap - maxGapSeconds;
    previous = event.time;
    return { ...event, time: event.time - shift };
  });
}

/** Parse "COLSxROWS" from a resize event. */
export function parseResize(data: string): { cols: number; rows: number } | null {
  const match = /^(\d{1,4})x(\d{1,4})$/.exec(data);
  if (!match) return null;
  return { cols: Number(match[1]), rows: Number(match[2]) };
}
