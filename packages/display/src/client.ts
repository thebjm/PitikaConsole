import {
  ENGINE_CLIPBOARD_PNG,
  ENGINE_CLIPBOARD_PNG_PART,
  ENGINE_CLIPBOARD_TEXT,
  ENGINE_FILE_STATUS,
  ENGINE_MAX_CLIPBOARD_IMAGE_BYTES,
  ENGINE_SUBPROTOCOL,
  EngineDecodeError,
  decodeEngineMessage,
  encodeEngineMessage,
} from "@pitikaconsole/shared";
import type { EngineMessage, EngineStatus } from "@pitikaconsole/shared";
import { decodeRectZlib } from "./rect.js";
import type { Surface } from "./surface.js";

/** The part of the browser WebSocket the client uses (tests pass a fake). */
export interface SocketLike {
  binaryType: string;
  readonly readyState: number;
  send(data: Uint8Array<ArrayBuffer>): void;
  /** Bytes queued but not yet sent (browser WebSocket); used to pace file uploads. */
  readonly bufferedAmount?: number;
  close(code?: number, reason?: string): void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number; reason: string }) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

export interface DisplayCursor {
  hotX: number;
  hotY: number;
  width: number;
  height: number;
  /** Empty (width/height 0) = the default pointer. */
  rgba: Uint8Array;
}

export interface DisplayClientOptions {
  /** Full `wss://…/api/v1/tunnels/engine?token=…&width=…` URL. */
  url: string;
  surface: Surface;
  createSocket?: (url: string, protocol: string) => SocketLike;
  onStatus?: (status: EngineStatus) => void;
  /** Text the remote side put on its clipboard. */
  onClipboard?: (text: string) => void;
  onBell?: () => void;
  onSize?: (width: number, height: number) => void;
  onCursor?: (cursor: DisplayCursor) => void;
  /** E4: a PNG image the remote side put on its clipboard. */
  onClipboardImage?: (png: Uint8Array<ArrayBuffer>) => void;
  /** E4: sound, signed 16-bit little-endian PCM. */
  onAudio?: (audio: { rate: number; channels: number; pcm: Uint8Array }) => void;
  /** E4 shared drive: a file from the remote side's Download folder finished arriving. */
  onDownload?: (file: { name: string; data: Blob }) => void;
  /** E4 shared drive: progress and results of uploads and downloads. */
  onTransfer?: (transfer: DisplayTransfer) => void;
  /** Terminal sessions: bytes for the terminal emulator. */
  onTerminalOutput?: (data: Uint8Array) => void;
  /** The socket closed (after the last status, if any). */
  onClose?: (info: { code: number; reason: string }) => void;
}

/** One upload or download on the shared drive, as shown in the transfer list. */
export interface DisplayTransfer {
  /** "up:<id>" or "down:<id>". */
  key: string;
  direction: "upload" | "download";
  name: string;
  size: number;
  done: number;
  state: "running" | "done" | "failed";
  message?: string;
}

const OPEN = 1;
/** Bytes per FILE_DATA message from the browser (the server drops messages over 64 KiB). */
export const UPLOAD_CHUNK = 48 * 1024;
/** Pause an upload while this much is still queued on the socket. */
const UPLOAD_BACKLOG = 1024 * 1024;
/** Bytes per image clipboard part. */
const IMAGE_PART = 60 * 1024;

/**
 * Draw one display message on a surface. True when it was a display message (also used by the
 * recording player, which replays recorded display messages the same way).
 */
export function applyDisplayMessage(surface: Surface, message: EngineMessage): boolean {
  switch (message.type) {
    case "size":
      surface.resize(message.width, message.height);
      return true;
    case "rectRaw":
      surface.putPixels(message.x, message.y, message.width, message.height, message.rgba);
      return true;
    case "rectZlib": {
      const rgba = decodeRectZlib(message.width, message.height, message.codec, message.data);
      if (rgba !== null)
        surface.putPixels(message.x, message.y, message.width, message.height, rgba);
      return true;
    }
    case "rectFill":
      surface.fill(message.x, message.y, message.width, message.height, message.rgba);
      return true;
    case "rectCopy":
      surface.copy(
        message.srcX,
        message.srcY,
        message.width,
        message.height,
        message.dstX,
        message.dstY,
      );
      return true;
    case "frameEnd":
      surface.flush();
      return true;
    default:
      return false;
  }
}

