import { describe, expect, it } from "vitest";
import { CastPlayback, formatBytes, formatClock } from "./castPlayback";
import type { CastSink, PlaybackClock } from "./castPlayback";

const cast = [
  JSON.stringify({ version: 2, width: 80, height: 24, timestamp: 1 }),
  JSON.stringify([0.5, "o", "a"]),
  JSON.stringify([0.7, "i", "secret"]),
  JSON.stringify([1.0, "o", "b"]),
  JSON.stringify([1.2, "r", "100x30"]),
  // A 60 s idle gap: shortened to the 2 s cap.
  JSON.stringify([61.2, "o", "c"]),
].join("\n");

function fakeSink() {
  const log: string[] = [];
  const sink: CastSink = {
    reset: (cols, rows) => log.push(`reset ${String(cols)}x${String(rows)}`),
    write: (data) => log.push(`w:${data}`),
    resize: (cols, rows) => log.push(`resize ${String(cols)}x${String(rows)}`),
  };
  return { log, sink };
}

function fakeClock() {
  let now = 0;
  let pending: { cb: () => void; at: number } | null = null;
  const clock: PlaybackClock = {
    now: () => now,
    setTimer: (cb, ms) => {
      pending = { cb, at: now + ms };
      return pending;
    },
    clearTimer: () => {
      pending = null;
    },
  };
  /** Advance time, firing timers as they fall due. */
  const advance = (ms: number) => {
    const end = now + ms;
    for (;;) {
      const next = pending;
      if (!next || next.at > end) break;
      now = next.at;
      pending = null;
      next.cb();
    }
    now = end;
  };
  return { clock, advance };
}

describe("CastPlayback", () => {
  it("plays output and resizes in time, never input, and caps idle gaps", () => {
    const { log, sink } = fakeSink();
    const { clock, advance } = fakeClock();
    const player = new CastPlayback(cast, sink, clock);
    expect(player.snapshot.duration).toBeCloseTo(3.2);
    player.play();
    advance(600);
    expect(log).toEqual(["reset 80x24", "w:a"]);
    advance(700);
    expect(log).toEqual(["reset 80x24", "w:a", "w:b", "resize 100x30"]);
    advance(2000);
    expect(log.at(-1)).toBe("w:c");
    expect(log.join()).not.toContain("secret");
    expect(player.snapshot.ended).toBe(true);
    expect(player.snapshot.playing).toBe(false);
  });

  it("pauses, changes speed and seeks by replaying from the start", () => {
    const { log, sink } = fakeSink();
    const { clock, advance } = fakeClock();
    const player = new CastPlayback(cast, sink, clock);
    player.setSpeed(2);
    player.play();
    advance(300); // 0.6 s of recording at 2x
    expect(log).toContain("w:a");
    player.pause();
    const paused = player.snapshot.position;
    advance(5000);
    expect(player.snapshot.position).toBe(paused);
    expect(log).not.toContain("w:b");

    log.length = 0;
    player.seek(1.1);
    expect(log).toEqual(["reset 80x24", "w:ab"]);
    expect(player.snapshot.position).toBeCloseTo(1.1);
    player.seek(99);
    expect(player.snapshot.ended).toBe(true);
    // Play after the end starts over.
    log.length = 0;
    player.play();
    expect(log[0]).toBe("reset 80x24");
    player.dispose();
  });

  it("rejects files that are not asciicast v2", () => {
    const { sink } = fakeSink();
    expect(() => new CastPlayback('{"version":1}', sink)).toThrow();
  });

  it("formats clocks and sizes", () => {
    expect(formatClock(0)).toBe("0:00");
    expect(formatClock(75.9)).toBe("1:15");
    expect(formatBytes(512)).toMatch(/512 B/);
    expect(formatBytes(5 * 1024 * 1024)).toMatch(/5(\.0)? MB/);
  });
});
