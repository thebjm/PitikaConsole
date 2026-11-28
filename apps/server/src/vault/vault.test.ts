import { beforeAll, describe, expect, it } from "vitest";
import { openDatabase } from "../db/index.js";
import { FAST_KDF } from "../test/helpers.js";
import {
  DecryptError,
  deriveKey,
  newSalt,
  open,
  openString,
  seal,
  sealString,
  sodiumReady,
  wipe,
} from "./crypto.js";
import { Vault, VaultLockedError } from "./vault.js";

beforeAll(async () => {
  await sodiumReady();
});

describe("vault crypto", () => {
  it("round-trips a secret with XChaCha20-Poly1305", async () => {
    const key = await deriveKey("correct horse battery staple", newSalt(), FAST_KDF);
    expect(key.byteLength).toBe(32);
    const blob = sealString(key, "s3cret-ssh-password", "credential:1:secret");
    expect(blob.toString("utf8")).not.toContain("s3cret");
    expect(openString(key, blob, "credential:1:secret")).toBe("s3cret-ssh-password");
  });

  it("uses a fresh nonce every time", async () => {
    const key = await deriveKey("pw", newSalt(), FAST_KDF);
    const a = seal(key, Buffer.from("same"), "ctx");
    const b = seal(key, Buffer.from("same"), "ctx");
    expect(a.equals(b)).toBe(false);
  });

  it("derives a different key from a wrong password and fails to decrypt", async () => {
    const salt = newSalt();
    const right = await deriveKey("right password", salt, FAST_KDF);
    const wrong = await deriveKey("wrong password", salt, FAST_KDF);
    const blob = sealString(right, "secret", "ctx");
    expect(() => openString(wrong, blob, "ctx")).toThrow(DecryptError);
  });

  it("detects tampering with the ciphertext, the nonce or the context", async () => {
    const key = await deriveKey("pw", newSalt(), FAST_KDF);
    const blob = seal(key, Buffer.from("payload"), "credential:a:secret");

    const flippedBody = Buffer.from(blob);
    flippedBody[flippedBody.length - 1] = (flippedBody.at(-1) ?? 0) ^ 0x01;
    expect(() => open(key, flippedBody, "credential:a:secret")).toThrow(DecryptError);

    const flippedNonce = Buffer.from(blob);
    flippedNonce[0] = (flippedNonce[0] ?? 0) ^ 0x80;
    expect(() => open(key, flippedNonce, "credential:a:secret")).toThrow(DecryptError);

    // A blob copied onto another record (different associated data) does not open.
    expect(() => open(key, blob, "credential:b:secret")).toThrow(DecryptError);
    expect(() => open(key, blob.subarray(0, 10), "credential:a:secret")).toThrow(DecryptError);
  });

  it("wipes key material in place", () => {
    const key = new Uint8Array([1, 2, 3, 4]);
    wipe(key);
    expect([...key]).toEqual([0, 0, 0, 0]);
  });
});

describe("Vault", () => {
  function makeVault(
    now = () => Date.now(),
    idleTimeoutMs = 0,
    onChange?: (event: { locked: boolean; reason: string }) => void,
  ) {
    const { db, close } = openDatabase(":memory:");
    const vault = new Vault({
      db,
      kdfParams: FAST_KDF,
      idleTimeoutMs,
      now,
      ...(onChange ? { onChange } : {}),
    });
    return { vault, db, close };
  }

  it("is locked and uninitialised on a fresh database", () => {
    const { vault, close } = makeVault();
    expect(vault.isInitialized()).toBe(false);
    expect(vault.isLocked()).toBe(true);
    expect(() => vault.encrypt("x", "ctx")).toThrow(VaultLockedError);
    close();
  });

  it("initialises, stores no key, and unlocks again only with the right password", async () => {
    const { vault, db, close } = makeVault();
    await vault.initialize("Master password 123!");
    expect(vault.isLocked()).toBe(false);
    const blob = vault.encrypt("router-admin-pw", "credential:x:secret");

    const meta = db.$client.prepare("SELECT * FROM vault_meta").all() as Record<string, unknown>[];
    expect(meta).toHaveLength(1);
    const columns = Object.keys(meta[0] ?? {}).join(",");
    expect(columns).not.toMatch(/(^|,)key(,|$)/);

    vault.lock("manual");
    expect(vault.isLocked()).toBe(true);
    expect(await vault.unlock("not the password")).toBe(false);
    expect(vault.isLocked()).toBe(true);
    expect(await vault.unlock("Master password 123!")).toBe(true);
    expect(vault.decrypt(blob, "credential:x:secret")).toBe("router-admin-pw");
    close();
  });

  it("refuses to initialise twice", async () => {
    const { vault, close } = makeVault();
    await vault.initialize("Master password 123!");
    await expect(vault.initialize("Another master pw 456!")).rejects.toThrow();
    close();
  });

  it("zeroes the in-memory key on lock", async () => {
    const { vault, close } = makeVault();
    await vault.initialize("Master password 123!");
    const key = vault.keyBufferForTests();
    expect(key).not.toBeNull();
    expect(key?.some((byte) => byte !== 0)).toBe(true);
    vault.lock("manual");
    expect(key?.every((byte) => byte === 0)).toBe(true);
    expect(vault.keyBufferForTests()).toBeNull();
    close();
  });

  it("auto-locks after the idle timeout and reports it", async () => {
    let clock = 1_000_000;
    const events: string[] = [];
    const { vault: spy, close } = makeVault(
      () => clock,
      15 * 60_000,
      (event) => events.push(`${event.reason}:${String(event.locked)}`),
    );
    await spy.initialize("Master password 123!");
    clock += 14 * 60_000;
    spy.checkIdle();
    expect(spy.isLocked()).toBe(false);
    spy.encrypt("touch", "ctx"); // use resets the timer
    clock += 14 * 60_000;
    spy.checkIdle();
    expect(spy.isLocked()).toBe(false);
    clock += 2 * 60_000;
    spy.checkIdle();
    expect(spy.isLocked()).toBe(true);
    expect(events).toEqual(["setup:false", "idle:true"]);
    expect(spy.status().locked).toBe(true);
    close();
  });
});
