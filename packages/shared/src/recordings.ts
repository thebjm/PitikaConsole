import { z } from "zod";
import { IdSchema, TimestampSchema } from "./domain.js";

// ───────────────────────────── Settings + recordings (Phase 6) ─────────────────────────────

/**
 * "off": nothing is recorded. "per-connection": only connections with the admin-set
 * "Record sessions" option. "all": every SSH, RDP, VNC and Telnet session.
 */
export const RecordingModeSchema = z.enum(["off", "per-connection", "all"]);
export type RecordingMode = z.infer<typeof RecordingModeSchema>;

export const AppSettingsSchema = z.object({
  recordings: z.object({
    mode: RecordingModeSchema,
    retentionDays: z.number().int().min(1).max(3650),
  }),
  discovery: z.object({
    /** Allow scans of public (internet) IPv4 ranges. Off by default. */
    allowPublicRanges: z.boolean(),
  }),
});
export type AppSettings = z.infer<typeof AppSettingsSchema>;

export const DEFAULT_APP_SETTINGS: AppSettings = {
  recordings: { mode: "per-connection", retentionDays: 30 },
  discovery: { allowPublicRanges: false },
};

export const UpdateAppSettingsRequestSchema = z
  .object({
    recordings: AppSettingsSchema.shape.recordings.partial().optional(),
    discovery: AppSettingsSchema.shape.discovery.partial().optional(),
  })
  .refine((value) => value.recordings !== undefined || value.discovery !== undefined, {
    error: "Nothing to update",
  });
export type UpdateAppSettingsRequest = z.input<typeof UpdateAppSettingsRequestSchema>;

/** Merge stored (possibly partial or outdated) settings over the defaults, field by field. */
export function normalizeAppSettings(raw: unknown): AppSettings {
  const record = (v: unknown): Record<string, unknown> =>
    typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
  const value = record(raw);
  const recordings = record(value.recordings);
  const discovery = record(value.discovery);
  const mode = RecordingModeSchema.safeParse(recordings.mode);
  const days = AppSettingsSchema.shape.recordings.shape.retentionDays.safeParse(
    recordings.retentionDays,
  );
  return {
    recordings: {
      mode: mode.success ? mode.data : DEFAULT_APP_SETTINGS.recordings.mode,
      retentionDays: days.success ? days.data : DEFAULT_APP_SETTINGS.recordings.retentionDays,
    },
    discovery: {
      allowPublicRanges:
        typeof discovery.allowPublicRanges === "boolean"
          ? discovery.allowPublicRanges
          : DEFAULT_APP_SETTINGS.discovery.allowPublicRanges,
    },
  };
}

export const AppSettingsResponseSchema = z.object({
  settings: AppSettingsSchema,
  recording: z.object({
    /** A recordings folder is configured on the server (SSH recording works). */
    sshAvailable: z.boolean(),
    /** guacd and the server share a recordings folder (RDP/VNC/Telnet recording works). */
    guacAvailable: z.boolean(),
    /** Why something is unavailable, for the UI. */
    hint: z.string().nullable(),
    maxRecordingMb: z.number(),
    maxTotalMb: z.number(),
  }),
  discovery: z.object({
    maxHosts: z.number().int(),
    defaultPorts: z.array(z.number().int()),
  }),
});
export type AppSettingsResponse = z.infer<typeof AppSettingsResponseSchema>;

export const RecordingFormatSchema = z.enum(["asciicast", "guac"]);
export type RecordingFormat = z.infer<typeof RecordingFormatSchema>;

export const RecordingStatusSchema = z.enum([
  "recording",
  "complete",
  "truncated",
  "missing",
  "failed",
]);
export type RecordingStatus = z.infer<typeof RecordingStatusSchema>;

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
