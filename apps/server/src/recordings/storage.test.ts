import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_APP_SETTINGS,
  RecordingStorageSchema,
  normalizeLocalStoragePath,
  normalizeRemoteStoragePath,
  normalizeSmbFolder,
  parseAsciicast,
} from "@pitikaconsole/shared";
import type { AppSettings, RecordingStorage } from "@pitikaconsole/shared";
import type { AuditEvent } from "../audit/audit-log.js";
import { openDatabase } from "../db/index.js";
import { FakeClock, login, setupAdmin, testApp } from "../test/helpers.js";
import type { TestClient } from "../test/helpers.js";
import { startFakeSmbclient } from "../test/fake-smbclient.js";
import { startTestSshServer } from "../test/ssh-server.js";
import { MAX_TRANSFER_ATTEMPTS, RecordingService } from "./service.js";
import type { RecordingStartInput } from "./service.js";
import { SmbClientDetector, SmbStorage, parseSmbLs, smbQuote } from "./smb.js";
import { LocalFolderStorage, StorageError, browseLocal } from "./storage.js";
import type { StorageAdapter } from "./storage.js";

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pitika-store-"));
  cleanup.push(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

const isRoot = process.getuid?.() === 0;
const NAME = "0193a0b2-1c2d-7e4f-8a9b-0c1d2e3f4a5b.cast";

describe("storage path rules", () => {
  it("accepts only clean absolute local folders", () => {
    expect(normalizeLocalStoragePath("/srv//rec/")).toBe("/srv/rec");
    expect(normalizeLocalStoragePath("/")).toBe("/");
    for (const bad of ["rec", "/srv/../etc", "/srv/./x", '/a"b', "/a;b", "/a\nb", ""]) {
      expect(normalizeLocalStoragePath(bad)).toBeNull();
    }
  });

  it("accepts absolute or home-relative SFTP folders", () => {
    expect(normalizeRemoteStoragePath("recordings/pitika/")).toBe("recordings/pitika");
    expect(normalizeRemoteStoragePath("/srv/rec")).toBe("/srv/rec");
    for (const bad of ["../x", "a/../../b", '"x"', "a;rm", ""]) {
      expect(normalizeRemoteStoragePath(bad)).toBeNull();
    }
  });

  it("accepts SMB folders with / or \\ and refuses unsafe names", () => {
    expect(normalizeSmbFolder("Recordings\\Pitika")).toBe("Recordings/Pitika");
    expect(normalizeSmbFolder("")).toBe("");
    for (const bad of ["a/..", 'a"b', "a;b", "a:b", "a*", "trail. ", "x/y."]) {
      expect(normalizeSmbFolder(bad)).toBeNull();
    }
    const parsed = RecordingStorageSchema.safeParse({
      type: "smb",
      host: "nas.local",
      share: "rec",
      folder: "Pitika",
      credentialId: "0193a0b2-1c2d-7e4f-8a9b-0c1d2e3f4a5b",
    });
    expect(parsed.success && parsed.data).toMatchObject({ port: 445, encrypt: true, domain: "" });
    for (const host of ["\\\\nas", "nas/share", "nas:445", "a b"]) {
      expect(
        RecordingStorageSchema.safeParse({
          type: "smb",
          host,
          share: "rec",
          folder: "",
          credentialId: "0193a0b2-1c2d-7e4f-8a9b-0c1d2e3f4a5b",
        }).success,
      ).toBe(false);
    }
  });

  it("quotes smbclient arguments and refuses breakouts", () => {
    expect(smbQuote("a\\b c")).toBe('"a\\b c"');
    expect(() => smbQuote('a"; del *')).toThrow(StorageError);
    expect(() => smbQuote("a\nb")).toThrow(StorageError);
  });

  it("parses smbclient listings and free space", () => {
    const out = [
      "  Pitika                              D        0  Sun Nov 29 10:00:00 2026",
      "  a.cast                              A     1234  Mon Dec  1 09:05:07 2026",
      "",
      "\t\t1000 blocks of size 4096. 500 blocks available",
    ].join("\n");
    expect(parseSmbLs(out)).toEqual({
      entries: [
        { name: "Pitika", attributes: "D", size: 0 },
        { name: "a.cast", attributes: "A", size: 1234 },
      ],
      freeBytes: 500 * 4096,
    });
  });
});

describe("local folder storage", () => {
  it("checks, creates (0700), stores, reads and removes", async () => {
    const base = tempDir();
    const store = new LocalFolderStorage(join(base, "rec", "pitika"));
    const missing = await store.check();
    expect(missing).toMatchObject({ ok: false, exists: false, code: "not_found" });
    await store.mkdir();
    expect((await import("node:fs")).statSync(join(base, "rec", "pitika")).mode & 0o777).toBe(
      0o700,
    );
    const ready = await store.check();
    expect(ready).toMatchObject({ ok: true, exists: true, writable: true });
    expect(ready.freeBytes).toBeGreaterThan(0);

    const staged = join(base, NAME);
    writeFileSync(staged, "hello");
    expect(await store.put(staged, NAME)).toBe(5);
    expect(existsSync(staged)).toBe(false);
    const file = await store.open(NAME);
    expect(file.size).toBe(5);
    expect(await text(file.stream)).toBe("hello");
    await store.remove(NAME);
    await store.remove(NAME); // already gone is fine
    await expect(store.open(NAME)).rejects.toMatchObject({ code: "not_found" });
    await expect(store.put(staged, "../../etc/passwd")).rejects.toThrow(StorageError);
  });

  it("reports a file in the way and permission problems in plain words", async () => {
    const base = tempDir();
    writeFileSync(join(base, "file"), "x");
    expect(await new LocalFolderStorage(join(base, "file")).check()).toMatchObject({
      code: "not_a_folder",
    });
    if (isRoot) return; // root can write anywhere; the permission branch needs a normal user
    const locked = join(base, "locked");
    mkdirSync(locked, { mode: 0o500 });
    const result = await new LocalFolderStorage(locked).check();
    expect(result).toMatchObject({ ok: false, exists: true, code: "permission" });
    expect(result.message).toMatch(/PitikaConsole runs as/);
    chmodSync(locked, 0o700);
  });

  it("browses folders only (symlinked folders too), never files", async () => {
    const base = tempDir();
    mkdirSync(join(base, "b-dir"));
    mkdirSync(join(base, "a-dir"));
    mkdirSync(join(base, ".hidden"));
    writeFileSync(join(base, "file.txt"), "x");
    symlinkSync(join(base, "a-dir"), join(base, "link-dir"));
    const result = await browseLocal(base, "/");
    expect(result.entries.map((e) => e.name)).toEqual(["a-dir", "b-dir", "link-dir"]);
    expect(result.parent).toBe(join(base, ".."));
    expect(result.path).toBe(base);
    await expect(browseLocal("relative/path", "/")).rejects.toMatchObject({
      code: "config_invalid",
    });
    await expect(browseLocal(join(base, "nope"), "/")).rejects.toMatchObject({ code: "not_found" });
  });
});

describe("SMB storage through smbclient (fake smbclient)", () => {
  function smb(
    overrides: { encrypt?: boolean; password?: string; folder?: string } = {},
    config = {},
  ) {
    const fake = startFakeSmbclient(config);
    cleanup.push(() => {
      fake.close();
    });
    const store = new SmbStorage({
      host: "nas.local",
      port: 445,
      share: "rec",
      folder: overrides.folder ?? "Recordings/Pitika",
      domain: "WORKGROUP",
      encrypt: overrides.encrypt ?? true,
      binary: fake.binary,
      timeoutMs: 20_000,
      detector: new SmbClientDetector(fake.binary),
      login: () => ({ username: "rec-user", password: overrides.password ?? "smb-secret-pass" }),
    });
    return { fake, store };
  }

  it("creates the folder, stores, plays back and deletes, never passing the password as an argument", async () => {
    const { fake, store } = smb();
    expect(store.label).toBe("\\\\nas.local\\rec\\Recordings\\Pitika");
    expect(await store.check()).toMatchObject({ ok: false, code: "not_found" });
    await store.mkdir();
    const ready = await store.check();
    expect(ready).toMatchObject({ ok: true, exists: true, writable: true, freeBytes: 500 * 4096 });

    const local = join(tempDir(), NAME);
    writeFileSync(local, "smb recording");
    expect(await store.put(local, NAME)).toBe(13);
    expect(readFileSync(join(fake.root, "rec", "Recordings", "Pitika", NAME), "utf8")).toBe(
      "smb recording",
    );
    const file = await store.open(NAME);
    expect(file.size).toBe(13);
    expect(await text(file.stream)).toBe("smb recording");
    await store.remove(NAME);
    await store.remove(NAME);
    expect(existsSync(join(fake.root, "rec", "Recordings", "Pitika", NAME))).toBe(false);

    const calls = fake.calls();
    expect(calls.length).toBeGreaterThan(5);
    for (const call of calls) {
      expect(call.args.join(" ")).not.toContain("smb-secret-pass");
      expect(call.args).toContain("--client-protection=encrypt");
      expect(call.args).toEqual(expect.arrayContaining(["-m", "SMB3", "-p", "445"]));
      expect(call.authMode).toBe(0o600);
      expect(call.dirMode).toBe(0o700);
      expect(call).toMatchObject({
        username: "rec-user",
        domain: "WORKGROUP",
        authHasPassword: true,
      });
      // The auth file (and its private folder) is gone once smbclient has finished.
      expect(existsSync(call.authFile)).toBe(false);
    }
  });

  it("explains a wrong password, a missing share, missing encryption and a missing smbclient", async () => {
    expect(await smb({ password: "nope" }).store.check()).toMatchObject({ code: "auth_failed" });
    const noEnc = smb({}, { supportsEncryption: false });
    const enc = await noEnc.store.check();
    expect(enc.code).toBe("encryption");
    expect(enc.message).toMatch(/Require SMB3 encryption/);
    // Turning encryption off works with that old NAS, and older smbclient gets -e instead.
    const old = smb({ encrypt: false, folder: "" }, { supportsEncryption: false });
    expect(await old.store.check()).toMatchObject({ ok: true });
    expect(old.fake.calls().every((c) => !c.args.includes("--client-protection=encrypt"))).toBe(
      true,
    );
    const legacy = smb({ folder: "" }, { helpHasProtection: false });
    expect(await legacy.store.check()).toMatchObject({ ok: true });
    expect(legacy.fake.calls()[0]?.args).toContain("-e");

    const missing = new SmbStorage({
      host: "nas",
      port: 445,
      share: "rec",
      folder: "",
      domain: "",
      encrypt: true,
      binary: "/nonexistent/smbclient",
      timeoutMs: 5000,
      detector: new SmbClientDetector("/nonexistent/smbclient"),
      login: () => ({ username: "u", password: "p" }),
    });
    const result = await missing.check();
    expect(result.code).toBe("smb_missing");
    expect(result.message).toMatch(/sudo apt install smbclient/);
  });

  it("refuses line breaks in the login instead of writing them to the auth file", async () => {
    const { store } = smb({ password: "a\nusername = evil" });
    expect(await store.check()).toMatchObject({ code: "config_invalid" });
  });
});

describe("moving recordings to the storage target", () => {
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

  function service(storage: RecordingStorage, adapter?: (s: RecordingStorage) => StorageAdapter) {
    const { db, close } = openDatabase(":memory:");
    cleanup.push(close);
    const settings: AppSettings = structuredClone(DEFAULT_APP_SETTINGS);
    settings.recordings.storage = storage;
    const audit: AuditEvent[] = [];
    const clock = new FakeClock();
    const staging = tempDir();
    const svc = new RecordingService({
      db,
      settings: () => settings,
      recordingDir: staging,
      engineDir: null,
      localDir: null,
      maxBytes: 1_000_000,
      maxTotalBytes: 1_000_000_000,
      audit: (event) => audit.push(event),
      remoteSettleMs: 0,
      storageFor: (s) =>
        adapter?.(s) ?? new LocalFolderStorage(s.type === "local" ? s.path : "/nonexistent"),
      now: clock.now,
    });
    cleanup.push(() => {
      svc.stop();
    });
    const record = (text: string) => {
      const recorder = svc.startSsh(input, { cols: 80, rows: 24, term: "xterm" });
      if (recorder === null) throw new Error("no recorder");
      recorder.output(Buffer.from(text));
      recorder.close();
      return recorder.id;
    };
    return { svc, audit, clock, staging, record, settings };
  }

  it("moves a finished recording to a local folder, plays it from there and deletes it there", async () => {
    const target = tempDir();
    const { svc, staging, record } = service({ type: "local", path: target });
    const id = record("stored elsewhere");
    await svc.idle();
    const row = svc.getRow(id);
    expect(row).toMatchObject({ transfer: "stored", storageLabel: `Folder ${target}` });
    expect(existsSync(join(staging, row.fileName))).toBe(false);
    expect(existsSync(join(target, row.fileName))).toBe(true);
    expect(svc.pathOf(row)).toBe(join(target, row.fileName));
    const file = await svc.openFile(row);
    expect(parseAsciicast(await text(file.stream)).events[0]?.data).toBe("stored elsewhere");
    expect(svc.get(id)).toMatchObject({
      storageType: "local",
      transfer: "stored",
      transferError: null,
    });
    await svc.delete(id);
    expect(existsSync(join(target, row.fileName))).toBe(false);
  });

  it("keeps the file in staging while the target is unreachable, retries with backoff, then fails (audited) and can be retried", async () => {
    const target = join(tempDir(), "not-created-yet");
    const { svc, audit, clock, staging, record } = service({ type: "local", path: target });
    const id = record("waiting");
    await svc.idle();
    let row = svc.getRow(id);
    expect(row.transfer).toBe("pending");
    expect(row.transferAttempts).toBe(1);
    expect(row.transferError).toMatch(/does not exist/);
    expect(existsSync(join(staging, row.fileName))).toBe(true);
    // Playback still works from staging.
    expect(parseAsciicast(await text((await svc.openFile(row)).stream)).events[0]?.data).toBe(
      "waiting",
    );
    expect(svc.transferCounts()).toEqual({ pending: 1, failed: 0 });

    // Not due yet: nothing happens.
    svc.kick();
    await svc.idle();
    expect(svc.getRow(id).transferAttempts).toBe(1);
    for (let i = 1; i < MAX_TRANSFER_ATTEMPTS; i += 1) {
      clock.advance(2 * 60 * 60_000);
      svc.kick();
      await svc.idle();
    }
    row = svc.getRow(id);
    expect(row).toMatchObject({ transfer: "failed", transferAttempts: MAX_TRANSFER_ATTEMPTS });
    expect(audit.filter((a) => a.action === "recording.transfer")).toHaveLength(1);
    expect(svc.transferCounts()).toEqual({ pending: 0, failed: 1 });

    // The admin fixes the folder and retries.
    mkdirSync(target);
    svc.retry(id);
    await svc.idle();
    expect(svc.getRow(id).transfer).toBe("stored");
    expect(() => svc.retry(id)).toThrow(/already stored/);
  });

  it("waits for the vault without using up tries", async () => {
    const { svc, record } = service({ type: "local", path: "/x" }, () => ({
      type: "smb",
      label: "\\\\nas\\rec",
      check: () => Promise.reject(new Error("unused")),
      mkdir: () => Promise.reject(new Error("unused")),
      put: () => Promise.reject(new StorageError("vault_locked", "The vault is locked")),
      open: () => Promise.reject(new StorageError("not_found", "x")),
      remove: () => Promise.resolve(),
    }));
    const id = record("x");
    await svc.idle();
    expect(svc.getRow(id)).toMatchObject({ transfer: "pending", transferAttempts: 0 });
  });

  it("new recordings follow a changed target; old ones keep theirs", async () => {
    const a = tempDir();
    const b = tempDir();
    const { svc, record, settings } = service({ type: "local", path: a });
    const first = record("one");
    await svc.idle();
    settings.recordings.storage = { type: "local", path: b };
    const second = record("two");
    await svc.idle();
    expect(svc.get(first).storageLabel).toBe(`Folder ${a}`);
    expect(svc.get(second).storageLabel).toBe(`Folder ${b}`);
    expect(await text((await svc.openFile(svc.getRow(first))).stream)).toContain("one");
  });
});

describe("recording storage API", () => {
  async function harness() {
    const clock = new FakeClock();
    const fake = startFakeSmbclient();
    cleanup.push(() => {
      fake.close();
    });
    const staging = tempDir();
    const app = await testApp({
      now: clock.now,
      env: { PITIKA_RECORDING_DIR: staging, PITIKA_SMBCLIENT_PATH: fake.binary },
    });
    cleanup.push(() => app.close());
    const { client: admin } = await setupAdmin(app, clock);
    await admin.post("/api/v1/users", {
      username: "oper1",
      password: "Strong-Password-For-Tests-42",
      role: "operator",
    });
    const operator = await login(app, "oper1", "Strong-Password-For-Tests-42", clock);
    return { app, clock, admin, operator, fake, staging };
  }

  async function credential(client: TestClient, username: string, secret: string): Promise<string> {
    const response = await client.post("/api/v1/credentials", {
      label: `cred-${username}`,
      username,
      secretType: "password",
      secret,
    });
    expect(response.statusCode, response.body).toBe(201);
    return response.json<{ id: string }>().id;
  }

  it("is admin-only, creates and browses local folders, and reports smbclient availability", async () => {
    const { admin, operator, staging } = await harness();
    const target = { type: "local", path: join(staging, "..", "elsewhere-" + String(Date.now())) };
    expect((await operator.post("/api/v1/recording-storage/check", { target })).statusCode).toBe(
      403,
    );
    expect((await operator.post("/api/v1/recording-storage/browse", {})).statusCode).toBe(403);
    expect(
      (
        await admin.post("/api/v1/recording-storage/check", {
          target: { type: "local", path: "x/../y" },
        })
      ).statusCode,
    ).toBe(400);
    const path = normalizeLocalStoragePath(target.path) ?? "";
    cleanup.push(() => {
      rmSync(path, { recursive: true, force: true });
    });
    const before = (await admin.post("/api/v1/recording-storage/check", { target })).json<{
      ok: boolean;
      code: string;
    }>();
    expect(before).toMatchObject({ ok: false, code: "not_found" });
    const made = await admin.post("/api/v1/recording-storage/mkdir", { target });
    expect(made.json()).toMatchObject({ ok: true, writable: true, location: `Folder ${path}` });
    const browse = await admin.post("/api/v1/recording-storage/browse", { path: join(path, "..") });
    expect(browse.json<{ entries: { path: string }[] }>().entries.map((e) => e.path)).toContain(
      path,
    );

    const settings = await admin.get("/api/v1/settings");
    expect(settings.json()).toMatchObject({
      recording: {
        smbAvailable: true,
        stagingDir: staging,
        pendingTransfers: 0,
        failedTransfers: 0,
      },
    });
    const saved = await admin.put("/api/v1/settings", {
      recordings: { storage: target, maxRecordingMb: 50 },
    });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json()).toMatchObject({
      settings: { recordings: { storage: { type: "local", path }, maxRecordingMb: 50 } },
      recording: { maxRecordingMb: 50, defaultMaxRecordingMb: 100 },
    });
    const audit = (await admin.get("/api/v1/audit?limit=50")).json<{
      items: { action: string; detail: Record<string, unknown> }[];
    }>().items;
    expect(audit.map((a) => a.action)).toEqual(
      expect.arrayContaining(["recording.storage.mkdir", "settings.update"]),
    );
  });

  it("stores recordings on an SMB share (fake smbclient) and validates the credential", async () => {
    const { app, admin, fake } = await harness();
    const keyCred = await admin.post("/api/v1/credentials", {
      label: "key",
      username: "x",
      secretType: "token",
      secret: "t0ken",
    });
    const smbTarget = (credentialId: string) => ({
      type: "smb",
      host: "nas.local",
      share: "rec",
      folder: "Pitika",
      credentialId,
    });
    expect(
      (
        await admin.put("/api/v1/settings", {
          recordings: { storage: smbTarget(keyCred.json<{ id: string }>().id) },
        })
      ).statusCode,
    ).toBe(400);
    const credentialId = await credential(admin, "rec-user", "smb-secret-pass");
    const target = smbTarget(credentialId);
    expect((await admin.post("/api/v1/recording-storage/check", { target })).json()).toMatchObject({
      code: "not_found",
    });
    expect((await admin.post("/api/v1/recording-storage/mkdir", { target })).json()).toMatchObject({
      ok: true,
    });
    expect(
      (await admin.put("/api/v1/settings", { recordings: { storage: target } })).statusCode,
    ).toBe(200);

    const users = (await admin.get("/api/v1/users")).json<{ items: { id: string }[] }>().items;
    const recorder = app.ctx.recordings.startSsh(
      {
        sessionId: "0193a0b2-1c2d-7e4f-8a9b-0c1d2e3f4a5b",
        protocol: "ssh",
        userId: users[0]?.id ?? "",
        username: "admin",
        deviceId: "0193a0b2-1c2d-7e4f-8a9b-0c1d2e3f4a5d",
        deviceName: "box",
        connectionId: "0193a0b2-1c2d-7e4f-8a9b-0c1d2e3f4a5e",
        host: "127.0.0.1",
      },
      { cols: 80, rows: 24, term: "xterm" },
    );
    recorder?.output(Buffer.from("on the nas"));
    recorder?.close();
    await app.ctx.recordings.idle();
    const id = recorder?.id ?? "";
    const listed = (await admin.get(`/api/v1/recordings/${id}`)).json<unknown>();
    expect(listed).toMatchObject({
      storageType: "smb",
      transfer: "stored",
      storageLabel: "\\\\nas.local\\rec\\Pitika",
    });
    expect(existsSync(join(fake.root, "rec", "Pitika", `${id}.cast`))).toBe(true);
    const file = await admin.get(`/api/v1/recordings/${id}/file`);
    expect(file.statusCode).toBe(200);
    expect(parseAsciicast(file.body).events[0]?.data).toBe("on the nas");
    expect((await admin.delete(`/api/v1/recordings/${id}`)).statusCode).toBe(204);
    expect(existsSync(join(fake.root, "rec", "Pitika", `${id}.cast`))).toBe(false);
    for (const call of fake.calls()) expect(call.args.join(" ")).not.toContain("smb-secret-pass");
  });

  it("uses an SFTP server from the inventory after the admin trusts its host key", async () => {
    const { app, admin, operator } = await harness();
    const server = await startTestSshServer([{ username: "rec", password: "sftp-pass-123" }]);
    cleanup.push(() => server.close());
    const credentialId = await credential(admin, "rec", "sftp-pass-123");
    const device = await admin.post("/api/v1/devices", {
      name: "backup-box",
      host: "127.0.0.1",
      osType: "linux",
      connections: [{ protocol: "ssh", port: server.port, credentialId, options: {} }],
    });
    expect(device.statusCode, device.body).toBe(201);
    const connectionId = device.json<{ connections: { id: string }[] }>().connections[0]?.id ?? "";
    // The test server resolves relative paths from "/", so use the absolute home path here.
    const target = { type: "sftp", connectionId, path: "/home/rec/pitika/recordings" };

    const first = (await admin.post("/api/v1/recording-storage/check", { target })).json<{
      code: string;
      hostKey: { fingerprint: string; port: number };
    }>();
    expect(first.code).toBe("hostkey_unknown");
    expect(first.hostKey.port).toBe(server.port);
    expect(
      (
        await operator.post("/api/v1/recording-storage/trust-host-key", {
          connectionId,
          fingerprint: first.hostKey.fingerprint,
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await admin.post("/api/v1/recording-storage/trust-host-key", {
          connectionId,
          fingerprint: "SHA256:not-the-right-fingerprint-at-all",
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await admin.post("/api/v1/recording-storage/trust-host-key", {
          connectionId,
          fingerprint: first.hostKey.fingerprint,
        })
      ).statusCode,
    ).toBe(200);
    expect((await admin.post("/api/v1/recording-storage/check", { target })).json()).toMatchObject({
      ok: false,
      code: "not_found",
    });
    expect((await admin.post("/api/v1/recording-storage/mkdir", { target })).json()).toMatchObject({
      ok: true,
      writable: true,
    });
    expect(
      (await admin.put("/api/v1/settings", { recordings: { storage: target } })).statusCode,
    ).toBe(200);

    const users = (await admin.get("/api/v1/users")).json<{ items: { id: string }[] }>().items;
    const recorder = app.ctx.recordings.startSsh(
      {
        sessionId: "0193a0b2-1c2d-7e4f-8a9b-0c1d2e3f4a5b",
        protocol: "ssh",
        userId: users[0]?.id ?? "",
        username: "admin",
        deviceId: "0193a0b2-1c2d-7e4f-8a9b-0c1d2e3f4a5d",
        deviceName: "box",
        connectionId,
        host: "127.0.0.1",
      },
      { cols: 80, rows: 24, term: "xterm" },
    );
    recorder?.output(Buffer.from("over sftp"));
    recorder?.close();
    await app.ctx.recordings.idle();
    const id = recorder?.id ?? "";
    expect((await admin.get(`/api/v1/recordings/${id}`)).json()).toMatchObject({
      storageType: "sftp",
      transfer: "stored",
    });
    const remote = join(server.root, "home", "rec", "pitika", "recordings", `${id}.cast`);
    expect(existsSync(remote)).toBe(true);
    const file = await admin.get(`/api/v1/recordings/${id}/file`);
    expect(parseAsciicast(file.body).events[0]?.data).toBe("over sftp");
    expect((await admin.delete(`/api/v1/recordings/${id}`)).statusCode).toBe(204);
    expect(existsSync(remote)).toBe(false);
    const audit = (await admin.get("/api/v1/audit?limit=100")).json<{
      items: { action: string }[];
    }>().items;
    expect(audit.map((a) => a.action)).toEqual(
      expect.arrayContaining(["hostkey.trust", "recording.storage.trust"]),
    );
  });
});
