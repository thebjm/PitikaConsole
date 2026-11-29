import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanupDriveFolder } from "./drive.js";

const SESSION = "0193a0b2-1c2d-7e4f-8a9b-0c1d2e3f4a5b";
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("cleanupDriveFolder", () => {
  it("removes only a pitika-<uuid> folder under the shared root", () => {
    const local = mkdtempSync(join(tmpdir(), "pitika-drive-"));
    dirs.push(local);
    const drive = join(local, `pitika-${SESSION}`);
    mkdirSync(drive);
    writeFileSync(join(drive, "file.txt"), "x");
    const keep = join(local, "keep");
    mkdirSync(keep);

    cleanupDriveFolder("/drive", local, "/drive/keep");
    cleanupDriveFolder("/drive", local, `/elsewhere/pitika-${SESSION}`);
    cleanupDriveFolder("/drive", local, `/drive/pitika-${SESSION}/../keep`);
    expect(existsSync(keep)).toBe(true);
    expect(existsSync(drive)).toBe(true);

    cleanupDriveFolder("/drive/", local, `/drive/pitika-${SESSION}`);
    expect(existsSync(drive)).toBe(false);
    expect(existsSync(keep)).toBe(true);
  });
});
