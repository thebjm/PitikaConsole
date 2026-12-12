import { mkdirSync, rmSync, statSync } from "node:fs";
import { runInVaultBackground } from "../vault/scope.js";
import { join } from "node:path";
import { and, asc, count, desc, eq, inArray, isNull, lt, lte, ne, or } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type {
  AppSettings,
  Recording,
  RecordingStatus,
  RecordingStorage,
} from "@pitikaconsole/shared";
import type { AuditEvent } from "../audit/audit-log.js";
import type { Db } from "../db/index.js";
import { sessionRecordings } from "../db/schema.js";
import type { SessionRecordingRow } from "../db/schema.js";
import { HttpError, conflict, notFound } from "../lib/errors.js";
import { nowIso, uuidv7 } from "../lib/ids.js";
import { AsciicastWriter } from "./asciicast-writer.js";
import { PitikaRecordingWriter } from "./pitika-writer.js";
import { StagingStorage, StorageError } from "./storage.js";
import type { StorageAdapter, StoredFile } from "./storage.js";

export type RecordedProtocol = "ssh" | "rdp" | "vnc" | "telnet";

/** How a recording file is written: asciicast (SSH, PitikaEngine terminals), the Classic engine's
 * own format, or a PitikaEngine screen recording (E4). */
export type RecordingFileFormat = "asciicast" | "remote" | "pitika";

/** File name extension for a recording format. */
export function recordingExtension(format: RecordingFileFormat): string {
  return format === "asciicast" ? "cast" : format === "remote" ? "remote" : "pitikarec";
}

export interface RecordingServiceOptions {
  db: Db;
  settings: () => AppSettings;
  /** This server's recordings folder (SSH asciicast files); null = SSH recording unavailable. */
  recordingDir: string | null;
  /** The shared folder as engine sees it; null = RDP/VNC/Telnet recording unavailable. */
  engineDir: string | null;
  /** The same shared folder as this server sees it. */
  localDir: string | null;
  /** Per-recording cap (a number, or a function so admins can change it at runtime). */
  maxBytes: number | (() => number);
  maxTotalBytes: number | (() => number);
  audit: (event: AuditEvent) => void;
  /**
   * Adapter for a storage target (folder, SFTP, SMB). Without it every recording stays in the
   * staging folder, as before.
   */
  storageFor?: (storage: RecordingStorage, format: RecordingFileFormat) => StorageAdapter;
  /** How long to wait after a engine session ends before reading the file size. */
  remoteSettleMs?: number;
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

/** Live PitikaEngine screen recorder (E4) handed to an engine session. */
export interface PitikaRecorder {
  id: string;
  /** One engine → browser display message (opcode byte + payload). */
  message(bytes: Uint8Array): void;
  close(): void;
}

/** engine recording parameters (paths as engine sees them). */
export interface RemoteRecordingTarget {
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
    storageType: row.storage.type,
    storageLabel: row.storageLabel,
    transfer: row.transfer,
    transferError: row.transferError,
  };
}

/** Wait before retry n (1-based) of a failed move to the storage target. */
const RETRY_DELAYS_MS = [30_000, 2 * 60_000, 10 * 60_000, 30 * 60_000, 60 * 60_000];
/** After this many failed tries the recording is marked "failed" (an admin can retry it). */
export const MAX_TRANSFER_ATTEMPTS = RETRY_DELAYS_MS.length + 1;

