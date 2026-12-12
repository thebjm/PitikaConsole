import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { ENGINE_FILE_STATUS, encodeEngineMessage } from "@pitikaconsole/shared";
import type { EngineMessage } from "@pitikaconsole/shared";

/** First id of server → browser files (browser upload ids stay below it). */
export const DOWNLOAD_ID_BASE = 0x8000_0000;
/** Name of the drive folder files are sent to the browser from (same as the Classic engine). */
export const DRIVE_DOWNLOAD_FOLDER = "Download";
/** How often the Download folder is looked at. */
const SCAN_MS = 1000;
/** Bytes per FILE_DATA message to the browser. */
const DOWNLOAD_CHUNK = 256 * 1024;
/** Wait while this much is still queued for the browser. */
const DOWNLOAD_BACKLOG = 2 * 1024 * 1024;

/** Sending to the browser outside the relay (given by the session manager once the tab is attached). */
export interface EngineBrowserIo {
  send(bytes: Uint8Array): void;
  /** Bytes still queued on the browser socket. */
  buffered(): number;
  /** False once the session has ended. */
  open(): boolean;
}

export interface EngineDriveOptions {
  /** This server's folder holding per-session drives (writable). */
  root: string;
  sessionId: string;
  maxUploadBytes: number;
  maxDownloadBytes: number;
  audit: (
    action: "file.upload" | "file.download",
    file: { name: string; bytes: number },
    result: "success" | "failure",
    reason?: string,
  ) => void;
  /** Tests: a faster Download folder scan. */
  scanMs?: number;
}

interface Upload {
  name: string;
  fd: number;
  path: string;
  bytes: number;
  size: number;
}

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * A file name from the browser made safe for one folder level: no path separators, no control
 * characters, no "." / "..", at most 200 characters. Null when nothing usable is left.
 */
