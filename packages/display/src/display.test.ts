import { describe, expect, it } from "vitest";
import { decodeEngineMessage, encodeEngineMessage } from "@pitikaconsole/shared";
import type { EngineMessage } from "@pitikaconsole/shared";
import { DisplayClient, MAX_CLIPBOARD_BYTES } from "./client.js";
import type { SocketLike } from "./client.js";
import { attachInput, mapPoint, protocolButtons } from "./input.js";
import type { InputTarget } from "./input.js";
import { keysymFor, keysymForChar } from "./keysym.js";
import { MemorySurface } from "./surface.js";

class FakeSocket implements SocketLike {
  binaryType = "blob";
  readyState = 1;
  sent: EngineMessage[] = [];
  onopen: SocketLike["onopen"] = null;
  onmessage: SocketLike["onmessage"] = null;
  onclose: SocketLike["onclose"] = null;
  onerror: SocketLike["onerror"] = null;
  constructor(
    readonly url: string,
    readonly protocol: string,
  ) {}
  send(data: Uint8Array): void {
    this.sent.push(decodeEngineMessage(data));
  }
  close(): void {
    this.readyState = 3;
  }
  deliver(message: EngineMessage): void {
    this.onmessage?.({ data: encodeEngineMessage(message).buffer });
  }
}

function setup() {
  const surface = new MemorySurface();
  let socket: FakeSocket | null = null;
  const seen: { clipboard: string[]; statuses: string[]; terminal: string[] } = {
    clipboard: [],
    statuses: [],
    terminal: [],
  };
  const client = new DisplayClient({
    url: "wss://example.test/api/v1/tunnels/engine?token=x",
    surface,
    createSocket: (url, protocol) => (socket = new FakeSocket(url, protocol)),
    onClipboard: (text) => seen.clipboard.push(text),
    onStatus: (status) => seen.statuses.push(status.state),
    onTerminalOutput: (data) => seen.terminal.push(new TextDecoder().decode(data)),
  });
  client.connect();
  return { client, surface, socket: socket as unknown as FakeSocket, seen };
}

describe("DisplayClient", () => {
  it("asks for the PitikaEngine subprotocol and binary frames", () => {
    const { socket } = setup();
    expect(socket.protocol).toBe("pitika-engine.v1");
    expect(socket.binaryType).toBe("arraybuffer");
  });

  it("draws fills, raw pixels and copies, and acknowledges frames", () => {
    const { surface, socket, seen } = setup();
    socket.deliver({ type: "status", status: { state: "ready", kind: "display" } });
    socket.deliver({ type: "size", width: 4, height: 2 });
    socket.deliver({ type: "rectFill", x: 0, y: 0, width: 4, height: 2, rgba: [10, 20, 30, 255] });
    socket.deliver({
      type: "rectRaw",
      x: 1,
      y: 1,
      width: 1,
      height: 1,
      rgba: Uint8Array.of(1, 2, 3, 255),
    });
    socket.deliver({ type: "rectCopy", srcX: 1, srcY: 1, width: 1, height: 1, dstX: 3, dstY: 0 });
    socket.deliver({ type: "frameEnd", frame: 9 });
    expect(seen.statuses).toEqual(["ready"]);
    expect(surface.pixel(0, 0)).toEqual([10, 20, 30, 255]);
    expect(surface.pixel(1, 1)).toEqual([1, 2, 3, 255]);
    expect(surface.pixel(3, 0)).toEqual([1, 2, 3, 255]);
    expect(surface.flushes).toBe(1);
    expect(socket.sent).toEqual([{ type: "frameAck", frame: 9 }]);
  });

  it("sends keys, pointer, wheel, resize and clipboard", () => {
    const { client, socket, surface } = setup();
    surface.resize(100, 50);
    client.key(true, 0x61, "KeyA");
    client.key(false, 0x61, "KeyA");
    client.key(false, 0x62, "KeyB"); // never pressed: not sent
    client.pointer(500, -3, 1);
    client.wheel(-2);
    client.resize(800, 600, 120);
    client.clipboard("héllo");
    expect(socket.sent.map((m) => m.type)).toEqual([
      "key",
      "key",
      "mouse",
      "mouse",
      "resize",
      "clipboard",
    ]);
    expect(socket.sent[2]).toMatchObject({ x: 99, y: 0, buttons: 1 });
    expect(socket.sent[3]).toMatchObject({ x: 99, y: 0, wheelY: -2 });
    const clip = socket.sent[5];
    expect(clip?.type === "clipboard" && new TextDecoder().decode(clip.data)).toBe("héllo");
  });

  it("releases held keys and cuts long clipboard text", () => {
    const { client, socket } = setup();
    client.key(true, 0xffe3);
    client.key(true, 0x63);
    client.releaseAll();
    expect(socket.sent.filter((m) => m.type === "key" && !m.down)).toHaveLength(2);
    client.clipboard("x".repeat(MAX_CLIPBOARD_BYTES + 10));
    const clip = socket.sent.at(-1);
    expect(clip?.type === "clipboard" && clip.data.byteLength).toBe(MAX_CLIPBOARD_BYTES);
  });

  it("passes clipboard and terminal output to callbacks and ignores junk", () => {
    const { socket, seen } = setup();
    socket.deliver({ type: "clipboard", kind: 0, data: new TextEncoder().encode("copied") });
    socket.deliver({ type: "termOutput", data: new TextEncoder().encode("$ ") });
    socket.onmessage?.({ data: Uint8Array.of(0x99).buffer });
    socket.onmessage?.({ data: "text frame" });
    expect(seen.clipboard).toEqual(["copied"]);
    expect(seen.terminal).toEqual(["$ "]);
  });

  it("sends nothing once closed", () => {
    const { client, socket } = setup();
    client.close();
    client.key(true, 0x61);
    expect(socket.sent).toHaveLength(0);
  });
});

