import {
  ENGINE_CLIPBOARD_TEXT,
  ENGINE_SUBPROTOCOL,
  EngineDecodeError,
  decodeEngineMessage,
  encodeEngineMessage,
} from "@pitikaconsole/shared";
import type { EngineMessage, EngineStatus } from "@pitikaconsole/shared";
import type { Surface } from "./surface.js";

/** The part of the browser WebSocket the client uses (tests pass a fake). */
export interface SocketLike {
  binaryType: string;
  readonly readyState: number;
  send(data: Uint8Array<ArrayBuffer>): void;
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
  /** Terminal sessions: bytes for the terminal emulator. */
  onTerminalOutput?: (data: Uint8Array) => void;
  /** The socket closed (after the last status, if any). */
  onClose?: (info: { code: number; reason: string }) => void;
}

const OPEN = 1;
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

  constructor(private readonly options: DisplayClientOptions) {}

  get status(): EngineStatus | null {
    return this.lastStatus;
  }

  get connected(): boolean {
    return this.socket !== null && this.socket.readyState === OPEN;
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
    switch (message.type) {
      case "status":
        this.lastStatus = message.status;
        this.options.onStatus?.(message.status);
        return;
      case "size":
        surface.resize(message.width, message.height);
        this.options.onSize?.(message.width, message.height);
        return;
      case "rectRaw":
        surface.putPixels(message.x, message.y, message.width, message.height, message.rgba);
        return;
      case "rectFill":
        surface.fill(message.x, message.y, message.width, message.height, message.rgba);
        return;
      case "rectCopy":
        surface.copy(
          message.srcX,
          message.srcY,
          message.width,
          message.height,
          message.dstX,
          message.dstY,
        );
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
      case "frameEnd":
        surface.flush();
        this.send({ type: "frameAck", frame: message.frame });
        return;
      case "bell":
        this.options.onBell?.();
        return;
      case "clipboard":
        if (message.kind === ENGINE_CLIPBOARD_TEXT)
          this.options.onClipboard?.(textDecoder.decode(message.data));
        return;
      case "termOutput":
        this.options.onTerminalOutput?.(message.data);
        return;
      default:
        // Input-direction messages never arrive from the server; ignore anything else.
        return;
    }
  }
}
