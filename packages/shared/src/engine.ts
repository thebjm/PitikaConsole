import { z } from "zod";
import type { RemoteProtocol } from "./remote.js";

/**
 * PitikaEngine display protocol, version 1 (docs/ENGINE_PROTOCOL.md). Shared by the server (which
 * filters and relays) and @pitikaconsole/display (the browser client). Every message is one opcode
 * byte followed by its payload; integers are big-endian. Over the WebSocket each binary message is
 * exactly one protocol message.
 */
export const ENGINE_PROTOCOL_VERSION = 1;

/** WebSocket subprotocol the browser asks for on `WS /tunnels/engine`. */
export const ENGINE_SUBPROTOCOL = "pitika-engine.v1";

export const ENGINE_OP = {
  start: 0x01,
  ready: 0x02,
  error: 0x03,
  bye: 0x04,
  log: 0x05,
  stop: 0x06,
  status: 0x07,
  size: 0x10,
  rectRaw: 0x11,
  rectFill: 0x12,
  rectCopy: 0x13,
  cursor: 0x14,
  frameEnd: 0x15,
  bell: 0x16,
  key: 0x20,
  mouse: 0x21,
  resize: 0x22,
  frameAck: 0x23,
  clipboard: 0x24,
  termOutput: 0x30,
  termInput: 0x31,
  termResize: 0x32,
  ping: 0x3e,
  pong: 0x3f,
} as const;

export const ENGINE_CLIPBOARD_TEXT = 0;

export const ENGINE_BUTTONS = { left: 1, middle: 2, right: 4, back: 8, forward: 16 } as const;

/** Browser → engine opcodes the server forwards; everything else from the browser is dropped. */
export const ENGINE_BROWSER_MAY_SEND: ReadonlySet<number> = new Set([
  ENGINE_OP.key,
  ENGINE_OP.mouse,
  ENGINE_OP.resize,
  ENGINE_OP.frameAck,
  ENGINE_OP.clipboard,
  ENGINE_OP.termInput,
  ENGINE_OP.termResize,
]);

/** Engine → browser opcodes the server relays unchanged. */
export const ENGINE_BROWSER_MAY_RECEIVE: ReadonlySet<number> = new Set([
  ENGINE_OP.size,
  ENGINE_OP.rectRaw,
  ENGINE_OP.rectFill,
  ENGINE_OP.rectCopy,
  ENGINE_OP.cursor,
  ENGINE_OP.frameEnd,
  ENGINE_OP.bell,
  ENGINE_OP.clipboard,
  ENGINE_OP.termOutput,
]);

export type EngineMessage =
  | { type: "status"; status: EngineStatus }
  | { type: "size"; width: number; height: number }
  | { type: "rectRaw"; x: number; y: number; width: number; height: number; rgba: Uint8Array }
  | {
      type: "rectFill";
      x: number;
      y: number;
      width: number;
      height: number;
      rgba: [number, number, number, number];
    }
  | {
      type: "rectCopy";
      srcX: number;
      srcY: number;
      width: number;
      height: number;
      dstX: number;
      dstY: number;
    }
  | { type: "cursor"; hotX: number; hotY: number; width: number; height: number; rgba: Uint8Array }
  | { type: "frameEnd"; frame: number }
  | { type: "bell" }
  | { type: "key"; down: boolean; keysym: number; code: string }
  | { type: "mouse"; x: number; y: number; buttons: number; wheelY: number; wheelX: number }
  | { type: "resize"; width: number; height: number; dpi: number }
  | { type: "frameAck"; frame: number }
  | { type: "clipboard"; kind: number; data: Uint8Array }
  | { type: "termOutput"; data: Uint8Array }
  | { type: "termInput"; data: Uint8Array }
  | { type: "termResize"; cols: number; rows: number }
  | { type: "ping"; data: Uint8Array }
  | { type: "pong"; data: Uint8Array };

/** STATUS (server → browser): where the session stands. */
export const EngineStatusSchema = z.object({
  state: z.enum(["connecting", "ready", "closed"]),
  /** "display" (screen) or "terminal" (text stream, shown with xterm.js). */
  kind: z.enum(["display", "terminal"]).optional(),
  recording: z.boolean().optional(),
  /** False when clipboard sharing is turned off for this connection. */
  clipboard: z.boolean().optional(),
  /** Set when state is "closed": a stable code and a message for the user. */
  code: z.string().max(64).optional(),
  message: z.string().max(500).optional(),
  /** Set with state "ready" when the session opened without something the connection asks for. */
  notice: z.string().max(500).optional(),
});
export type EngineStatus = z.infer<typeof EngineStatusSchema>;