interface Incoming {
  name: string;
  size: number;
  parts: Uint8Array<ArrayBuffer>[];
  done: number;
}
const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();
/** Largest clipboard text sent (the server drops browser messages over 64 KiB). */
export const MAX_CLIPBOARD_BYTES = 60 * 1024;

/**
 * PitikaEngine browser client. Draws screen updates on a Surface, acknowledges every frame (the
 * engine uses the acknowledgements to avoid flooding a slow browser) and sends input. All messages
 * are binary WebSocket frames in the PitikaEngine display protocol (docs/ENGINE_PROTOCOL.md).
 */
export class DisplayClient {
  private socket: SocketLike | null = null;
  private lastStatus: EngineStatus | null = null;
  private buttons = 0;
  private lastX = 0;
  private lastY = 0;
  private readonly pressed = new Set<number>();
  private nextUpload = 1;
  private readonly downloads = new Map<number, Incoming>();
  private readonly uploads = new Map<number, { name: string; size: number; cancelled: boolean }>();

  constructor(private readonly options: DisplayClientOptions) {}

  get status(): EngineStatus | null {
    return this.lastStatus;
  }

  get connected(): boolean {
    return this.socket !== null && this.socket.readyState === OPEN;
  }

  /** Not a getter, so TypeScript does not narrow it across awaits. */
  private isOpen(): boolean {
    return this.connected;
  }

  connect(): void {
    if (this.socket !== null) return;
    const create =
      this.options.createSocket ??
      ((url: string, protocol: string) => new WebSocket(url, protocol) as unknown as SocketLike);
    const socket = create(this.options.url, ENGINE_SUBPROTOCOL);
    socket.binaryType = "arraybuffer";
    socket.onmessage = (event) => {
      this.receive(event.data);
    };
    socket.onclose = (event) => {
      this.socket = null;
      this.options.onClose?.({ code: event.code, reason: event.reason });
    };
    socket.onerror = () => undefined;
    this.socket = socket;
  }

  close(): void {
    const socket = this.socket;
    this.socket = null;
    if (socket !== null) {
      socket.onmessage = null;
      socket.close(1000, "closed");
    }
  }

  // ───────────── input ─────────────

  private send(message: EngineMessage): void {
    if (this.socket?.readyState !== OPEN) return;
    this.socket.send(encodeEngineMessage(message));
  }

  key(down: boolean, keysym: number, code = ""): void {
    if (down) this.pressed.add(keysym);
    else if (!this.pressed.delete(keysym)) return;
    this.send({ type: "key", down, keysym, code });
  }

  /** Release every key still held (e.g. when the tab loses focus). */
  releaseAll(): void {
    for (const keysym of [...this.pressed]) this.key(false, keysym);
  }

  /** Press and release a key combination in order, e.g. Ctrl+Alt+Delete. */
  combo(keysyms: readonly number[]): void {
    for (const keysym of keysyms) this.key(true, keysym);
    for (const keysym of [...keysyms].reverse()) this.key(false, keysym);
  }

  /** Pointer position in remote desktop pixels plus the buttons held (ENGINE_BUTTONS bits). */
  pointer(x: number, y: number, buttons: number, wheelY = 0, wheelX = 0): void {
    const surface = this.options.surface;
    this.lastX = Math.max(0, Math.min(Math.max(0, surface.width - 1), Math.round(x)));
    this.lastY = Math.max(0, Math.min(Math.max(0, surface.height - 1), Math.round(y)));
    this.buttons = buttons;
    this.send({ type: "mouse", x: this.lastX, y: this.lastY, buttons, wheelY, wheelX });
  }

