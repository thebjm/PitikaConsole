import { closeSync, openSync, writeSync } from "node:fs";

/** First bytes of every PitikaEngine recording (docs/ENGINE_RECORDING.md). */
export const PITIKA_RECORDING_MAGIC = "PITIKAREC1\n";

export interface PitikaRecordingHeader {
  protocol: string;
  width: number;
  height: number;
  title?: string;
}

export interface PitikaWriterOptions {
  /** Stop recording (the session goes on) once the file would grow past this. */
  maxBytes: number;
  now?: () => number;
}

export interface PitikaWriterResult {
  sizeBytes: number;
  truncated: boolean;
}

/**
 * Writes a PitikaEngine screen recording: the magic line, one JSON header line, then records of
 * `u32 milliseconds since start, u32 length, message` (big-endian), where each message is one
 * engine → browser display message exactly as it went to the browser (SIZE, RECT_*, CURSOR,
 * FRAME_END, BELL). Keyboard, mouse and clipboard are never written, so typed passwords cannot
 * end up in a recording (the screen still shows whatever the remote computer draws, e.g. the
 * dots of a password field).
 *
 * The file is created with mode 0600 and written synchronously, so a crash leaves a readable file
 * up to the last complete record.
 */
export class PitikaRecordingWriter {
  private fd: number | null;
  private readonly startedAt: number;
  private readonly now: () => number;
  private bytes = 0;
  private truncated = false;

  constructor(
    readonly path: string,
    header: PitikaRecordingHeader,
    private readonly options: PitikaWriterOptions,
  ) {
    this.now = options.now ?? Date.now;
    this.startedAt = this.now();
    this.fd = openSync(path, "wx", 0o600);
    this.append(
      Buffer.from(
        `${PITIKA_RECORDING_MAGIC}${JSON.stringify({
          version: 1,
          protocol: header.protocol,
          width: header.width,
          height: header.height,
          timestamp: Math.floor(this.startedAt / 1000),
          ...(header.title === undefined ? {} : { title: header.title }),
        })}\n`,
        "utf8",
      ),
    );
  }

  get sizeBytes(): number {
    return this.bytes;
  }

  /** One display message (opcode byte + payload). */
  message(bytes: Uint8Array): void {
    if (this.fd === null || this.truncated || bytes.byteLength === 0) return;
    if (this.bytes + 8 + bytes.byteLength > this.options.maxBytes) {
      this.truncated = true;
      return;
    }
    const head = Buffer.alloc(8);
    head.writeUInt32BE(Math.min(0xffffffff, Math.max(0, this.now() - this.startedAt)), 0);
    head.writeUInt32BE(bytes.byteLength, 4);
    this.append(head);
    this.append(bytes);
  }

  close(): PitikaWriterResult {
    if (this.fd !== null) {
      closeSync(this.fd);
      this.fd = null;
    }
    return { sizeBytes: this.bytes, truncated: this.truncated };
  }

  private append(buffer: Uint8Array): void {
    if (this.fd === null) return;
    writeSync(this.fd, buffer);
    this.bytes += buffer.byteLength;
  }
}
