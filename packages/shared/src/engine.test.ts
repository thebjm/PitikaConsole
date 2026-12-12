import { describe, expect, it } from "vitest";
import {
  ConnectionOptionsSchemas,
  ENGINE_BROWSER_MAY_RECEIVE,
  ENGINE_BROWSER_MAY_SEND,
  ENGINE_OP,
  EngineDecodeError,
  decodeEngineMessage,
  encodeEngineMessage,
  usesPitikaEngine,
  withDefaultEngine,
  pitikaBlocker,
  normalizeAppSettings,
  AppSettingsSchema,
  DEFAULT_APP_SETTINGS,
} from "./index.js";
import type { EngineMessage } from "./index.js";

const samples: EngineMessage[] = [
  { type: "status", status: { state: "closed", code: "x", message: "y" } },
  { type: "size", width: 1920, height: 1080 },
  { type: "rectRaw", x: 1, y: 2, width: 2, height: 1, rgba: Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8) },
  { type: "rectFill", x: 0, y: 0, width: 10, height: 10, rgba: [255, 0, 0, 255] },
  { type: "rectCopy", srcX: 1, srcY: 2, width: 3, height: 4, dstX: 5, dstY: 6 },
  { type: "cursor", hotX: 0, hotY: 0, width: 0, height: 0, rgba: new Uint8Array() },
  { type: "frameEnd", frame: 0xfffffffe },
  { type: "bell" },
  { type: "key", down: true, keysym: 0x01000985, code: "KeyA" },
  { type: "mouse", x: 10, y: 20, buttons: 5, wheelY: -3, wheelX: 1 },
  { type: "resize", width: 1280, height: 720, dpi: 144 },
  { type: "frameAck", frame: 7 },
  { type: "clipboard", kind: 0, data: new TextEncoder().encode("héllo") },
  { type: "termOutput", data: Uint8Array.of(0xff, 0xfb, 1) },
  { type: "termInput", data: new TextEncoder().encode("ls\r") },
  { type: "termResize", cols: 132, rows: 43 },
  { type: "ping", data: Uint8Array.of(1) },
  { type: "pong", data: new Uint8Array() },
];

describe("PitikaEngine protocol codec", () => {
  it("round-trips every message type", () => {
    for (const message of samples) {
      expect(decodeEngineMessage(encodeEngineMessage(message))).toEqual(message);
    }
  });

  it("uses the documented byte layout", () => {
    // MOUSE: opcode, x u16, y u16, buttons u8, wheelY i8, wheelX i8 (big-endian).
    expect([
      ...encodeEngineMessage({ type: "mouse", x: 258, y: 1, buttons: 1, wheelY: -1, wheelX: 0 }),
    ]).toEqual([ENGINE_OP.mouse, 1, 2, 0, 1, 1, 0xff, 0]);
    expect([
      ...encodeEngineMessage({ type: "key", down: false, keysym: 0xff0d, code: "" }),
    ]).toEqual([ENGINE_OP.key, 0, 0, 0, 0xff, 0x0d]);
  });

  it("clamps out-of-range numbers instead of wrapping", () => {
    const bytes = encodeEngineMessage({ type: "resize", width: 70000, height: -5, dpi: 96 });
    expect(decodeEngineMessage(bytes)).toEqual({
      type: "resize",
      width: 65535,
      height: 0,
      dpi: 96,
    });
  });

  it("rejects malformed input", () => {
    expect(() => decodeEngineMessage(new Uint8Array())).toThrow(EngineDecodeError);
    expect(() => decodeEngineMessage(Uint8Array.of(0x99))).toThrow(EngineDecodeError);
    expect(() => decodeEngineMessage(Uint8Array.of(ENGINE_OP.size, 0, 1))).toThrow(
      EngineDecodeError,
    );
    // RECT_RAW announcing 2x2 pixels with only one pixel of data.
    expect(() =>
      decodeEngineMessage(Uint8Array.of(ENGINE_OP.rectRaw, 0, 0, 0, 0, 0, 2, 0, 2, 1, 2, 3, 4)),
    ).toThrow(EngineDecodeError);
    expect(() => decodeEngineMessage(Uint8Array.of(ENGINE_OP.status, 0x7b))).toThrow(
      EngineDecodeError,
    );
  });

  it("keeps control messages out of both browser directions", () => {
    for (const op of [
      ENGINE_OP.start,
      ENGINE_OP.ready,
      ENGINE_OP.error,
      ENGINE_OP.log,
      ENGINE_OP.stop,
    ]) {
      expect(ENGINE_BROWSER_MAY_SEND.has(op)).toBe(false);
      expect(ENGINE_BROWSER_MAY_RECEIVE.has(op)).toBe(false);
    }
  });
});

