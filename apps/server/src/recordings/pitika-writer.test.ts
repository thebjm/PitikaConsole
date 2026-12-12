import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PITIKA_RECORDING_MAGIC, PitikaRecordingWriter } from "./pitika-writer.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function path(): string {
  const dir = mkdtempSync(join(tmpdir(), "pitika-rec-"));
  dirs.push(dir);
  return join(dir, "01a22207-3f30-7038-95c4-38bc835bf7f4.pitikarec");
}

describe("PitikaRecordingWriter", () => {
  it("writes the magic, a JSON header and timed records, private to the server", () => {
    let now = 1_000_000;
    const file = path();
    const writer = new PitikaRecordingWriter(
      file,
      { protocol: "rdp", width: 800, height: 600, title: "admin@pc (10.0.0.1)" },
      { maxBytes: 10_000, now: () => now },
    );
    writer.message(Uint8Array.of(0x10, 3, 32, 2, 88));
    now += 1500;
    writer.message(Uint8Array.of(0x15, 0, 0, 0, 1));
    expect(writer.close()).toEqual({ sizeBytes: statSync(file).size, truncated: false });
    const bytes = readFileSync(file);
    expect(bytes.subarray(0, 11).toString()).toBe(PITIKA_RECORDING_MAGIC);
    const lineEnd = bytes.indexOf(0x0a, 11);
    expect(JSON.parse(bytes.subarray(11, lineEnd).toString())).toEqual({
      version: 1,
      protocol: "rdp",
      width: 800,
      height: 600,
      timestamp: 1000,
      title: "admin@pc (10.0.0.1)",
    });
    const records = bytes.subarray(lineEnd + 1);
    expect(records.readUInt32BE(0)).toBe(0);
    expect(records.readUInt32BE(4)).toBe(5);
    expect(records.readUInt32BE(13)).toBe(1500);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("stops at the size limit and says so", () => {
    const writer = new PitikaRecordingWriter(
      path(),
      { protocol: "vnc", width: 1, height: 1 },
      {
        maxBytes: 120,
      },
    );
    for (let i = 0; i < 10; i++) writer.message(new Uint8Array(20));
    const result = writer.close();
    expect(result.truncated).toBe(true);
    expect(result.sizeBytes).toBeLessThanOrEqual(120);
  });
});
