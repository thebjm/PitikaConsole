import { beforeAll, describe, expect, it } from "vitest";
import { openDatabase } from "../db/index.js";
import { FAST_KDF, insertTestUser } from "../test/helpers.js";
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
import { runInVaultBackground, runInVaultSession } from "./scope.js";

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

describe("Vault (per-user master passwords)", () => {
  function makeVault(
    now = () => Date.now(),
    idleTimeoutMs = 0,
    onChange?: (event: { sessionId: string; locked: boolean; reason: string }) => void,
    sessionExists?: (id: string) => boolean,
  ) {
    const { db, close } = openDatabase(":memory:");
    for (const id of ["alice", "bob", "carol"]) insertTestUser(db, id);
    const vault = new Vault({
      db,
      kdfParams: FAST_KDF,
      idleTimeoutMs,
      now,
      ...(onChange ? { onChange } : {}),
      ...(sessionExists ? { sessionExists } : {}),
    });
    return { vault, db, close };
  }
  const MP = "Master password 123!";

  it("is locked and uninitialised on a fresh database", () => {
    const { vault, close } = makeVault();
    expect(vault.isInitialized()).toBe(false);
    expect(vault.isLocked()).toBe(true);
    expect(() => vault.encrypt("x", "ctx")).toThrow(VaultLockedError);
    close();
  });

  it("initialises with a random data key, stores no key in clear, and unlocks per session", async () => {
    const { vault, db, close } = makeVault();
    await vault.initialize("alice", "s1", MP);
    expect(vault.isLocked("s1")).toBe(false);
    expect(vault.isLocked("s2")).toBe(true);
    const blob = runInVaultSession("s1", () => vault.encrypt("router-admin-pw", "cred:x"));
    // Another session (or no scope) cannot use alice's unlocked key.
    expect(() => runInVaultSession("s2", () => vault.decrypt(blob, "cred:x"))).toThrow(
      VaultLockedError,
    );
    expect(() => vault.decrypt(blob, "cred:x")).toThrow(VaultLockedError);

    const meta = db.$client.prepare("SELECT * FROM vault_meta").get() as Record<string, unknown>;
    expect(meta.version).toBe(2);
    expect(meta.kdf_algorithm).toBe("random-dek-v2");
    const keys = db.$client.prepare("SELECT * FROM vault_user_keys").all();
    expect(keys).toHaveLength(1);

    expect(await vault.unlock("s2", "alice", "not the password", false)).toEqual({
      ok: false,
      reason: "invalid",
    });
    expect(await vault.unlock("s2", "alice", MP, false)).toMatchObject({ ok: true });
    expect(runInVaultSession("s2", () => vault.decrypt(blob, "cred:x"))).toBe("router-admin-pw");
    // Locking one session leaves the other unlocked.
    vault.lockSession("s1");
    expect(vault.isLocked("s1")).toBe(true);
    expect(vault.isLocked("s2")).toBe(false);
    close();
  });

  it("refuses to initialise twice", async () => {
    const { vault, close } = makeVault();
    await vault.initialize("alice", "s1", MP);
    await expect(vault.initialize("bob", "s2", "Another master pw 456!")).rejects.toThrow();
    close();
  });

  it("changing a master password re-seals only that user's copy", async () => {
    const { vault, db, close } = makeVault();
    await vault.initialize("alice", "s1", MP);
    const blob = runInVaultSession("s1", () => vault.encrypt("secret", "c"));
    const temp = (await vault.grantAccess("s1", "bob", "alice")) ?? "";
    const before = db.$client
      .prepare("SELECT user_id, wrapped_key FROM vault_user_keys ORDER BY user_id")
      .all() as { user_id: string; wrapped_key: Buffer }[];
    expect(await vault.changeMasterPassword("alice", "wrong", "New master pw 789!")).toBe(false);
    expect(await vault.changeMasterPassword("alice", MP, "New master pw 789!")).toBe(true);
    const after = db.$client
      .prepare("SELECT user_id, wrapped_key FROM vault_user_keys ORDER BY user_id")
      .all() as { user_id: string; wrapped_key: Buffer }[];
    expect(after[0]?.wrapped_key.equals(before[0]?.wrapped_key ?? Buffer.alloc(0))).toBe(false);
    expect(after[1]?.wrapped_key.equals(before[1]?.wrapped_key ?? Buffer.alloc(0))).toBe(true);
    // Old password no longer works; new one and bob's temporary one both open the same data.
    expect((await vault.unlock("s3", "alice", MP, false)).ok).toBe(false);
    expect((await vault.unlock("s3", "alice", "New master pw 789!", false)).ok).toBe(true);
    expect(await vault.unlock("s4", "bob", temp, false)).toEqual({
      ok: true,
      mustChange: true,
      claimedLegacy: false,
      claimedGrant: false,
      createdPersonal: true,
    });
    expect(runInVaultSession("s4", () => vault.decrypt(blob, "c"))).toBe("secret");
    close();
  });

  it("grants with a temporary password that must be changed, re-grants as pending and revokes", async () => {
    const { vault, close } = makeVault();
    await vault.initialize("alice", "s1", MP);
    expect(vault.accessState("bob")).toBe("none");
    expect((await vault.unlock("s2", "bob", MP, true)).ok).toBe(false);
    await expect(vault.grantAccess("nope", "bob", "alice")).rejects.toThrow(VaultLockedError);
    const temp = (await vault.grantAccess("s1", "bob", "alice")) ?? "";
    expect(temp).toMatch(/^[A-Za-z0-9-]{20,}$/);
    expect(vault.accessState("bob")).toBe("must_change");
    // First unlock creates bob's personal vault with the same (temporary) password.
    expect(await vault.unlock("s2", "bob", temp, false)).toMatchObject({
      ok: true,
      mustChange: true,
      createdPersonal: true,
    });
    expect(vault.personalState("bob")).toBe("must_change");
    await vault.setOwnMasterPassword("s2", "bob", "Bob's own master 42!");
    expect(vault.accessState("bob")).toBe("active");
    expect(vault.personalState("bob")).toBe("active");
    // Granting again: bob has a personal vault, so the key is sealed to it (no new password).
    expect(await vault.grantAccess("s1", "bob", "alice")).toBeNull();
    expect(vault.accessState("bob")).toBe("pending");
    expect(vault.isLocked("s2")).toBe(true);
    expect(await vault.unlock("s2", "bob", "Bob's own master 42!", false)).toMatchObject({
      ok: true,
      claimedGrant: true,
    });
    expect(vault.accessState("bob")).toBe("active");
    expect(vault.revokeAccess("bob")).toBe(true);
    expect(vault.isLocked("s2")).toBe(true);
    expect(vault.accessState("bob")).toBe("none");
    // Bob still has his personal vault: it unlocks, the shared vault stays locked.
    expect((await vault.unlock("s2", "bob", "Bob's own master 42!", false)).ok).toBe(true);
    expect(vault.isLocked("s2")).toBe(true);
    expect(vault.isPersonalUnlocked("s2")).toBe(true);
    close();
  });

  it("zeroes the in-memory key on lock", async () => {
    const { vault, close } = makeVault();
    await vault.initialize("alice", "s1", MP);
    const key = vault.keyBufferForTests("s1");
    expect(key?.some((byte) => byte !== 0)).toBe(true);
    vault.lock("manual");
    expect(key?.every((byte) => byte === 0)).toBe(true);
    expect(vault.keyBufferForTests("s1")).toBeNull();
    close();
  });

  it("auto-locks each session after its own idle time and reports it", async () => {
    let clock = 1_000_000;
    const events: string[] = [];
    const { vault, close } = makeVault(
      () => clock,
      15 * 60_000,
      (event) => events.push(`${event.sessionId}:${event.reason}:${String(event.locked)}`),
    );
    await vault.initialize("alice", "s1", MP);
    clock += 10 * 60_000;
    await vault.unlock("s2", "alice", MP, false);
    clock += 6 * 60_000;
    vault.checkIdle();
    expect(vault.isLocked("s1")).toBe(true);
    expect(vault.isLocked("s2")).toBe(false);
    runInVaultSession("s2", () => vault.encrypt("touch", "ctx")); // use resets the timer
    clock += 14 * 60_000;
    vault.checkIdle();
    expect(vault.isLocked("s2")).toBe(false);
    clock += 2 * 60_000;
    vault.checkIdle();
    expect(vault.isLocked("s2")).toBe(true);
    expect(events).toEqual(["s1:setup:false", "s2:unlock:false", "s1:idle:true", "s2:idle:true"]);
    expect(vault.status("s2", "alice")).toMatchObject({ locked: true, access: "active" });
    close();
  });

  it("drops keys of signed-out sessions and carries keys across session rotation", async () => {
    const live = new Set(["s1"]);
    const { vault, close } = makeVault(Date.now, 0, undefined, (id) => live.has(id));
    await vault.initialize("alice", "s1", MP);
    vault.renameSession("s1", "s1b");
    live.add("s1b");
    expect(vault.isLocked("s1")).toBe(true);
    expect(vault.isLocked("s1b")).toBe(false);
    live.delete("s1b");
    expect(vault.isLocked("s1b")).toBe(true);
    expect(vault.unlockedSessionCount()).toBe(0);
    close();
  });

  it("background jobs may use any unlocked key, and fail closed when none is", async () => {
    const { vault, close } = makeVault();
    await vault.initialize("alice", "s1", MP);
    const blob = runInVaultSession("s1", () => vault.encrypt("smb-pw", "t"));
    expect(runInVaultBackground(() => vault.decrypt(blob, "t"))).toBe("smb-pw");
    vault.lock();
    expect(() => runInVaultBackground(() => vault.decrypt(blob, "t"))).toThrow(VaultLockedError);
    close();
  });

  it("upgrades a shared-password (v1) vault: admins claim their own copy until it is retired", async () => {
    const { vault, db, close } = makeVault();
    // A pre-upgrade vault: data key derived from one shared master password.
    const salt = newSalt();
    const dek = await deriveKey("Old shared master 1!", salt, FAST_KDF);
    const verifier = sealString(dek, "pitikaconsole-vault-verifier-v1", "vault:verifier");
    const secret = sealString(dek, "legacy-secret", "cred:legacy");
    db.$client
      .prepare(
        "INSERT INTO vault_meta (id, kdf_algorithm, kdf_salt, kdf_memory_kib, kdf_iterations, kdf_parallelism, verifier, created_at) VALUES (1, 'argon2id', ?, ?, ?, ?, ?, ?)",
      )
      .run(
        salt,
        FAST_KDF.memoryKib,
        FAST_KDF.iterations,
        FAST_KDF.parallelism,
        verifier,
        new Date(0).toISOString(),
      );
    expect(vault.legacySharedPasswordOpen()).toBe(true);
    expect(() => vault.retireLegacySharedPassword()).toThrow();
    // Not allowed for this caller (allowLegacy false), wrong password, then a claim.
    expect(await vault.unlock("s1", "alice", "Old shared master 1!", false)).toEqual({
      ok: false,
      reason: "no_access",
    });
    expect((await vault.unlock("s1", "alice", "wrong", true)).ok).toBe(false);
    expect(await vault.unlock("s1", "alice", "Old shared master 1!", true)).toEqual({
      ok: true,
      mustChange: false,
      claimedLegacy: true,
      claimedGrant: false,
      createdPersonal: true,
    });
    expect(runInVaultSession("s1", () => vault.decrypt(secret, "cred:legacy"))).toBe(
      "legacy-secret",
    );
    expect(vault.accessState("alice")).toBe("active");
    // alice changes hers; the shared one still works for bob until retired.
    expect(
      await vault.changeMasterPassword("alice", "Old shared master 1!", "Alice own MP 9!"),
    ).toBe(true);
    expect((await vault.unlock("s2", "bob", "Old shared master 1!", true)).ok).toBe(true);
    expect(vault.retireLegacySharedPassword()).toBe(true);
    expect(vault.legacySharedPasswordOpen()).toBe(false);
    expect((await vault.unlock("s3", "carol", "Old shared master 1!", true)).ok).toBe(false);
    expect((await vault.unlock("s3", "alice", "Alice own MP 9!", false)).ok).toBe(true);
    close();
  });
});
