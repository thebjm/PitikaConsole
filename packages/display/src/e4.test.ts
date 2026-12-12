import { deflateRawSync, deflateSync, constants } from "node:zlib";
import { describe, expect, it } from "vitest";
import { decodeEngineMessage, encodeEngineMessage } from "@pitikaconsole/shared";
import type { EngineMessage } from "@pitikaconsole/shared";
import { DisplayClient, UPLOAD_CHUNK, applyDisplayMessage } from "./client.js";
import type { DisplayTransfer, SocketLike } from "./client.js";
import { InflateError, inflateZlib } from "./inflate.js";
import { decodeRectZlib } from "./rect.js";
import { MemorySurface } from "./surface.js";

function pseudoRandom(n: number, seed = 7): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(n);
  let x = seed;
  for (let i = 0; i < n; i++) {
    x = (x * 1103515245 + 12345) >>> 0;
    out[i] = x >>> 24;
  }
  return out;
}

describe("inflateZlib (own decoder, checked against node:zlib)", () => {
  const samples: [string, Uint8Array][] = [
    ["empty", new Uint8Array(0)],
    ["text", new TextEncoder().encode("PitikaEngine ".repeat(500))],
    ["random", pseudoRandom(70_000)],
    ["runs", new Uint8Array(200_000).fill(42)],
    [
      "mixed",
      Uint8Array.from({ length: 100_000 }, (_, i) => (i % 1000 < 500 ? i % 7 : (i * 31) % 256)),
    ],
  ];
  for (const [name, data] of samples) {
    for (const level of [0, 1, 6, 9]) {
      it(`${name}, level ${String(level)}`, () => {
        const z = deflateSync(data, { level });
        expect(
          Buffer.from(inflateZlib(z, data.length, data.length + 1)).equals(Buffer.from(data)),
        ).toBe(true);
      });
    }
  }

  it("fixed-Huffman blocks", () => {
    const data = new TextEncoder().encode("abcabcabcabc hello hello");
    const z = deflateSync(data, { strategy: constants.Z_FIXED });
    expect(new TextDecoder().decode(inflateZlib(z, 10, 1000))).toBe("abcabcabcabc hello hello");
  });

  it("refuses output above the cap, bad checksums and non-zlib data", () => {
    const data = new Uint8Array(10_000).fill(1);
    const z = deflateSync(data);
    expect(() => inflateZlib(z, 100, 9_999)).toThrow(InflateError);
    const broken = Uint8Array.from(z);
    broken[broken.length - 1] = (broken[broken.length - 1] ?? 0) ^ 1;
    expect(() => inflateZlib(broken, 100, 20_000)).toThrow(InflateError);
    expect(() => inflateZlib(deflateRawSync(data), 100, 20_000)).toThrow(InflateError);
    expect(() => inflateZlib(z.subarray(0, 8), 100, 20_000)).toThrow(InflateError);
  });
});

/** The engine's RGB_SUB filter (same as engine/crates/pitika-engine/src/output.rs). */
function rgbSub(rgba: Uint8Array, width: number): Uint8Array {
  const out = new Uint8Array((rgba.length / 4) * 3);
  let o = 0;
  for (let i = 0; i < rgba.length; i += 4) {
    const left = i % (width * 4) === 0 ? null : i - 4;
    for (let c = 0; c < 3; c++)
      out[o++] = ((rgba[i + c] ?? 0) - (left === null ? 0 : (rgba[left + c] ?? 0))) & 0xff;
  }
  return out;
}

describe("RECT_ZLIB", () => {
  it("decodes losslessly to the same pixels as RECT_RAW", () => {
    const width = 37;
    const height = 11;
    const rgba = pseudoRandom(width * height * 4, 3);
    for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;
    const data = deflateSync(rgbSub(rgba, width));
    const decoded = decodeRectZlib(width, height, 1, data);
    expect(decoded && Buffer.from(decoded).equals(Buffer.from(rgba))).toBe(true);

    const raw = new MemorySurface();
    const zlib = new MemorySurface();
    for (const surface of [raw, zlib])
      applyDisplayMessage(surface, { type: "size", width: 64, height: 32 });
    applyDisplayMessage(raw, { type: "rectRaw", x: 5, y: 6, width, height, rgba });
    applyDisplayMessage(zlib, { type: "rectZlib", x: 5, y: 6, width, height, codec: 1, data });
    expect(Buffer.from(zlib.pixels).equals(Buffer.from(raw.pixels))).toBe(true);
  });

  it("skips unknown codecs and broken data instead of drawing garbage", () => {
    expect(decodeRectZlib(2, 2, 9, deflateSync(new Uint8Array(12)))).toBeNull();
    expect(decodeRectZlib(2, 2, 1, deflateSync(new Uint8Array(11)))).toBeNull();
    expect(decodeRectZlib(2, 2, 1, new Uint8Array([1, 2, 3]))).toBeNull();
  });
});