describe("engine choice", () => {
  it("is an optional connection option for RDP, VNC and Telnet only", () => {
    expect(ConnectionOptionsSchemas.telnet.parse({ engine: "pitika" })).toMatchObject({
      engine: "pitika",
    });
    expect(ConnectionOptionsSchemas.rdp.parse({}).engine).toBeUndefined();
    expect(() => ConnectionOptionsSchemas.vnc.parse({ engine: "other" })).toThrow();
    expect(() => ConnectionOptionsSchemas.ssh.parse({ engine: "pitika" })).toThrow();
  });

  it("only routes protocols PitikaEngine supports", () => {
    expect(usesPitikaEngine("telnet", { engine: "pitika" })).toBe(true);
    expect(usesPitikaEngine("telnet", {})).toBe(false);
    expect(usesPitikaEngine("rdp", { engine: "pitika" })).toBe(true);
    expect(usesPitikaEngine("ssh", { engine: "pitika" })).toBe(false);
    expect(usesPitikaEngine("rdp", {})).toBe(false);
  });
});

describe("default engine for new connections", () => {
  it("fills in the default only for Telnet/VNC/RDP connections that name no engine", () => {
    expect(withDefaultEngine("rdp", {}, "pitika")).toEqual({ engine: "pitika" });
    expect(withDefaultEngine("vnc", { port: 1 }, "classic")).toEqual({
      port: 1,
      engine: "classic",
    });
    expect(withDefaultEngine("telnet", { engine: "classic" }, "pitika")).toEqual({
      engine: "classic",
    });
    expect(withDefaultEngine("rdp", { engine: "pitika" }, "classic")).toEqual({
      engine: "pitika",
    });
    expect(withDefaultEngine("ssh", {}, "pitika")).toEqual({});
    expect(withDefaultEngine("web", {}, "pitika")).toEqual({});
  });

  it("an existing connection without the option still uses Classic", () => {
    expect(usesPitikaEngine("rdp", {})).toBe(false);
    expect(usesPitikaEngine("rdp", { engine: "classic" })).toBe(false);
    expect(usesPitikaEngine("rdp", { engine: "pitika" })).toBe(true);
  });

  it("stored settings without the engine section default to PitikaEngine", () => {
    expect(normalizeAppSettings({}).engine).toEqual({ defaultEngine: "pitika" });
    expect(normalizeAppSettings({ engine: { defaultEngine: "classic" } }).engine).toEqual({
      defaultEngine: "classic",
    });
    expect(normalizeAppSettings({ engine: { defaultEngine: "nope" } }).engine).toEqual({
      defaultEngine: "pitika",
    });
    const old: Record<string, unknown> = { ...DEFAULT_APP_SETTINGS };
    delete old.engine;
    expect(AppSettingsSchema.parse(old).engine).toEqual({ defaultEngine: "pitika" });
  });

  it("blocks Security mode RDP from the bulk switch", () => {
    expect(pitikaBlocker("rdp", { security: "rdp" })).toBe("security_rdp");
    expect(pitikaBlocker("rdp", { security: "nla" })).toBeNull();
    expect(pitikaBlocker("vnc", {})).toBeNull();
  });
});
