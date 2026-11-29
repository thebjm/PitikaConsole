import { closeSync, openSync, writeSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";

export interface AsciicastWriterOptions {
  /** Stop recording (the session goes on) once the file would grow past this. */
  maxBytes: number;
  now?: () => number;
}

export interface AsciicastResult {
  sizeBytes: number;
  truncated: boolean;
}

/**
 * Writes an asciicast v2 file (https://docs.asciinema.org/manual/asciicast/v2/): one JSON header
 * line, then one `[seconds, "o" | "r" | "m", data]` line per event. Only terminal OUTPUT and
 * resizes are written: keystrokes ("i" events) are never recorded, because what a user types
 * includes passwords (sudo, su, ssh to the next host...). Note that output still shows whatever
 * the remote side echoes.
 *
 * The file is created with mode 0600 and written synchronously in small appends, so a crash
 * leaves a readable file up to the last complete line.
 */
export class AsciicastWriter {
  private fd: number | null;
  private readonly decoder = new StringDecoder("utf8");
  private readonly startedAt: number;
  private readonly now: () => number;
  private bytes = 0;
  private truncated = false;

  constructor(
    readonly path: string,
    header: { width: number; height: number; title?: string; term?: string },
    private readonly options: AsciicastWriterOptions,
  ) {
    this.now = options.now ?? Date.now;
    this.startedAt = this.now();
    // "wx": never overwrite an existing file.
    this.fd = openSync(path, "wx", 0o600);
    this.append(
      `${JSON.stringify({
        version: 2,
        width: header.width,
        height: header.height,
        timestamp: Math.floor(this.startedAt / 1000),
        ...(header.title === undefined ? {} : { title: header.title }),
        env: { TERM: header.term ?? "xterm-256color", SHELL: "" },
      })}\n`,
    );
  }

  get sizeBytes(): number {
    return this.bytes;
  }

  /** Terminal output from the remote side (any chunking; multi-byte characters are kept whole). */
  output(chunk: Buffer): void {
    if (this.fd === null || this.truncated) return;
    const text = this.decoder.write(chunk);
    if (text !== "") this.event("o", text);
  }

  resize(cols: number, rows: number): void {
    if (this.fd === null || this.truncated) return;
    this.event("r", `${String(cols)}x${String(rows)}`);
  }

  close(): AsciicastResult {
    if (this.fd !== null) {
      const rest = this.truncated ? "" : this.decoder.end();
      if (rest !== "") this.event("o", rest);
      closeSync(this.fd);
      this.fd = null;
    }
    return { sizeBytes: this.bytes, truncated: this.truncated };
  }

  private event(type: "o" | "r" | "m", data: string): void {
    const seconds = Math.max(0, (this.now() - this.startedAt) / 1000);
    const line = `${JSON.stringify([Number(seconds.toFixed(6)), type, data])}\n`;
    const length = Buffer.byteLength(line);
    if (this.bytes + length > this.options.maxBytes) {
      this.truncated = true;
      this.append(
        `${JSON.stringify([Number(seconds.toFixed(6)), "m", "PitikaConsole: recording size limit reached"])}\n`,
      );
      return;
    }
    this.append(line);
  }

  private append(text: string): void {
    if (this.fd === null) return;
    const buffer = Buffer.from(text, "utf8");
    writeSync(this.fd, buffer);
    this.bytes += buffer.byteLength;
  }
}