function message(error: unknown): string {
  if (error instanceof StorageError || error instanceof HttpError) return error.message;
  return error instanceof Error ? error.message.slice(0, 300) : "Unknown error";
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
 * engine the folder and file name for RDP/VNC/Telnet, keeps the metadata table, and removes old
 * recordings (retention days + a total size cap). File names are always "<uuid>.cast" or
 * "<uuid>.remote", chosen here, so no request can steer a path.
 */
export class RecordingService {
  private readonly now: () => number;
  private timer: NodeJS.Timeout | null = null;
  private readonly pending = new Set<NodeJS.Timeout>();
  private retryTimer: NodeJS.Timeout | null = null;
  private transferring: Promise<void> | null = null;
  private stopped = false;

  constructor(private readonly options: RecordingServiceOptions) {
    this.now = options.now ?? Date.now;
  }

  private maxBytes(): number {
    const value = this.options.maxBytes;
    return typeof value === "function" ? value() : value;
  }

  private maxTotalBytes(): number {
    const value = this.options.maxTotalBytes;
    return typeof value === "function" ? value() : value;
  }

  private stagingDir(format: RecordingFileFormat): string | null {
    // PitikaEngine recordings are written by this server, like SSH ones.
    return format === "remote" ? this.options.localDir : this.options.recordingDir;
  }

  private adapterFor(row: Pick<SessionRecordingRow, "storage" | "format">): StorageAdapter {
    if (row.storage.type === "staging" || this.options.storageFor === undefined) {
      return new StagingStorage(this.stagingDir(row.format));
    }
    return this.options.storageFor(row.storage, row.format);
  }

  /** True while the file sits in the staging folder (not moved, or never meant to move). */
  private inStaging(row: SessionRecordingRow): boolean {
    return row.storage.type === "staging" || row.transfer !== "stored";
  }

  availability(): { sshAvailable: boolean; remoteAvailable: boolean; hint: string | null } {
    const sshAvailable = this.options.recordingDir !== null;
    const remoteAvailable = this.options.engineDir !== null && this.options.localDir !== null;
    let hint: string | null = null;
    if (!sshAvailable) {
      hint = "No recordings folder: set PITIKA_RECORDING_DIR (or use a PITIKA_DATA_DIR on disk).";
    } else if (!remoteAvailable) {
      hint =
        "RDP/VNC/Telnet recording needs a folder shared with engine: set PITIKA_ENGINE_RECORDING_DIR " +
        "(path as the remote engine sees it) and PITIKA_RECORDING_LOCAL_DIR (same folder on this " +
        "server). See docs/PHASE_6.md.";
    }
    return { sshAvailable, remoteAvailable, hint };
  }

  /**
   * Whether a new session on this connection should be recorded, per the global mode. `format`
   * is how it would be recorded: SSH and PitikaEngine terminals write asciicast files themselves;
   * Classic engine sessions are recorded by that engine.
   */
  wants(
    protocol: string,
    connectionOptions: Record<string, unknown>,
    format: RecordingFileFormat = protocol === "ssh" ? "asciicast" : "remote",
  ): boolean {
    if (protocol !== "ssh" && protocol !== "rdp" && protocol !== "vnc" && protocol !== "telnet") {
      return false;
    }
    const { sshAvailable, remoteAvailable } = this.availability();
    if (format === "remote" ? !remoteAvailable : !sshAvailable) return false;
    const mode = this.options.settings().recordings.mode;
    if (mode === "off") return false;
    if (mode === "all") return true;
    return connectionOptions.record === true;
  }

  private insert(input: RecordingStartInput, format: RecordingFileFormat): SessionRecordingRow {
    const id = uuidv7(this.now());
    const target = this.options.settings().recordings.storage;
    const useTarget = target.type !== "staging" && this.options.storageFor !== undefined;
    const storage: RecordingStorage = useTarget ? target : { type: "staging" };
    let storageLabel = "Built-in recordings folder";
    if (useTarget && this.options.storageFor !== undefined) {
      try {
        storageLabel = this.options.storageFor(storage, format).label;
      } catch {
        storageLabel = storage.type;
      }
    }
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
      fileName: `${id}.${recordingExtension(format)}`,
      startedAt: nowIso(this.now()),
      endedAt: null,
      sizeBytes: 0,
      status: "recording",
      storage,
      storageLabel,
      transfer: useTarget ? "pending" : "stored",
      transferError: null,
      transferAttempts: 0,
      nextAttemptAt: null,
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
    const row = this.find(id);
    if (row === undefined || row.transfer !== "pending") return;
    if (status === "missing" || status === "failed") {
      this.setTransfer(id, {
        transfer: "failed",
        transferError: "The recording file was not found.",
      });
      return;
    }
    this.kick();
  }

  private setTransfer(
    id: string,
    fields: Partial<
      Pick<
        SessionRecordingRow,
        "transfer" | "transferError" | "transferAttempts" | "nextAttemptAt" | "sizeBytes"
      >
    >,
  ): void {
    this.options.db.update(sessionRecordings).set(fields).where(eq(sessionRecordings.id, id)).run();
  }

  // ───────────── Moving finished recordings to the storage target ─────────────

  /** Start (or continue) the transfer queue. One file at a time; safe to call often. */
  kick(): void {
    if (this.stopped || this.transferring !== null) return;
    this.transferring = this.drain().finally(() => {
      this.transferring = null;
    });
  }

  /** Resolves when the queue is idle (tests). */
  async idle(): Promise<void> {
    while (this.transferring !== null) await this.transferring;
  }

  private nextDue(): SessionRecordingRow | undefined {
    const now = nowIso(this.now());
    return this.options.db
      .select()
      .from(sessionRecordings)
      .where(
        and(
          eq(sessionRecordings.transfer, "pending"),
          ne(sessionRecordings.status, "recording"),
          or(isNull(sessionRecordings.nextAttemptAt), lte(sessionRecordings.nextAttemptAt, now)),
        ),
      )
      .orderBy(asc(sessionRecordings.startedAt))
      .limit(1)
      .get();
  }

  private async drain(): Promise<void> {
    for (;;) {
      if (this.stopped) return;
      const row = this.nextDue();
      if (row === undefined) return;
      // Not tied to one person: may use any session's unlocked vault key (SFTP/SMB logins).
      await runInVaultBackground(() => this.transferOne(row));
    }
  }

  private async transferOne(row: SessionRecordingRow): Promise<void> {
    const dir = this.stagingDir(row.format);
    this.setTransfer(row.id, { transfer: "uploading" });
    try {
      if (dir === null)
        throw new StorageError("config_invalid", "The staging folder is not configured.");
      const size = await this.adapterFor(row).put(join(dir, row.fileName), row.fileName);
      this.setTransfer(row.id, {
        transfer: "stored",
        transferError: null,
        nextAttemptAt: null,
        sizeBytes: size,
      });
    } catch (error) {
      if (!this.find(row.id)) return; // deleted meanwhile
      const text = message(error);
      if (error instanceof StorageError && error.code === "vault_locked") {
        // Not the target's fault: wait for an unlock without using up a try.
        this.setTransfer(row.id, {
          transfer: "pending",
          transferError: text,
          nextAttemptAt: nowIso(this.now() + 30_000),
        });
        return;
      }
      const attempts = row.transferAttempts + 1;
      if (attempts >= MAX_TRANSFER_ATTEMPTS) {
        this.setTransfer(row.id, {
          transfer: "failed",
          transferError: text,
          transferAttempts: attempts,
          nextAttemptAt: null,
        });
        this.options.audit({
          action: "recording.transfer",
          result: "failure",
          deviceId: row.deviceId,
          protocol: row.protocol,
          target: `recording:${row.id}`,
          detail: { storage: row.storageLabel, attempts, error: text },
        });
        return;
      }
      const delay = RETRY_DELAYS_MS[attempts - 1] ?? 60 * 60_000;
      this.setTransfer(row.id, {
        transfer: "pending",
        transferError: text,
        transferAttempts: attempts,
        nextAttemptAt: nowIso(this.now() + delay),
      });
    }
  }

  /** Admins: try a failed (or waiting) move again now. */
  retry(id: string): Recording {
    const row = this.getRow(id);
    if (row.transfer === "stored") {
      throw conflict("This recording is already stored at its target.", "transfer_done");
    }
    if (row.transfer === "uploading") {
      throw conflict("This recording is being moved right now.", "transfer_running");
    }
    if (row.status === "recording") {
      throw conflict("This session is still being recorded.", "recording_live");
    }
    this.setTransfer(id, { transfer: "pending", transferAttempts: 0, nextAttemptAt: null });
    this.kick();
    return this.get(id);
  }

  /** Waiting/failed moves, for the settings panel. */
  transferCounts(): { pending: number; failed: number } {
    const rows = this.options.db
      .select({ transfer: sessionRecordings.transfer, n: count() })
      .from(sessionRecordings)
      .where(inArray(sessionRecordings.transfer, ["pending", "uploading", "failed"]))
      .groupBy(sessionRecordings.transfer)
      .all();
    let pending = 0;
    let failed = 0;
    for (const row of rows) {
      if (row.transfer === "failed") failed += row.n;
      else pending += row.n;
    }
    return { pending, failed };
  }

  /**
   * Open a recording for playback/download, wherever it is: the staging folder until it has
   * been moved, the target after. A file caught mid-move is looked for in both places.
   */
  async openFile(row: SessionRecordingRow): Promise<StoredFile> {
    if (this.inStaging(row)) {
      const staging = new StagingStorage(this.stagingDir(row.format));
      try {
        return await staging.open(row.fileName);
      } catch (error) {
        if (row.storage.type === "staging") throw error;
        return this.adapterFor(row).open(row.fileName);
      }
    }
    return this.adapterFor(row).open(row.fileName);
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
        { maxBytes: this.maxBytes(), now: this.now },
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

  /**
   * Start a PitikaEngine screen recording (VNC/RDP on PitikaEngine, E4); written by this server
   * into the recordings folder like SSH recordings. Null when unavailable or not creatable.
   */
  startPitika(
    input: RecordingStartInput,
    screen: { width: number; height: number },
  ): PitikaRecorder | null {
    const dir = this.options.recordingDir;
    if (dir === null) return null;
    let writer: PitikaRecordingWriter;
    let row: SessionRecordingRow;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      row = this.insert(input, "pitika");
      writer = new PitikaRecordingWriter(
        join(dir, row.fileName),
        {
          protocol: input.protocol,
          width: screen.width,
          height: screen.height,
          title: `${input.username}@${input.deviceName} (${input.host})`,
        },
        { maxBytes: this.maxBytes(), now: this.now },
      );
    } catch {
      return null;
    }
    let closed = false;
    return {
      id: row.id,
      message: (bytes) => {
        writer.message(bytes);
      },
      close: () => {
        if (closed) return;
        closed = true;
        const result = writer.close();
        this.finish(row.id, result.sizeBytes, result.truncated ? "truncated" : "complete");
      },
    };
  }

  /** Reserve a engine recording; engine writes the file itself into the shared folder. */
  startRemote(input: RecordingStartInput): RemoteRecordingTarget | null {
    const engineDir = this.options.engineDir;
    if (engineDir === null || this.options.localDir === null) return null;
    const row = this.insert(input, "remote");
    return { id: row.id, path: engineDir, name: row.fileName };
  }

  /** After the session ends, give engine a moment to flush, then record the file size. */
  finishRemote(id: string): void {
    const settle = this.options.remoteSettleMs ?? 3000;
    // engine may still be flushing: wait until the size stops changing (up to 10 more checks).
    const run = (previous: number | null, checks: number): void => {
      const row = this.find(id);
      if (row === undefined || row.status !== "recording") return;
      const path = this.stagingPath(row);
      const size = path === null ? null : fileSize(path);
      if (size !== null && size !== previous && checks < 10 && settle > 0) {
        this.later(() => {
          run(size, checks + 1);
        }, 1000);
        return;
      }
      this.finish(id, size ?? 0, size === null ? "missing" : "complete");
    };
    if (settle <= 0) {
      run(null, 0);
      return;
    }
    this.later(() => {
      run(null, 0);
    }, settle);
  }

  private later(run: () => void, ms: number): void {
    const timer = setTimeout(() => {
      this.pending.delete(timer);
      run();
    }, ms);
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

  /** Where the file is written first on this server (null when that folder is not set). */
  stagingPath(row: SessionRecordingRow): string | null {
    const dir = this.stagingDir(row.format);
    return dir === null ? null : join(dir, row.fileName);
  }

  /**
   * Absolute path of a recording file on this server: the staging copy, or the target folder for
   * local targets. Null when the file lives on SFTP/SMB or its folder is not set.
   */
  pathOf(row: SessionRecordingRow): string | null {
    if (this.inStaging(row)) return this.stagingPath(row);
    return row.storage.type === "local" ? join(row.storage.path, row.fileName) : null;
  }

  /** Remove the file (at its target too) and the row. Live recordings cannot be deleted. */
  async delete(id: string): Promise<Recording> {
    const row = this.getRow(id);
    if (row.status === "recording") {
      throw conflict("This session is still being recorded; end it first.", "recording_live");
    }
    if (row.transfer === "uploading") {
      throw conflict(
        "This recording is being moved to storage; try again in a moment.",
        "transfer_running",
      );
    }
    const failed = await this.removeRows([row]);
    if (failed.length > 0) {
      throw new HttpError(
        502,
        "storage_failed",
        `Could not delete the file at ${row.storageLabel}: ${failed[0]?.error ?? ""}`,
      );
    }
    return toRecording(row);
  }

  /** Delete files then rows; rows whose remote file could not be deleted are kept (retried later). */
  private async removeRows(
    rows: SessionRecordingRow[],
  ): Promise<{ row: SessionRecordingRow; error: string }[]> {
    if (rows.length === 0) return [];
    const failed: { row: SessionRecordingRow; error: string }[] = [];
    const removed: string[] = [];
    for (const row of rows) {
      try {
        if (!this.inStaging(row)) await this.adapterFor(row).remove(row.fileName);
        const staging = this.stagingPath(row);
        if (staging !== null) rmSync(staging, { force: true });
        removed.push(row.id);
      } catch (error) {
        failed.push({ row, error: message(error) });
      }
    }
    if (removed.length > 0) {
      this.options.db.delete(sessionRecordings).where(inArray(sessionRecordings.id, removed)).run();
    }
    return failed;
  }

  /**
   * Retention: remove finished recordings older than the configured days, then the oldest ones
   * while the total exceeds the size cap. Each removal batch is audited as one entry.
   */
  async cleanup(): Promise<{ removed: number; failed: number }> {
    const days = this.options.settings().recordings.retentionDays;
    const cutoff = nowIso(this.now() - days * 24 * 60 * 60 * 1000);
    const old = this.options.db
      .select()
      .from(sessionRecordings)
      .where(
        and(
          lt(sessionRecordings.startedAt, cutoff),
          ne(sessionRecordings.status, "recording"),
          ne(sessionRecordings.transfer, "uploading"),
        ),
      )
      .all();
    const oldFailed = await this.removeRows(old);
    const finished = this.options.db
      .select()
      .from(sessionRecordings)
      .where(
        and(ne(sessionRecordings.status, "recording"), ne(sessionRecordings.transfer, "uploading")),
      )
      .orderBy(asc(sessionRecordings.startedAt))
      .all();
    let total = finished.reduce((sum, row) => sum + row.sizeBytes, 0);
    const cap = this.maxTotalBytes();
    const overCap: SessionRecordingRow[] = [];
    for (const row of finished) {
      if (total <= cap) break;
      overCap.push(row);
      total -= row.sizeBytes;
    }
    const capFailed = await this.removeRows(overCap);
    const failed = oldFailed.length + capFailed.length;
    const removed = old.length + overCap.length - failed;
    if (removed > 0 || failed > 0) {
      this.options.audit({
        action: "recording.cleanup",
        result: failed > 0 ? "failure" : "success",
        target: "recordings",
        detail: {
          expired: old.length - oldFailed.length,
          overSizeCap: overCap.length - capFailed.length,
          retentionDays: days,
          ...(failed > 0
            ? { notDeleted: failed, error: (oldFailed[0] ?? capFailed[0])?.error ?? "" }
            : {}),
        },
      });
    }
    return { removed, failed };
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
      const path = this.stagingPath(row);
      const size = path === null ? null : fileSize(path);
      this.finish(row.id, size ?? 0, size === null ? "missing" : "complete");
    }
    // A move cut off by a restart starts over (put() never leaves a half file under the name).
    this.options.db
      .update(sessionRecordings)
      .set({ transfer: "pending", nextAttemptAt: null })
      .where(eq(sessionRecordings.transfer, "uploading"))
      .run();
  }

  start(): void {
    this.stopped = false;
    this.reconcile();
    void this.cleanup().catch(() => undefined);
    this.kick();
    const every = this.options.cleanupIntervalMs ?? 60 * 60_000;
    if (every > 0) {
      this.timer = setInterval(() => {
        this.cleanup().catch(() => {
          // Retried at the next interval.
        });
      }, every);
      this.timer.unref();
      // Retries that came due (and moves that were waiting for an unlocked vault).
      this.retryTimer = setInterval(() => {
        this.kick();
      }, 30_000);
      this.retryTimer.unref();
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    if (this.retryTimer !== null) clearInterval(this.retryTimer);
    this.retryTimer = null;
    for (const timer of this.pending) clearTimeout(timer);
    this.pending.clear();
  }
}