export function safeFileName(name: string): string | null {
  // eslint-disable-next-line no-control-regex
  const cleaned = name.replace(/[\u0000-\u001f\u007f/\\:*?"<>|]/g, "_").trim();
  const cut = cleaned.slice(0, 200).replace(/[. ]+$/, "");
  if (cut === "" || cut === "." || cut === "..") return null;
  return cut;
}

/**
 * The RDP shared drive of one PitikaEngine session (E4), same behaviour as the Classic engine:
 * a fresh folder per session that Windows sees as a drive; browser uploads land in its top
 * folder; files put into its "Download" folder are sent to the browser and then removed; the
 * whole folder is deleted when the session ends. The engine serves the folder to Windows itself
 * (RDPDR); this class only handles the browser side.
 */
export class EngineDrive {
  readonly dir: string;
  private readonly uploads = new Map<number, Upload>();
  private io: EngineBrowserIo | null = null;
  private timer: NodeJS.Timeout | null = null;
  private sending = false;
  private closed = false;
  /** Download ids start at 2^31 so they never clash with the browser's upload ids. */
  private nextDownloadId = DOWNLOAD_ID_BASE;
  /** Download folder entries seen last scan: name → "size:mtime". */
  private seen = new Map<string, string>();
  /** Files refused (too large): not offered again unless they change. */
  private refused = new Map<string, string>();

  constructor(private readonly options: EngineDriveOptions) {
    if (!SESSION_ID.test(options.sessionId)) throw new Error("bad session id");
    this.dir = join(options.root, `pitika-${options.sessionId}`);
  }

  /** Create the folder (and its Download folder). Throws when the root is not writable. */
  create(): void {
    mkdirSync(join(this.dir, DRIVE_DOWNLOAD_FOLDER), { recursive: true, mode: 0o700 });
  }

  /** The browser tab is attached: start offering Download folder files. */
  attach(io: EngineBrowserIo): void {
    this.io = io;
    if (this.timer !== null || this.closed) return;
    this.timer = setInterval(() => {
      this.scan();
    }, this.options.scanMs ?? SCAN_MS);
    this.timer.unref();
  }

  private send(message: EngineMessage): void {
    if (this.io?.open() === true) this.io.send(encodeEngineMessage(message));
  }

  private status(id: number, ok: boolean, message: string): void {
    this.send({
      type: "fileStatus",
      id,
      code: ok ? ENGINE_FILE_STATUS.done : ENGINE_FILE_STATUS.failed,
      message,
    });
  }

  // ───────────── uploads (browser → drive) ─────────────

  /** A FILE_* message from the browser (already decoded). */
  fromBrowser(message: EngineMessage): void {
    if (this.closed) return;
    switch (message.type) {
      case "fileBegin":
        this.begin(message.id, message.name, message.size);
        return;
      case "fileData":
        this.data(message.id, message.data);
        return;
      case "fileEnd":
        this.end(message.id);
        return;
      case "fileStatus":
        // The browser gave up on an upload.
        this.abort(message.id, "cancelled");
        return;
      default:
        return;
    }
  }

  private begin(id: number, rawName: string, size: number): void {
    const name = safeFileName(rawName);
    if (this.uploads.has(id)) this.abort(id, "restarted");
    if (name === null) {
      this.status(id, false, "That file name cannot be used.");
      return;
    }
    if (size > this.options.maxUploadBytes) {
      this.options.audit("file.upload", { name, bytes: size }, "failure", "too_large");
      this.status(id, false, "Upload larger than the server limit.");
      return;
    }
    if (this.uploads.size >= 8) {
      this.status(id, false, "Too many uploads at once.");
      return;
    }
    const dot = name.lastIndexOf(".");
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : "";
    for (let n = 0; n < 100; n++) {
      const candidate = n === 0 ? name : `${stem} (${String(n)})${ext}`;
      const path = join(this.dir, candidate);
      try {
        // "wx": never overwrite (or follow a link to) anything already there.
        const fd = openSync(path, "wx", 0o600);
        this.uploads.set(id, { name: candidate, fd, path, bytes: 0, size });
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") break;
      }
    }
    this.status(id, false, "Could not create the file on the shared drive.");
  }

  private data(id: number, data: Uint8Array): void {
    const upload = this.uploads.get(id);
    if (upload === undefined) return;
    upload.bytes += data.byteLength;
    if (upload.bytes > this.options.maxUploadBytes || upload.bytes > upload.size) {
      this.options.audit("file.upload", upload, "failure", "too_large");
      this.drop(id, upload);
      this.status(id, false, "Upload larger than the server limit.");
      return;
    }
    try {
      writeSync(upload.fd, data);
    } catch {
      this.options.audit("file.upload", upload, "failure", "write_failed");
      this.drop(id, upload);
      this.status(id, false, "Could not write the file (is the drive full?).");
    }
  }

  private end(id: number): void {
    const upload = this.uploads.get(id);
    if (upload === undefined) return;
    this.uploads.delete(id);
    closeSync(upload.fd);
    this.options.audit("file.upload", upload, "success");
    this.status(id, true, `Saved as ${upload.name}`);
  }

  private abort(id: number, reason: string): void {
    const upload = this.uploads.get(id);
    if (upload === undefined) return;
    this.options.audit("file.upload", upload, "failure", reason);
    this.drop(id, upload);
  }

  private drop(id: number, upload: Upload): void {
    this.uploads.delete(id);
    try {
      closeSync(upload.fd);
    } catch {
      // already closed
    }
    rmSync(upload.path, { force: true });
  }

  // ───────────── downloads (drive Download folder → browser) ─────────────

  /** Look at the Download folder; send one file that has stopped changing. Exposed for tests. */
  scan(): void {
    if (this.closed || this.sending || this.io?.open() !== true) return;
    const folder = join(this.dir, DRIVE_DOWNLOAD_FOLDER);
    let names: string[];
    try {
      names = readdirSync(folder);
    } catch {
      return;
    }
    const now = new Map<string, string>();
    let ready: { name: string; size: number } | null = null;
    for (const name of names) {
      let stat;
      try {
        stat = lstatSync(join(folder, name));
      } catch {
        continue;
      }
      // Only plain files: never follow links, never send folders.
      if (!stat.isFile()) continue;
      const mark = `${String(stat.size)}:${String(stat.mtimeMs)}`;
      now.set(name, mark);
      if (this.refused.get(name) === mark) continue;
      // Unchanged since the last look: Windows has finished writing it.
      if (ready === null && this.seen.get(name) === mark) ready = { name, size: stat.size };
    }
    this.seen = now;
    for (const name of [...this.refused.keys()]) if (!now.has(name)) this.refused.delete(name);
    if (ready === null) return;
    if (ready.size > this.options.maxDownloadBytes) {
      this.refused.set(ready.name, now.get(ready.name) ?? "");
      this.options.audit(
        "file.download",
        { name: ready.name, bytes: ready.size },
        "failure",
        "too_large",
      );
      const id = this.nextDownloadId++;
      this.status(id, false, `${ready.name} is larger than the server's download limit.`);
      return;
    }
    void this.sendFile(join(folder, ready.name), ready.name, ready.size);
  }

  private async sendFile(path: string, name: string, size: number): Promise<void> {
    this.sending = true;
    const id = this.nextDownloadId++;
    let fd: number | null = null;
    let sent = 0;
    try {
      fd = openSync(path, "r");
      this.send({ type: "fileBegin", id, size, name });
      const buffer = Buffer.alloc(DOWNLOAD_CHUNK);
      for (;;) {
        if (!this.live()) throw new Error("session ended");
        while (this.backlog() > DOWNLOAD_BACKLOG) {
          await new Promise((resolve) => setTimeout(resolve, 50));
          if (!this.live()) throw new Error("session ended");
        }
        const n = readSync(fd, buffer, 0, DOWNLOAD_CHUNK, null);
        if (n === 0) break;
        sent += n;
        if (sent > this.options.maxDownloadBytes) throw new Error("too_large");
        this.send({ type: "fileData", id, data: buffer.subarray(0, n) });
      }
      this.send({ type: "fileEnd", id });
      closeSync(fd);
      fd = null;
      unlinkSync(path);
      this.options.audit("file.download", { name, bytes: sent }, "success");
    } catch (error) {
      if (fd !== null) closeSync(fd);
      const reason = error instanceof Error ? error.message.slice(0, 60) : "failed";
      this.options.audit("file.download", { name, bytes: sent }, "failure", reason);
      this.status(id, false, `Could not send ${name}.`);
      this.refused.set(name, this.seen.get(name) ?? "");
    } finally {
      this.sending = false;
    }
  }

  private live(): boolean {
    return !this.closed && this.io?.open() === true;
  }

  private backlog(): number {
    return this.io?.buffered() ?? 0;
  }

  /** Session over: stop, and delete the folder with everything in it. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    for (const [id, upload] of [...this.uploads]) this.drop(id, upload);
    rmSync(this.dir, { recursive: true, force: true });
  }
}
