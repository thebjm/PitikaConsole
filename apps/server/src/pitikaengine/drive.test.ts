import { existsSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { decodeEngineMessage } from "@pitikaconsole/shared";
import type { EngineMessage } from "@pitikaconsole/shared";
import { EngineDrive, safeFileName } from "./drive.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const SESSION = "01a22207-3f30-7038-95c4-38bc835bf7f4";

function setup(limits = { up: 100, down: 100 }) {
  const root = mkdtempSync(join(tmpdir(), "pitika-drive-unit-"));
  dirs.push(root);
  const sent: EngineMessage[] = [];
  const audits: { action: string; result: string; reason?: string; name: string }[] = [];
  const drive = new EngineDrive({
    root,
    sessionId: SESSION,
    maxUploadBytes: limits.up,
    maxDownloadBytes: limits.down,
    audit: (action, file, result, reason) => {
      audits.push({ action, result, name: file.name, ...(reason ? { reason } : {}) });
    },
    scanMs: 60_000,
  });
  drive.create();
  drive.attach({
    send: (bytes) => sent.push(decodeEngineMessage(bytes)),
    buffered: () => 0,
    open: () => true,
  });
  return { root, drive, sent, audits };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 30));

describe("safeFileName", () => {
  it("keeps names to one folder level", () => {
    expect(safeFileName("report.pdf")).toBe("report.pdf");
    expect(safeFileName("../../etc/passwd")).toBe(".._.._etc_passwd");
    expect(safeFileName("C:\\x\\y.txt")).toBe("C__x_y.txt");
    expect(safeFileName("..")).toBeNull();
    expect(safeFileName("  ")).toBeNull();
    expect(safeFileName("a\u0000b")).toBe("a_b");
  });
});

describe("EngineDrive (PitikaEngine RDP shared drive, browser side)", () => {
  it("refuses an upload over the limit and never leaves a partial file", () => {
    const { drive, sent, audits } = setup({ up: 5, down: 100 });
    drive.fromBrowser({ type: "fileBegin", id: 1, size: 50, name: "big.bin" });
    expect(sent[0]).toMatchObject({ type: "fileStatus", id: 1, code: 1 });
    // A browser lying about the size is caught on the data.
    drive.fromBrowser({ type: "fileBegin", id: 2, size: 4, name: "liar.bin" });
    drive.fromBrowser({ type: "fileData", id: 2, data: new Uint8Array(6) });
    expect(sent[1]).toMatchObject({ type: "fileStatus", id: 2, code: 1 });
    expect(readdirSync(drive.dir)).toEqual(["Download"]);
    expect(audits.every((a) => a.result === "failure")).toBe(true);
  });

  it("never overwrites: a second file with the same name gets (1)", () => {
    const { drive } = setup();
    for (const id of [1, 2]) {
      drive.fromBrowser({ type: "fileBegin", id, size: 1, name: "a.txt" });
      drive.fromBrowser({ type: "fileData", id, data: new Uint8Array([65]) });
      drive.fromBrowser({ type: "fileEnd", id });
    }
    expect(readdirSync(drive.dir).sort()).toEqual(["Download", "a (1).txt", "a.txt"]);
  });

  it("sends only plain files that stopped changing, skips links and too-large files", async () => {
    const { drive, sent, root } = setup({ up: 100, down: 10 });
    const download = join(drive.dir, "Download");
    writeFileSync(join(root, "secret.txt"), "outside");
    symlinkSync(join(root, "secret.txt"), join(download, "link.txt"));
    writeFileSync(join(download, "huge.bin"), Buffer.alloc(50));
    writeFileSync(join(download, "ok.txt"), "fine");
    drive.scan(); // first look: nothing is "stable" yet
    expect(sent).toHaveLength(0);
    drive.scan();
    await flush();
    drive.scan();
    await flush();
    const names = sent.flatMap((m) => (m.type === "fileBegin" ? [m.name] : []));
    expect(names).toEqual(["ok.txt"]);
    expect(sent.some((m) => m.type === "fileStatus" && m.message.includes("huge.bin"))).toBe(true);
    expect(existsSync(join(download, "ok.txt"))).toBe(false);
    expect(existsSync(join(download, "huge.bin"))).toBe(true);
    // The link was never followed.
    expect(sent.some((m) => m.type === "fileBegin" && m.name === "link.txt")).toBe(false);
  });

  it("deletes the folder at the end, open uploads included", () => {
    const { drive } = setup();
    drive.fromBrowser({ type: "fileBegin", id: 1, size: 10, name: "half.txt" });
    drive.close();
    expect(existsSync(drive.dir)).toBe(false);
  });

  it("refuses a session id that is not a UUID (no path tricks)", () => {
    expect(
      () =>
        new EngineDrive({
          root: "/tmp",
          sessionId: "../x",
          maxUploadBytes: 1,
          maxDownloadBytes: 1,
          audit: () => undefined,
        }),
    ).toThrow();
  });
});