  wheel(deltaY: number, deltaX = 0): void {
    const clamp = (v: number) =>
      Math.max(-127, Math.min(127, Math.sign(v) * Math.max(1, Math.round(Math.abs(v)))));
    this.send({
      type: "mouse",
      x: this.lastX,
      y: this.lastY,
      buttons: this.buttons,
      wheelY: deltaY === 0 ? 0 : clamp(deltaY),
      wheelX: deltaX === 0 ? 0 : clamp(deltaX),
    });
  }

  resize(width: number, height: number, dpi = 96): void {
    this.send({ type: "resize", width, height, dpi });
  }

  /** Send local clipboard text to the remote side (cut to MAX_CLIPBOARD_BYTES). */
  clipboard(text: string): void {
    let data = textEncoder.encode(text);
    if (data.byteLength > MAX_CLIPBOARD_BYTES) {
      data = textEncoder.encode(
        textDecoder.decode(data.subarray(0, MAX_CLIPBOARD_BYTES)).replace(/\uFFFD$/u, ""),
      );
    }
    this.send({ type: "clipboard", kind: ENGINE_CLIPBOARD_TEXT, data });
  }

  /**
   * Send a PNG image to the remote clipboard (E4). Sent in parts (each browser message must stay
   * under 64 KiB); false when it is too large or not connected.
   */
  clipboardImage(png: Uint8Array): boolean {
    if (png.byteLength === 0 || png.byteLength > ENGINE_MAX_CLIPBOARD_IMAGE_BYTES) return false;
    if (!this.connected) return false;
    for (let at = 0; at < png.byteLength; at += IMAGE_PART) {
      const end = Math.min(png.byteLength, at + IMAGE_PART);
      this.send({
        type: "clipboard",
        kind: end === png.byteLength ? ENGINE_CLIPBOARD_PNG : ENGINE_CLIPBOARD_PNG_PART,
        data: png.subarray(at, end),
      });
    }
    return true;
  }