class FakeSocket implements SocketLike {
  binaryType = "blob";
  readyState = 1;
  bufferedAmount = 0;
  sent: EngineMessage[] = [];
  onopen: SocketLike["onopen"] = null;
  onmessage: SocketLike["onmessage"] = null;
  onclose: SocketLike["onclose"] = null;
  onerror: SocketLike["onerror"] = null;
  send(data: Uint8Array): void {
    expect(data.byteLength).toBeLessThanOrEqual(64 * 1024);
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
  let socket: FakeSocket | null = null;
  const seen = {
    images: [] as Uint8Array[],
    audio: [] as number[],
    downloads: [] as { name: string; data: Blob }[],
    transfers: [] as DisplayTransfer[],
  };
  const client = new DisplayClient({
    url: "wss://example.test/x",
    surface: new MemorySurface(),
    createSocket: () => (socket = new FakeSocket()),
    onClipboardImage: (png) => seen.images.push(png),
    onAudio: (a) => seen.audio.push(a.rate),
    onDownload: (file) => seen.downloads.push(file),
    onTransfer: (t) => seen.transfers.push(t),
  });
  client.connect();
  return { client, socket: socket as unknown as FakeSocket, seen };
}

describe("DisplayClient E4 additions", () => {
  it("sends a clipboard image in parts under 64 KiB, the last one whole-image kind", () => {
    const { client, socket } = setup();
    const png = pseudoRandom(150_000);
    expect(client.clipboardImage(png)).toBe(true);
    const kinds = socket.sent.map((m) => (m.type === "clipboard" ? m.kind : -1));
    expect(kinds).toEqual([2, 2, 1]);
    const joined = Buffer.concat(
      socket.sent.map((m) => (m.type === "clipboard" ? m.data : new Uint8Array())),
    );
    expect(joined.equals(Buffer.from(png))).toBe(true);
    expect(client.clipboardImage(new Uint8Array(9 * 1024 * 1024))).toBe(false);
  });

  it("passes remote images and sound on", () => {
    const { socket, seen } = setup();
    socket.deliver({ type: "clipboard", kind: 1, data: new Uint8Array([137, 80, 78, 71]) });
    socket.deliver({ type: "audio", rate: 44100, channels: 2, pcm: new Uint8Array(8) });
    expect(seen.images).toHaveLength(1);
    expect(seen.audio).toEqual([44100]);
  });

  it("uploads a file in chunks and reports the server's verdict", async () => {
    const { client, socket, seen } = setup();
    socket.deliver({
      type: "status",
      status: { state: "ready", drive: true, maxUploadBytes: 1_000_000 },
    });
    const data = pseudoRandom(UPLOAD_CHUNK * 2 + 100);
    await client.upload(new File([new Uint8Array(data)], "x.bin"));
    const begin = socket.sent[0];
    expect(begin).toMatchObject({ type: "fileBegin", id: 1, size: data.length });
    const parts = socket.sent.filter((m) => m.type === "fileData");
    expect(parts).toHaveLength(3);
    expect(socket.sent.at(-1)).toMatchObject({ type: "fileEnd", id: 1 });
    socket.deliver({ type: "fileStatus", id: 1, code: 0, message: "Saved as x" });
    expect(seen.transfers.at(-1)).toMatchObject({ direction: "upload", state: "done" });
  });

  it("refuses an upload above the server's limit without sending it", async () => {
    const { client, socket, seen } = setup();
    socket.deliver({ type: "status", status: { state: "ready", drive: true, maxUploadBytes: 10 } });
    await client.upload(new File([new Uint8Array(11)], "y.bin"));
    expect(socket.sent.filter((m) => m.type !== "status")).toHaveLength(0);
    expect(seen.transfers.at(-1)).toMatchObject({ state: "failed" });
  });

  it("assembles downloads and reports failed ones", async () => {
    const { socket, seen } = setup();
    const id = 0x8000_0000;
    socket.deliver({ type: "fileBegin", id, size: 6, name: "a.txt" });
    socket.deliver({ type: "fileData", id, data: new TextEncoder().encode("hel") });
    socket.deliver({ type: "fileData", id, data: new TextEncoder().encode("lo!") });
    socket.deliver({ type: "fileEnd", id });
    expect(seen.downloads).toHaveLength(1);
    expect(await seen.downloads[0]?.data.text()).toBe("hello!");
    socket.deliver({ type: "fileStatus", id: id + 1, code: 1, message: "too big" });
    expect(seen.transfers.at(-1)).toMatchObject({ direction: "download", state: "failed" });
  });
});
