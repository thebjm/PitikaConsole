import { spawn } from "node:child_process";
import type { ChildProcessByStdio } from "node:child_process";
import { EventEmitter } from "node:events";
import type { Readable, Writable } from "node:stream";

/** Largest message on the stdio link (matches pitika-protocol MAX_FRAME_LEN). */
export const ENGINE_MAX_FRAME = 16 * 1024 * 1024;

/**
 * Splits the engine's stdout into messages: each one is a 4-byte big-endian length followed by
 * that many bytes (opcode + payload). Throws on a zero or oversized length.
 */
export class FrameReader {
  private chunks: Buffer[] = [];
  private buffered = 0;

  constructor(private readonly maxFrame = ENGINE_MAX_FRAME) {}

  push(chunk: Buffer): Buffer[] {
    this.chunks.push(chunk);
    this.buffered += chunk.length;
    const out: Buffer[] = [];
    for (;;) {
      if (this.buffered < 4) break;
      const head = this.peek(4);
      const length = head.readUInt32BE(0);
      if (length === 0 || length > this.maxFrame) {
        throw new Error(`bad frame length ${String(length)}`);
      }
      if (this.buffered < 4 + length) break;
      this.consume(4);
      out.push(this.consume(length));
    }
    return out;
  }

  private peek(n: number): Buffer {
    if (this.chunks[0] !== undefined && this.chunks[0].length >= n) return this.chunks[0];
    const all = Buffer.concat(this.chunks);
    this.chunks = [all];
    return all;
  }

  private consume(n: number): Buffer {
    const first = this.peek(n);
    const taken = Buffer.from(first.subarray(0, n));
    const rest = first.subarray(n);
    this.chunks.shift();
    if (rest.length > 0) this.chunks.unshift(rest);
    this.buffered -= n;
    return taken;
  }
}

export function frame(message: Uint8Array): Buffer {
  const head = Buffer.alloc(4);
  head.writeUInt32BE(message.byteLength, 0);
  return Buffer.concat([head, message]);
}

export interface EngineExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** Last lines the engine wrote to stderr (never contains secrets: the engine never logs them). */
  stderr: string;
}

export interface EngineProcessEvents {
  message: [Buffer];
  exit: [EngineExit];
  /** The stdout stream broke the framing rules; the process is killed. */
  protocolError: [Error];
}

/**
 * One running `pitika-engine session` process. Messages go in on stdin and come out on stdout,
 * framed. `kill()` sends SIGTERM and, if the process is still there after `graceMs`, SIGKILL.
 * Nothing secret is ever put on the command line or in the environment: secrets travel in the
 * START message on stdin.
 */
export class EngineProcess extends EventEmitter<EngineProcessEvents> {
  private readonly child: ChildProcessByStdio<Writable, Readable, Readable>;
  private readonly reader = new FrameReader();
  private stderrTail = "";
  private exited = false;
  private killTimer: NodeJS.Timeout | null = null;

  constructor(
    binary: string,
    private readonly graceMs = 2000,
  ) {
    super();
    this.child = spawn(binary, ["session"], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      // A minimal environment: the engine needs nothing from ours.
      env: { PATH: process.env.PATH ?? "", LANG: "C.UTF-8" },
    });
    this.child.stdout.on("data", (chunk: Buffer) => {
      let messages: Buffer[];
      try {
        messages = this.reader.push(chunk);
      } catch (error) {
        this.emit("protocolError", error instanceof Error ? error : new Error(String(error)));
        this.kill();
        return;
      }
      for (const message of messages) this.emit("message", message);
    });
    this.child.stderr.on("data", (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-2000);
    });
    // EPIPE when the engine is gone; the exit event reports it.
    this.child.stdin.on("error", () => undefined);
    this.child.on("error", (error) => {
      if (this.exited) return;
      this.exited = true;
      this.emit("exit", { code: null, signal: null, stderr: error.message.slice(0, 300) });
    });
    this.child.on("close", (code, signal) => {
      if (this.killTimer !== null) clearTimeout(this.killTimer);
      if (this.exited) return;
      this.exited = true;
      this.emit("exit", { code, signal, stderr: this.stderrTail });
    });
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  get alive(): boolean {
    return !this.exited;
  }

  /** Send one message (opcode + payload). Returns false when stdin is congested. */
  send(message: Uint8Array): boolean {
    if (this.exited || this.child.stdin.destroyed) return true;
    return this.child.stdin.write(frame(message));
  }

  pauseOutput(): void {
    this.child.stdout.pause();
  }

  resumeOutput(): void {
    this.child.stdout.resume();
  }

  /**
   * Polite stop: the caller has sent STOP; close stdin (the engine also ends on end-of-input),
   * then SIGTERM after a second and SIGKILL after `graceMs` more if it is still running.
   */
  stop(): void {
    if (this.exited) return;
    this.child.stdin.end();
    const term = setTimeout(() => {
      this.kill();
    }, 1000);
    term.unref();
  }

  kill(): void {
    if (this.exited) return;
    this.child.stdin.end();
    this.child.kill("SIGTERM");
    if (this.killTimer === null) {
      this.killTimer = setTimeout(() => {
        if (!this.exited) this.child.kill("SIGKILL");
      }, this.graceMs);
      this.killTimer.unref();
    }
  }
}