describe("keysyms", () => {
  it("maps named keys, modifiers and characters", () => {
    expect(keysymFor({ key: "Enter", code: "Enter" })).toBe(0xff0d);
    expect(keysymFor({ key: "Backspace", code: "Backspace" })).toBe(0xff08);
    expect(keysymFor({ key: "F1", code: "F1" })).toBe(0xffbe);
    expect(keysymFor({ key: "Control", code: "ControlRight" })).toBe(0xffe4);
    expect(keysymFor({ key: "a", code: "KeyA" })).toBe(0x61);
    expect(keysymFor({ key: "é", code: "KeyE" })).toBe(0xe9);
    expect(keysymFor({ key: "অ", code: "KeyA" })).toBe(0x01000985);
    expect(keysymFor({ key: "Dead", code: "Quote" })).toBeNull();
    expect(keysymForChar("ab")).toBeNull();
  });
});

describe("input mapping", () => {
  it("maps letterboxed element coordinates to the remote desktop", () => {
    const rect = { left: 0, top: 0, width: 200, height: 200 };
    // 400x200 desktop in a 200x200 box: scale 0.5, 50 px bars above and below.
    expect(mapPoint(100, 100, rect, { width: 400, height: 200 })).toEqual({ x: 200, y: 100 });
    expect(mapPoint(0, 0, rect, { width: 400, height: 200 })).toEqual({ x: 0, y: 0 });
    expect(mapPoint(500, 500, rect, { width: 400, height: 200 })).toEqual({ x: 399, y: 199 });
  });

  it("converts browser button masks", () => {
    expect(protocolButtons(1)).toBe(1);
    expect(protocolButtons(2)).toBe(4); // right
    expect(protocolButtons(4)).toBe(2);
  });

  it("wires keyboard and pointer events and cleans up", () => {
    const { client, socket, surface } = setup();
    surface.resize(100, 100);
    const listeners = new Map<string, EventListener>();
    const target = {
      addEventListener: (type: string, listener: EventListener) => listeners.set(type, listener),
      removeEventListener: (type: string) => listeners.delete(type),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
    } as unknown as InputTarget;
    const detach = attachInput(target, client, { remoteSize: () => ({ width: 100, height: 100 }) });
    const call = (type: string, event: object) => {
      (listeners.get(type) as unknown as (event: object) => void)({
        preventDefault: () => undefined,
        ...event,
      });
    };
    call("keydown", { key: "a", code: "KeyA" });
    call("pointerdown", {
      clientX: 10,
      clientY: 20,
      buttons: 1,
      pointerId: 1,
      type: "pointerdown",
    });
    call("wheel", { deltaY: 250, deltaMode: 0 });
    expect(socket.sent.map((m) => m.type)).toEqual(["key", "mouse", "mouse"]);
    expect(socket.sent[1]).toMatchObject({ x: 10, y: 20, buttons: 1 });
    expect(socket.sent[2]).toMatchObject({ wheelY: 2 });
    detach();
    expect(listeners.size).toBe(0);
    // The held "a" is released on detach.
    expect(socket.sent.at(-1)).toMatchObject({ type: "key", down: false, keysym: 0x61 });
  });
});