export class EngineDecodeError extends Error {
  override readonly name = "EngineDecodeError";
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

function u16(value: number): number {
  return Math.max(0, Math.min(0xffff, Math.round(value)));
}

function i8(value: number): number {
  return Math.max(-128, Math.min(127, Math.round(value)));
}

/** Encode one message (opcode byte + payload). */
export function encodeEngineMessage(message: EngineMessage): Uint8Array<ArrayBuffer> {
  const header = (opcode: number, size: number) => {
    const bytes = new Uint8Array(1 + size);
    bytes[0] = opcode;
    return { bytes, view: new DataView(bytes.buffer) };
  };
  const withTail = (opcode: number, fixed: number[], fixedSize: number, tail: Uint8Array) => {
    const { bytes, view } = header(opcode, fixedSize + tail.byteLength);
    let offset = 1;
    for (const value of fixed) {
      view.setUint16(offset, u16(value));
      offset += 2;
    }
    bytes.set(tail, 1 + fixedSize);
    return bytes;
  };
  switch (message.type) {
    case "status":
      return withTail(ENGINE_OP.status, [], 0, textEncoder.encode(JSON.stringify(message.status)));
    case "size":
      return withTail(ENGINE_OP.size, [message.width, message.height], 4, new Uint8Array());
    case "rectRaw":
      return withTail(
        ENGINE_OP.rectRaw,
        [message.x, message.y, message.width, message.height],
        8,
        message.rgba,
      );
    case "rectFill":
      return withTail(
        ENGINE_OP.rectFill,
        [message.x, message.y, message.width, message.height],
        8,
        Uint8Array.from(message.rgba),
      );
    case "rectCopy":
      return withTail(
        ENGINE_OP.rectCopy,
        [message.srcX, message.srcY, message.width, message.height, message.dstX, message.dstY],
        12,
        new Uint8Array(),
      );
    case "cursor":
      return withTail(
        ENGINE_OP.cursor,
        [message.hotX, message.hotY, message.width, message.height],
        8,
        message.rgba,
      );
    case "frameEnd":
    case "frameAck": {
      const { bytes, view } = header(
        message.type === "frameEnd" ? ENGINE_OP.frameEnd : ENGINE_OP.frameAck,
        4,
      );
      view.setUint32(1, message.frame >>> 0);
      return bytes;
    }
    case "bell":
      return Uint8Array.of(ENGINE_OP.bell);
    case "key": {
      const code = textEncoder.encode(message.code);
      const { bytes, view } = header(ENGINE_OP.key, 5 + code.byteLength);
      bytes[1] = message.down ? 1 : 0;
      view.setUint32(2, message.keysym >>> 0);
      bytes.set(code, 6);
      return bytes;
    }
    case "mouse": {
      const { bytes, view } = header(ENGINE_OP.mouse, 7);
      view.setUint16(1, u16(message.x));
      view.setUint16(3, u16(message.y));
      bytes[5] = message.buttons & 0xff;
      view.setInt8(6, i8(message.wheelY));
      view.setInt8(7, i8(message.wheelX));
      return bytes;
    }
    case "resize":
      return withTail(
        ENGINE_OP.resize,
        [message.width, message.height, message.dpi],
        6,
        new Uint8Array(),
      );
    case "clipboard": {
      const { bytes } = header(ENGINE_OP.clipboard, 1 + message.data.byteLength);
      bytes[1] = message.kind & 0xff;
      bytes.set(message.data, 2);
      return bytes;
    }
    case "termOutput":
    case "termInput":
    case "ping":
    case "pong": {
      const opcode = {
        termOutput: ENGINE_OP.termOutput,
        termInput: ENGINE_OP.termInput,
        ping: ENGINE_OP.ping,
        pong: ENGINE_OP.pong,
      }[message.type];
      const { bytes } = header(opcode, message.data.byteLength);
      bytes.set(message.data, 1);
      return bytes;
    }
    case "termResize":
      return withTail(ENGINE_OP.termResize, [message.cols, message.rows], 4, new Uint8Array());
  }
}

/** Decode one message. Throws EngineDecodeError on anything malformed. */
export function decodeEngineMessage(input: Uint8Array): EngineMessage {
  if (input.byteLength === 0) throw new EngineDecodeError("empty message");
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  const opcode = input[0] ?? 0;
  const payload = input.byteLength - 1;
  const need = (size: number, exact = true) => {
    if (exact ? payload !== size : payload < size) {
      throw new EngineDecodeError(`bad length ${String(payload)} for opcode ${String(opcode)}`);
    }
  };
  const at16 = (offset: number) => view.getUint16(1 + offset);
  const tail = (offset: number) => input.subarray(1 + offset);
  switch (opcode) {
    case ENGINE_OP.status: {
      let parsed: unknown;
      try {
        parsed = JSON.parse(textDecoder.decode(tail(0)));
      } catch {
        throw new EngineDecodeError("bad status JSON");
      }
      const status = EngineStatusSchema.safeParse(parsed);
      if (!status.success) throw new EngineDecodeError("bad status");
      return { type: "status", status: status.data };
    }
    case ENGINE_OP.size:
      need(4);
      return { type: "size", width: at16(0), height: at16(2) };
    case ENGINE_OP.rectRaw:
    case ENGINE_OP.cursor: {
      need(8, false);
      const [a, b, width, height] = [at16(0), at16(2), at16(4), at16(6)];
      need(8 + width * height * 4);
      const rgba = tail(8);
      return opcode === ENGINE_OP.rectRaw
        ? { type: "rectRaw", x: a, y: b, width, height, rgba }
        : { type: "cursor", hotX: a, hotY: b, width, height, rgba };
    }
    case ENGINE_OP.rectFill: {
      need(12);
      const c = tail(8);
      return {
        type: "rectFill",
        x: at16(0),
        y: at16(2),
        width: at16(4),
        height: at16(6),
        rgba: [c[0] ?? 0, c[1] ?? 0, c[2] ?? 0, c[3] ?? 0],
      };
    }
    case ENGINE_OP.rectCopy:
      need(12);
      return {
        type: "rectCopy",
        srcX: at16(0),
        srcY: at16(2),
        width: at16(4),
        height: at16(6),
        dstX: at16(8),
        dstY: at16(10),
      };
    case ENGINE_OP.frameEnd:
    case ENGINE_OP.frameAck:
      need(4);
      return {
        type: opcode === ENGINE_OP.frameEnd ? "frameEnd" : "frameAck",
        frame: view.getUint32(1),
      };
    case ENGINE_OP.bell:
      need(0);
      return { type: "bell" };
    case ENGINE_OP.key: {
      need(5, false);
      let code: string;
      try {
        code = textDecoder.decode(tail(5));
      } catch {
        throw new EngineDecodeError("bad key code");
      }
      return { type: "key", down: input[1] !== 0, keysym: view.getUint32(2), code };
    }
    case ENGINE_OP.mouse:
      need(7);
      return {
        type: "mouse",
        x: at16(0),
        y: at16(2),
        buttons: input[5] ?? 0,
        wheelY: view.getInt8(6),
        wheelX: view.getInt8(7),
      };
    case ENGINE_OP.resize:
      need(6);
      return { type: "resize", width: at16(0), height: at16(2), dpi: at16(4) };
    case ENGINE_OP.clipboard:
      need(1, false);
      return { type: "clipboard", kind: input[1] ?? 0, data: tail(1) };
    case ENGINE_OP.termOutput:
      return { type: "termOutput", data: tail(0) };
    case ENGINE_OP.termInput:
      return { type: "termInput", data: tail(0) };
    case ENGINE_OP.termResize:
      need(4);
      return { type: "termResize", cols: at16(0), rows: at16(2) };
    case ENGINE_OP.ping:
      return { type: "ping", data: tail(0) };
    case ENGINE_OP.pong:
      return { type: "pong", data: tail(0) };
    default:
      throw new EngineDecodeError(`unknown opcode ${String(opcode)}`);
  }
}

// ───────────────────────────── Engine choice and info ─────────────────────────────

/**
 * Protocols PitikaEngine can carry today. A connection of one of these types uses PitikaEngine
 * when its options say `engine: "pitika"`; everything else keeps the Classic engine.
 */
export const PITIKA_ENGINE_PROTOCOLS: readonly RemoteProtocol[] = ["telnet", "vnc", "rdp"];

/** True when a session on this connection should go through PitikaEngine. */
export function usesPitikaEngine(protocol: string, options: Record<string, unknown>): boolean {
  return (
    (PITIKA_ENGINE_PROTOCOLS as readonly string[]).includes(protocol) && options.engine === "pitika"
  );
}

/** GET /engine (admins): is the PitikaEngine program installed and what can it do. */
export const EngineInfoSchema = z.object({
  available: z.boolean(),
  version: z.string().nullable(),
  protocolVersion: z.number().int().nullable(),
  /** Session types the installed program reports, e.g. ["demo", "telnet"]. */
  protocols: z.array(z.string()),
  /** Protocols PitikaConsole will route to PitikaEngine when a connection asks for it. */
  enabledProtocols: z.array(z.string()),
  rdpBackend: z.string().nullable(),
  path: z.string().nullable(),
  /** Why it is not available (missing program, wrong protocol version, ...). */
  problem: z.string().nullable(),
  running: z.number().int().nonnegative(),
});
export type EngineInfo = z.infer<typeof EngineInfoSchema>;

/** POST /engine/demo (admins): a built-in test display session, not tied to a connection. */
export const EngineDemoResponseSchema = z.object({
  sessionId: z.string().min(1),
  token: z.string().min(32),
  expiresAt: z.string(),
});
export type EngineDemoResponse = z.infer<typeof EngineDemoResponseSchema>;
