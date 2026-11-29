import { mkdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { and, asc, desc, eq, inArray, lt, ne } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { AppSettings, Recording, RecordingStatus } from "@pitikaconsole/shared";
import type { AuditEvent } from "../audit/audit-log.js";
import type { Db } from "../db/index.js";
import { sessionRecordings } from "../db/schema.js";
import type { SessionRecordingRow } from "../db/schema.js";
import { conflict, notFound } from "../lib/errors.js";
import { nowIso, uuidv7 } from "../lib/ids.js";
import { AsciicastWriter } from "./asciicast-writer.js";

export type RecordedProtocol = "ssh" | "rdp" | "vnc" | "telnet";

export interface RecordingServiceOptions {
  db: Db;
  settings: () => AppSettings;
  /** This server's recordings folder (SSH asciicast files); null = SSH recording unavailable. */
  recordingDir: string | null;
  /** The shared folder as guacd sees it; null = RDP/VNC/Telnet recording unavailable. */
  guacdDir: string | null;
  /** The same shared folder as this server sees it. */
  localDir: string | null;
  maxBytes: number;
  maxTotalBytes: number;
  audit: (event: AuditEvent) => void;
  /** How long to wait after a guacd session ends before reading the file size. */
  guacSettleMs?: number;
  cleanupIntervalMs?: number;
  now?: () => number;
}

export interface RecordingStartInput {
  sessionId: string;
  protocol: RecordedProtocol;
  userId: string;
  username: string;
  deviceId: string;
  deviceName: string;
  connectionId: string;
  host: string;
}

/** Live SSH recorder handed to the session manager. */
export interface SshRecorder {
  id: string;
  output(chunk: Buffer): void;
  resize(cols: number, rows: number): void;
  close(): void;
}

/** guacd recording parameters (paths as guacd sees them). */
export interface GuacRecordingTarget {
  id: string;
  path: string;
  name: string;
}

function toRecording(row: SessionRecordingRow): Recording {
  return {
    id: row.id,
    sessionId: row.sessionId,
    protocol: row.protocol,
    format: row.format,
    userId: row.userId,
    username: row.username,
    deviceId: row.deviceId,
    deviceName: row.deviceName,
    connectionId: row.connectionId,
    host: row.host,
    startedAt: row.startedAt,
    endedAt: row.endedAt,
    sizeBytes: row.sizeBytes,
    status: row.status,
  };
}

function fileSize(path: string): number | null {
  try {
    return statSync(path).size;
  } catch {
    return null;
  }
}

/**
 * Session recordings: decides which sessions are recorded, writes SSH recordings itself, hands
 * guacd the folder and file name for RDP/VNC/Telnet, keeps the metadata table, and removes old
 * recordings (retention days + a total size cap). File names are always "<uuid>.cast" or
 * "<uuid>.guac", chosen here, so no request can steer a path.
 */
export class RecordingService {
  private readonly now: () => number;
  private timer: NodeJS.Timeout | null = null;
  private readonly pending = new Set<NodeJS.Timeout>();

  constructor(private readonly options: RecordingServiceOptions) {
    this.now = options.now ?? Date.now;
  }

  availability(): { sshAvailable: boolean; guacAvailable: boolean; hint: string | null } {
    const sshAvailable = this.options.recordingDir !== null;
    const guacAvailable = this.options.guacdDir !== null && this.options.localDir !== null;
    let hint: string | null = null;
    if (!sshAvailable) {
      hint = "No recordings folder: set PITIKA_RECORDING_DIR (or use a PITIKA_DATA_DIR on disk).";
    } else if (!guacAvailable) {
      hint =
        "RDP/VNC/Telnet recording needs a folder shared with guacd: set PITIKA_GUACD_RECORDING_DIR " +
        "(path inside the guacd container) and PITIKA_RECORDING_LOCAL_DIR (same folder on this " +
        "server). See docs/PHASE_6.md.";
    }
    return { sshAvailable, guacAvailable, hint };
  }

  /** Whether a new session on this connection should be recorded, per the global mode. */
  wants(protocol: string, connectionOptions: Record<string, unknown>): boolean {
    if (protocol !== "ssh" && protocol !== "rdp" && protocol !== "vnc" && protocol !== "telnet") {
      return false;
    }
    const { sshAvailable, guacAvailable } = this.availability();
    if (protocol === "ssh" ? !sshAvailable : !guacAvailable) return false;
    const mode = this.options.settings().recordings.mode;
    if (mode === "off") return false;
    if (mode === "all") return true;
    return connectionOptions.record === true;
  }

  private insert(input: RecordingStartInput, format: "asciicast" | "guac"): SessionRecordingRow {
    const id = uuidv7(this.now());
    const row: SessionRecordingRow = {
      id,
      sessionId: input.sessionId,
      protocol: input.protocol,
      format,
      userId: input.userId,
      username: input.username,
      deviceId: input.deviceId,
      deviceName: input.deviceName,
      connectionId: input.connectionId,
      host: input.host,
      fileName: `${id}.${format === "asciicast" ? "cast" : "guac"}`,
      startedAt: nowIso(this.now()),
      endedAt: null,
      sizeBytes: 0,
      status: "recording",
    };
    this.options.db.insert(sessionRecordings).values(row).run();
    return row;
  }

  private finish(id: string, sizeBytes: number, status: RecordingStatus): void {
    this.options.db
      .update(sessionRecordings)
      .set({ endedAt: nowIso(this.now()), sizeBytes, status })
      .where(eq(sessionRecordings.id, id))
      .run();
  }

  /** Start an SSH recording; null when recording is unavailable or the file cannot be created. */
  startSsh(
    input: RecordingStartInput,
    terminal: { cols: number; rows: number; term: string },
  ): SshRecorder | null {
    const dir = this.options.recordingDir;
    if (dir === null) return null;
    let writer: AsciicastWriter;
    let row: SessionRecordingRow;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      row = this.insert(input, "asciicast");
      writer = new AsciicastWriter(
        join(dir, row.fileName),
        {
          width: terminal.cols,
          height: terminal.rows,
          term: terminal.term,
          title: `${input.username}@${input.deviceName} (${input.host})`,
        },
        { maxBytes: this.options.maxBytes, now: this.now },
      );
    } catch {
      return null;
    }
    let closed = false;
    return {
      id: row.id,
      output: (chunk) => {
        writer.output(chunk);
      },
      resize: (cols, rows) => {
        writer.resize(cols, rows);
      },
      close: () => {
        if (closed) return;
        closed = true;
        const result = writer.close();
        this.finish(row.id, result.sizeBytes, result.truncated ? "truncated" : "complete");
      },
    };
  }

  /** Reserve a guacd recording; guacd writes the file itself into the shared folder. */
  startGuac(input: RecordingStartInput): GuacRecordingTarget | null {
    const guacdDir = this.options.guacdDir;
    if (guacdDir === null || this.options.localDir === null) return null;
    const row = this.insert(input, "guac");
    return { id: row.id, path: guacdDir, name: row.fileName };
  }

  /** After the session ends, give guacd a moment to flush, then record the file size. */
  finishGuac(id: string): void {
    const settle = this.options.guacSettleMs ?? 3000;
    const run = (): void => {
      const row = this.find(id);
      if (row === undefined || row.status !== "recording") return;
      const path = this.pathOf(row);
      const size = path === null ? null : fileSize(path);
      this.finish(id, size ?? 0, size === null ? "missing" : "complete");
    };
    if (settle <= 0) {
      run();
      return;
    }
    const timer = setTimeout(() => {
      this.pending.delete(timer);
      run();
    }, settle);
    timer.unref();
    this.pending.add(timer);
  }

  private find(id: string): SessionRecordingRow | undefined {
    return this.options.db
      .select()
      .from(sessionRecordings)
      .where(eq(sessionRecordings.id, id))
      .get();
  }

  getRow(id: string): SessionRecordingRow {
    const row = this.find(id);
    if (row === undefined) throw notFound("No such recording");
    return row;
  }

  get(id: string): Recording {
    return toRecording(this.getRow(id));
  }

  list(filter: {
    userId?: string | undefined;
    deviceId?: string | undefined;
    sessionId?: string | undefined;
    limit: number;
  }): Recording[] {
    const where: SQL[] = [];
    if (filter.userId !== undefined) where.push(eq(sessionRecordings.userId, filter.userId));
    if (filter.deviceId !== undefined) where.push(eq(sessionRecordings.deviceId, filter.deviceId));
    if (filter.sessionId !== undefined) {
      where.push(eq(sessionRecordings.sessionId, filter.sessionId));
    }
    return this.options.db
      .select()
      .from(sessionRecordings)
      .where(where.length > 0 ? and(...where) : undefined)
      .orderBy(desc(sessionRecordings.startedAt))
      .limit(filter.limit)
      .all()
      .map(toRecording);
  }

  /** Absolute path of a recording file on this server, or null when its folder is not set. */
  pathOf(row: SessionRecordingRow): string | null {
    const dir = row.format === "asciicast" ? this.options.recordingDir : this.options.localDir;
    return dir === null ? null : join(dir, row.fileName);
  }

  /** Remove the file and the row. Live recordings cannot be deleted. */
  delete(id: string): Recording {
    const row = this.getRow(id);
    if (row.status === "recording") {
      throw conflict("This session is still being recorded; end it first.", "recording_live");
    }
    this.removeRows([row]);
    return toRecording(row);
  }

  private removeRows(rows: SessionRecordingRow[]): void {
    if (rows.length === 0) return;
    for (const row of rows) {
      const path = this.pathOf(row);
      if (path !== null) rmSync(path, { force: true });
    }
    this.options.db
      .delete(sessionRecordings)
      .where(
        inArray(
          sessionRecordings.id,
          rows.map((row) => row.id),
        ),
      )
      .run();
  }

  /**
   * Retention: remove finished recordings older than the configured days, then the oldest ones
   * while the total exceeds the size cap. Each removal batch is audited as one entry.
   */
  cleanup(): { removed: number } {
    const days = this.options.settings().recordings.retentionDays;
    const cutoff = nowIso(this.now() - days * 24 * 60 * 60 * 1000);
    const old = this.options.db
      .select()
      .from(sessionRecordings)
      .where(
        and(lt(sessionRecordings.startedAt, cutoff), ne(sessionRecordings.status, "recording")),
      )
      .all();
    this.removeRows(old);
    const finished = this.options.db
      .select()
      .from(sessionRecordings)
      .where(ne(sessionRecordings.status, "recording"))
      .orderBy(asc(sessionRecordings.startedAt))
      .all();
    let total = finished.reduce((sum, row) => sum + row.sizeBytes, 0);
    const overCap: SessionRecordingRow[] = [];
    for (const row of finished) {
      if (total <= this.options.maxTotalBytes) break;
      overCap.push(row);
      total -= row.sizeBytes;
    }
    this.removeRows(overCap);
    const removed = old.length + overCap.length;
    if (removed > 0) {
      this.options.audit({
        action: "recording.cleanup",
        result: "success",
        target: "recordings",
        detail: { expired: old.length, overSizeCap: overCap.length, retentionDays: days },
      });
    }
    return { removed };
  }

  /**
   * Rows still marked "recording" belong to a previous run that stopped without closing them
   * (crash, kill). Settle them from what is on disk.
   */
  reconcile(): void {
    const stale = this.options.db
      .select()
      .from(sessionRecordings)
      .where(eq(sessionRecordings.status, "recording"))
      .all();
    for (const row of stale) {
      const path = this.pathOf(row);
      const size = path === null ? null : fileSize(path);
      this.finish(row.id, size ?? 0, size === null ? "missing" : "complete");
    }
  }

  start(): void {
    this.reconcile();
    this.cleanup();
    const every = this.options.cleanupIntervalMs ?? 60 * 60_000;
    if (every > 0) {
      this.timer = setInterval(() => {
        try {
          this.cleanup();
        } catch {
          // Retried at the next interval.
        }
      }, every);
      this.timer.unref();
    }
  }

  stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    for (const timer of this.pending) clearTimeout(timer);
    this.pending.clear();
  }
}
