import { describe, expect, it } from "vitest";
import { encodeEngineMessage } from "@pitikaconsole/shared";
import type { EngineMessage } from "@pitikaconsole/shared";
import { MemorySurface } from "@pitikaconsole/display";
import type { PlaybackClock } from "./castPlayback";
import {
  PITIKA_RECORDING_MAGIC,
  PitikaPlayback,
  PitikaRecordingError,
  capRecordingIdle,
  parsePitikaRecording,
} from "./pitikaPlayback";

/** Build a recording file the way apps/server/src/recordings/pitika-writer.ts writes one. */
function recording(
  events: [number, EngineMessage][],
  header = { width: 4, height: 2 },
): Uint8Array {
  const parts: Uint8Array[] = [
    new TextEncoder().encode(
      `${PITIKA_RECORDING_MAGIC}${JSON.stringify({ version: 1, protocol: "vnc", ...header })}\n`,
    ),
  ];
  for (const [ms, message] of events) {
    const body = encodeEngineMessage(message);
    const head = new Uint8Array(8);
    const view = new DataView(head.buffer);
    view.setUint32(0, ms);
    view.setUint32(4, body.byteLength);
    parts.push(head, body);
  }
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

class ManualClock implements PlaybackClock {
  time = 0;
  timers: (() => void)[] = [];
  now = () => this.time;
  setTimer = (callback: () => void) => {
    this.timers.push(callback);
    return this.timers.length;
  };
  clearTimer = () => undefined;
  advance(ms: number) {
    this.time += ms;
    const due = this.timers.splice(0);
    for (const t of due) t();
  }
}

const red: EngineMessage = {
  type: "rectFill",
  x: 0,
  y: 0,
  width: 4,
  height: 2,
  rgba: [255, 0, 0, 255],
};
const blue: EngineMessage = {
  type: "rectFill",
  x: 0,
  y: 0,
  width: 2,
  height: 2,
  rgba: [0, 0, 255, 255],
};

describe("PitikaEngine recording playback", () => {
  it("reads the header and records, and notices a cut-short file", () => {
    const bytes = recording([
      [0, { type: "size", width: 4, height: 2 }],
      [500, red],
    ]);
    const file = parsePitikaRecording(bytes);
    expect(file.header).toMatchObject({ version: 1, protocol: "vnc", width: 4, height: 2 });
    expect(file.events.map((e) => e.time)).toEqual([0, 0.5]);
    expect(file.cutShort).toBe(false);
    expect(parsePitikaRecording(bytes.subarray(0, bytes.length - 3)).cutShort).toBe(true);
    expect(() => parsePitikaRecording(new TextEncoder().encode('{"version":2}'))).toThrow(
      PitikaRecordingError,
    );
  });

  it("shortens long pauses", () => {
    const events = capRecordingIdle(
      [
        { time: 0, message: new Uint8Array() },
        { time: 10, message: new Uint8Array() },
        { time: 11, message: new Uint8Array() },
      ],
      2,
    );
    expect(events.map((e) => e.time)).toEqual([0, 2, 3]);
  });

  it("draws in time, seeks back and forth, and ends", () => {
    const surface = new MemorySurface();
    const clock = new ManualClock();
    const playback = new PitikaPlayback(
      recording([
        [0, { type: "size", width: 4, height: 2 }],
        [1000, red],
        [1000, { type: "frameEnd", frame: 1 }],
        [2000, blue],
      ]),
      surface,
      clock,
    );
    expect(playback.snapshot.duration).toBe(2);
    expect(surface.pixels[0]).toBe(0);
    playback.play();
    clock.advance(1000);
    expect([...surface.pixels.subarray(0, 4)]).toEqual([255, 0, 0, 255]);
    clock.advance(1000);
    expect([...surface.pixels.subarray(0, 4)]).toEqual([0, 0, 255, 255]);
    expect(playback.snapshot.ended).toBe(true);
    playback.seek(1.5);
    expect([...surface.pixels.subarray(0, 4)]).toEqual([255, 0, 0, 255]);
    playback.seek(0.2);
    expect([...surface.pixels.subarray(0, 3)]).toEqual([0, 0, 0]);
  });
});