  /**
   * Upload a file to the shared drive (E4; only when the session's STATUS says `drive`). Resolves
   * when the last byte has been handed to the socket; the server's verdict arrives via onTransfer.
   */
  async upload(file: {
    name: string;
    size: number;
    slice(start: number, end: number): Blob;
  }): Promise<void> {
    const id = this.nextUpload++;
    const key = `up:${String(id)}`;
    const entry = { name: file.name, size: file.size, cancelled: false };
    this.uploads.set(id, entry);
    const report = (done: number, state: DisplayTransfer["state"], message?: string) => {
      this.options.onTransfer?.({
        key,
        direction: "upload",
        name: file.name,
        size: file.size,
        done,
        state,
        ...(message !== undefined ? { message } : {}),
      });
    };
    const limit = this.lastStatus?.maxUploadBytes;
    if (limit !== undefined && file.size > limit) {
      this.uploads.delete(id);
      report(0, "failed", "Larger than the server's upload limit.");
      return;
    }
    this.send({ type: "fileBegin", id, size: file.size, name: file.name });
    report(0, "running");
    let done = 0;
    while (done < file.size) {
      if (!this.connected || entry.cancelled) {
        this.uploads.delete(id);
        report(done, "failed", entry.cancelled ? "Cancelled." : "Disconnected.");
        return;
      }
      while ((this.socket?.bufferedAmount ?? 0) > UPLOAD_BACKLOG) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        if (!this.isOpen()) break;
      }
      const end = Math.min(file.size, done + UPLOAD_CHUNK);
      const data = new Uint8Array(await file.slice(done, end).arrayBuffer());
      this.send({ type: "fileData", id, data });
      done = end;
      report(done, "running");
    }
    this.send({ type: "fileEnd", id });
  }

  terminalInput(data: string | Uint8Array): void {
    this.send({
      type: "termInput",
      data: typeof data === "string" ? textEncoder.encode(data) : data,
    });
  }

  terminalResize(cols: number, rows: number): void {
    this.send({ type: "termResize", cols, rows });
  }

  // ───────────── output ─────────────

  /** Handle one incoming WebSocket message (exposed for tests). */
  receive(data: unknown): void {
    let bytes: Uint8Array;
    if (data instanceof ArrayBuffer) bytes = new Uint8Array(data);
    else if (ArrayBuffer.isView(data))
      bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    else return;
    let message: EngineMessage;
    try {
      message = decodeEngineMessage(bytes);
    } catch (error) {
      if (error instanceof EngineDecodeError) return;
      throw error;
    }
    this.apply(message);
  }

  private apply(message: EngineMessage): void {
    const surface = this.options.surface;
    if (message.type === "frameEnd") {
      surface.flush();
      this.send({ type: "frameAck", frame: message.frame });
      return;
    }
    if (applyDisplayMessage(surface, message)) {
      if (message.type === "size") this.options.onSize?.(message.width, message.height);
      return;
    }
    switch (message.type) {
      case "status":
        this.lastStatus = message.status;
        this.options.onStatus?.(message.status);
        return;
      case "cursor":
        this.options.onCursor?.({
          hotX: message.hotX,
          hotY: message.hotY,
          width: message.width,
          height: message.height,
          rgba: message.rgba,
        });
        return;
      case "bell":
        this.options.onBell?.();
        return;
      case "clipboard":
        if (message.kind === ENGINE_CLIPBOARD_TEXT)
          this.options.onClipboard?.(textDecoder.decode(message.data));
        else if (message.kind === ENGINE_CLIPBOARD_PNG)
          this.options.onClipboardImage?.(new Uint8Array(message.data));
        return;
      case "audio":
        this.options.onAudio?.(message);
        return;
      case "fileBegin":
        this.downloads.set(message.id, {
          name: message.name,
          size: message.size,
          parts: [],
          done: 0,
        });
        this.reportDownload(message.id, "running");
        return;
      case "fileData": {
        const incoming = this.downloads.get(message.id);
        if (incoming === undefined) return;
        incoming.parts.push(new Uint8Array(message.data));
        incoming.done += message.data.byteLength;
        this.reportDownload(message.id, "running");
        return;
      }
      case "fileEnd": {
        const incoming = this.downloads.get(message.id);
        if (incoming === undefined) return;
        this.downloads.delete(message.id);
        this.options.onDownload?.({ name: incoming.name, data: new Blob(incoming.parts) });
        this.options.onTransfer?.({
          key: `down:${String(message.id)}`,
          direction: "download",
          name: incoming.name,
          size: incoming.size,
          done: incoming.done,
          state: "done",
        });
        return;
      }
      case "fileStatus":
        this.onFileStatus(message.id, message.code, message.message);
        return;
      case "termOutput":
        this.options.onTerminalOutput?.(message.data);
        return;
      default:
        // Input-direction messages never arrive from the server; ignore anything else.
        return;
    }
  }

  private reportDownload(id: number, state: DisplayTransfer["state"], text?: string): void {
    const incoming = this.downloads.get(id);
    if (incoming === undefined) return;
    this.options.onTransfer?.({
      key: `down:${String(id)}`,
      direction: "download",
      name: incoming.name,
      size: incoming.size,
      done: incoming.done,
      state,
      ...(text !== undefined ? { message: text } : {}),
    });
  }

  /**
   * FILE_STATUS from the server: the result of an upload (by upload id) or a failed download.
   * Upload ids (chosen here) stay below 2^31; the server numbers downloads from 2^31.
   */
  private onFileStatus(id: number, code: number, text: string): void {
    const ok = code === ENGINE_FILE_STATUS.done;
    const upload = id < 0x8000_0000 ? this.uploads.get(id) : undefined;
    if (upload !== undefined) {
      this.uploads.delete(id);
      upload.cancelled = !ok;
      this.options.onTransfer?.({
        key: `up:${String(id)}`,
        direction: "upload",
        name: upload.name,
        size: upload.size,
        done: ok ? upload.size : 0,
        state: ok ? "done" : "failed",
        message: text,
      });
      return;
    }
    const incoming = this.downloads.get(id);
    this.downloads.delete(id);
    this.options.onTransfer?.({
      key: `down:${String(id)}`,
      direction: "download",
      name: incoming?.name ?? "",
      size: incoming?.size ?? 0,
      done: incoming?.done ?? 0,
      state: ok ? "done" : "failed",
      message: text,
    });
  }
}
