import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_APP_SETTINGS, parseAsciicast } from "@pitikaconsole/shared";
import type { AppSettings } from "@pitikaconsole/shared";
import type { AuditEvent } from "../audit/audit-log.js";
import { openDatabase } from "../db/index.js";
import { sessionRecordings } from "../db/schema.js";
import { HttpError } from "../lib/errors.js";
import { FakeClock, login, setupAdmin, testApp } from "../test/helpers.js";
import { AsciicastWriter } from "./asciicast-writer.js";
import { RecordingService } from "./service.js";
import type { RecordingStartInput } from "./service.js";

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pitika-rec-"));
  cleanup.push(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

describe("AsciicastWriter", () => {
  it("writes a v2 header, output and resizes, keeping split UTF-8 characters whole", () => {
    const dir = tempDir();
    let now = 1_000_000;
    const writer = new AsciicastWriter(
      join(dir, "a.cast"),
      { width: 80, height: 24, title: "t", term: "xterm" },
      { maxBytes: 1_000_000, now: () => now },
    );
    const euro = Buffer.from("€ ok", "utf8");
    writer.output(euro.subarray(0, 2));
    now += 500;
    writer.output(euro.subarray(2));
    now += 500;
    writer.resize(100, 30);
    const result = writer.close();
    const path = join(dir, "a.cast");
    expect((statSync(path).mode & 0o777).toString(8)).toBe("600");
    const parsed = parseAsciicast(readFileSync(path, "utf8"));
    expect(parsed.header).toMatchObject({
      version: 2,
      width: 80,
      height: 24,
      title: "t",
      env: { TERM: "xterm" },
    });
    expect(parsed.events).toEqual([
      { time: 0.5, type: "o", data: "€ ok" },
      { time: 1, type: "r", data: "100x30" },
    ]);
    expect(parsed.events.some((e) => e.type === "i")).toBe(false);
    expect(result).toEqual({ sizeBytes: statSync(path).size, truncated: false });
    // Never overwrites an existing file.
    expect(() => new AsciicastWriter(path, { width: 1, height: 1 }, { maxBytes: 10 })).toThrow();
  });

  it("stops at the size cap with a marker", () => {
    const dir = tempDir();
    const writer = new AsciicastWriter(
      join(dir, "b.cast"),
      { width: 80, height: 24 },
      { maxBytes: 400 },
    );
    for (let i = 0; i < 50; i += 1) writer.output(Buffer.from("x".repeat(40)));
    const result = writer.close();
    expect(result.truncated).toBe(true);
    const parsed = parseAsciicast(readFileSync(join(dir, "b.cast"), "utf8"));
    expect(parsed.events.at(-1)).toMatchObject({
      type: "m",
      data: expect.stringContaining("size limit") as string,
    });
    expect(result.sizeBytes).toBeLessThan(600);
  });
});

describe("RecordingService", () => {
  const input: RecordingStartInput = {
    sessionId: "0193a0b2-1c2d-7e4f-8a9b-0c1d2e3f4a5b",
    protocol: "ssh",
    userId: "0193a0b2-1c2d-7e4f-8a9b-0c1d2e3f4a5c",
    username: "admin",
    deviceId: "0193a0b2-1c2d-7e4f-8a9b-0c1d2e3f4a5d",
    deviceName: "box",
    connectionId: "0193a0b2-1c2d-7e4f-8a9b-0c1d2e3f4a5e",
    host: "192.168.1.5",
  };

  function service(
    overrides: {
      recordingDir?: string | null;
      engineDir?: string | null;
      localDir?: string | null;
      maxTotalBytes?: number;
    } = {},
  ) {
    const { db, close } = openDatabase(":memory:");
    cleanup.push(close);
    let settings: AppSettings = structuredClone(DEFAULT_APP_SETTINGS);
    const audit: AuditEvent[] = [];
    const clock = new FakeClock();
    const svc = new RecordingService({
      db,
      settings: () => settings,
      recordingDir: overrides.recordingDir === undefined ? tempDir() : overrides.recordingDir,
      engineDir: overrides.engineDir ?? null,
      localDir: overrides.localDir ?? null,
      maxBytes: 1_000_000,
      maxTotalBytes: overrides.maxTotalBytes ?? 1_000_000_000,
      audit: (event) => audit.push(event),
      remoteSettleMs: 0,
      now: clock.now,
    });
    return {
      db,
      svc,
      audit,
      clock,
      set: (next: Partial<AppSettings["recordings"]>) => {
        settings = { ...settings, recordings: { ...settings.recordings, ...next } };
      },
    };
  }

  it("decides per the global mode, the connection flag and availability", () => {
    const { svc, set } = service();
    expect(svc.wants("ssh", {})).toBe(false);
    expect(svc.wants("ssh", { record: true })).toBe(true);
    expect(svc.wants("web", { record: true })).toBe(false);
    // RDP needs the shared engine folder.
    expect(svc.wants("rdp", { record: true })).toBe(false);
    set({ mode: "all" });
    expect(svc.wants("ssh", {})).toBe(true);
    set({ mode: "off" });
    expect(svc.wants("ssh", { record: true })).toBe(false);
    expect(svc.availability().remoteAvailable).toBe(false);
    expect(svc.availability().hint).toMatch(/PITIKA_ENGINE_RECORDING_DIR/);

    const none = service({ recordingDir: null });
    expect(none.svc.wants("ssh", { record: true })).toBe(false);
    expect(none.svc.startSsh(input, { cols: 80, rows: 24, term: "xterm" })).toBeNull();
  });

  it("records an SSH session, lists it and deletes it (not while live)", async () => {
    const { svc } = service();
    const recorder = svc.startSsh(input, { cols: 80, rows: 24, term: "xterm" });
    expect(recorder).not.toBeNull();
    if (recorder === null) return;
    recorder.output(Buffer.from("hello"));
    expect(svc.get(recorder.id).status).toBe("recording");
    await expect(svc.delete(recorder.id)).rejects.toThrow(HttpError);
    recorder.close();
    recorder.close();
    const row = svc.getRow(recorder.id);
    expect(row).toMatchObject({
      status: "complete",
      format: "asciicast",
      fileName: `${recorder.id}.cast`,
    });
    expect(row.sizeBytes).toBeGreaterThan(0);
    const path = svc.pathOf(row) ?? "";
    expect(readFileSync(path, "utf8")).toContain("hello");
    expect(svc.list({ limit: 10 })).toHaveLength(1);
    expect(svc.list({ userId: "someone-else", limit: 10 })).toHaveLength(0);
    await svc.delete(recorder.id);
    expect(() => statSync(path)).toThrow();
    expect(svc.list({ limit: 10 })).toHaveLength(0);
  });

  it("gives engine its folder and a server-chosen name, then reads the size", () => {
    const local = tempDir();
    const { svc } = service({ engineDir: "/recordings", localDir: local });
    const target = svc.startRemote({ ...input, protocol: "rdp" });
    expect(target).toEqual({
      id: expect.any(String) as string,
      path: "/recordings",
      name: `${target?.id ?? ""}.remote`,
    });
    if (target === null) return;
    writeFileSync(join(local, target.name), "4.sync,1.0;");
    svc.finishRemote(target.id);
    expect(svc.get(target.id)).toMatchObject({
      status: "complete",
      sizeBytes: 11,
      format: "remote",
    });
    const missing = svc.startRemote({ ...input, protocol: "vnc" });
    svc.finishRemote(missing?.id ?? "");
    expect(svc.get(missing?.id ?? "").status).toBe("missing");
    expect(service().svc.startRemote(input)).toBeNull();
  });

  it("removes expired recordings and the oldest ones over the size cap, audited", async () => {
    const { svc, db, audit, clock, set } = service({ maxTotalBytes: 25 });
    const make = (size: number): string => {
      const recorder = svc.startSsh(input, { cols: 80, rows: 24, term: "xterm" });
      recorder?.close();
      db.update(sessionRecordings)
        .set({ sizeBytes: size })
        .where(eqId(recorder?.id ?? ""))
        .run();
      clock.advance(24 * 60 * 60 * 1000);
      return recorder?.id ?? "";
    };
    const ids = [make(10), make(10), make(10)];
    expect(await svc.cleanup()).toEqual({ removed: 1, failed: 0 });
    expect(svc.list({ limit: 10 }).map((r) => r.id)).toEqual([ids[2], ids[1]]);
    set({ retentionDays: 1 });
    clock.advance(1000);
    expect((await svc.cleanup()).removed).toBe(2);
    expect(audit.map((a) => a.action)).toEqual(["recording.cleanup", "recording.cleanup"]);
  });

  it("settles rows left open by a crash", () => {
    const { svc } = service();
    const recorder = svc.startSsh(input, { cols: 80, rows: 24, term: "xterm" });
    recorder?.output(Buffer.from("partial"));
    svc.reconcile();
    expect(svc.get(recorder?.id ?? "").status).toBe("complete");
  });
});

function eqId(id: string) {
  return eq(sessionRecordings.id, id);
}

describe("settings and recording routes", () => {
  it("lets everyone read settings, only admins change them, and enforces recording RBAC", async () => {
    const clock = new FakeClock();
    const dir = tempDir();
    const app = await testApp({ now: clock.now, env: { PITIKA_RECORDING_DIR: dir } });
    cleanup.push(() => app.close());
    const { client: admin } = await setupAdmin(app, clock);
    for (const [username, role] of [
      ["oper1", "operator"],
      ["oper2", "operator"],
      ["viewer1", "viewer"],
    ] as const) {
      await admin.post("/api/v1/users", {
        username,
        password: "Strong-Password-For-Tests-42",
        role,
      });
    }
    const oper1 = await login(app, "oper1", "Strong-Password-For-Tests-42", clock);
    const oper2 = await login(app, "oper2", "Strong-Password-For-Tests-42", clock);
    const viewer = await login(app, "viewer1", "Strong-Password-For-Tests-42", clock);

    const read = await viewer.get("/api/v1/settings");
    expect(read.statusCode).toBe(200);
    expect(read.json()).toMatchObject({
      settings: {
        recordings: { mode: "per-connection", retentionDays: 30 },
        discovery: { allowPublicRanges: false },
      },
      recording: { sshAvailable: true, remoteAvailable: false },
    });
    expect((await oper1.put("/api/v1/settings", { recordings: { mode: "all" } })).statusCode).toBe(
      403,
    );
    const updated = await admin.put("/api/v1/settings", {
      recordings: { mode: "all", retentionDays: 7 },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json()).toMatchObject({
      settings: { recordings: { mode: "all", retentionDays: 7 } },
    });
    expect((await admin.put("/api/v1/settings", {})).statusCode).toBe(400);

    // A recording owned by oper1 (written through the service, as a session would).
    const users = (await admin.get("/api/v1/users")).json<{
      items: { id: string; username: string }[];
    }>().items;
    const oper1Id = users.find((u) => u.username === "oper1")?.id ?? "";
    const recorder = app.ctx.recordings.startSsh(
      {
        sessionId: "0193a0b2-1c2d-7e4f-8a9b-0c1d2e3f4a5b",
        protocol: "ssh",
        userId: oper1Id,
        username: "oper1",
        deviceId: "0193a0b2-1c2d-7e4f-8a9b-0c1d2e3f4a5d",
        deviceName: "box",
        connectionId: "0193a0b2-1c2d-7e4f-8a9b-0c1d2e3f4a5e",
        host: "127.0.0.1",
      },
      { cols: 80, rows: 24, term: "xterm" },
    );
    recorder?.output(Buffer.from("secret-free output"));
    const id = recorder?.id ?? "";
    expect((await admin.delete(`/api/v1/recordings/${id}`)).statusCode).toBe(409);
    recorder?.close();

    expect((await viewer.get("/api/v1/recordings")).statusCode).toBe(403);
    expect((await oper1.get("/api/v1/recordings")).json<{ items: unknown[] }>().items).toHaveLength(
      1,
    );
    expect((await oper2.get("/api/v1/recordings")).json<{ items: unknown[] }>().items).toHaveLength(
      0,
    );
    expect((await admin.get("/api/v1/recordings")).json<{ items: unknown[] }>().items).toHaveLength(
      1,
    );
    expect((await oper2.get(`/api/v1/recordings/${id}`)).statusCode).toBe(404);
    expect((await oper2.get(`/api/v1/recordings/${id}/file`)).statusCode).toBe(404);
    const file = await oper1.get(`/api/v1/recordings/${id}/file`);
    expect(file.statusCode).toBe(200);
    expect(file.headers["cache-control"]).toBe("no-store");
    expect(parseAsciicast(file.body).events[0]?.data).toBe("secret-free output");

    expect((await oper1.delete(`/api/v1/recordings/${id}`)).statusCode).toBe(403);
    expect((await admin.delete(`/api/v1/recordings/${id}`)).statusCode).toBe(204);
    expect((await admin.get(`/api/v1/recordings/${id}`)).statusCode).toBe(404);

    const audit = (await admin.get("/api/v1/audit?limit=100")).json<{
      items: { action: string }[];
    }>().items;
    expect(audit.map((a) => a.action)).toEqual(
      expect.arrayContaining(["settings.update", "recording.view", "recording.delete"]),
    );
  });

  it("reports SSH recording as unavailable without a folder", async () => {
    const clock = new FakeClock();
    const app = await testApp({ now: clock.now });
    cleanup.push(() => app.close());
    const { client: admin } = await setupAdmin(app, clock);
    const read = (await admin.get("/api/v1/settings")).json<{
      recording: { sshAvailable: boolean; hint: string };
    }>();
    expect(read.recording.sshAvailable).toBe(false);
    expect(read.recording.hint).toMatch(/PITIKA_RECORDING_DIR/);
  });
});
