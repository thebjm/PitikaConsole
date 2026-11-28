import { describe, expect, it } from "vitest";
import { openDatabase } from "../db/index.js";
import { FAST_HASH } from "../test/helpers.js";
import { AuthKey } from "./auth-key.js";
import { PasswordHasher } from "./password.js";
import { AuthService, DEFAULT_AUTH_POLICY } from "./service.js";
import {
  base32Decode,
  base32Encode,
  generateTotpSecret,
  hotp,
  otpauthUri,
  totpCode,
  totpStep,
  verifyTotp,
} from "./totp.js";

// RFC 6238 appendix B, SHA-1 seed "12345678901234567890" (6-digit truncation of the 8-digit vectors).
const RFC_SECRET = base32Encode(Buffer.from("12345678901234567890", "ascii"));

describe("TOTP (RFC 6238)", () => {
  it("encodes base32 both ways", () => {
    expect(RFC_SECRET).toBe("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
    expect(base32Decode(RFC_SECRET).toString("ascii")).toBe("12345678901234567890");
    expect(base32Decode("gezd gnbv").toString("ascii")).toBe("12345");
  });

  it("matches the RFC 4226 HOTP vectors", () => {
    const secret = Buffer.from("12345678901234567890", "ascii");
    expect(hotp(secret, 0)).toBe("755224");
    expect(hotp(secret, 9)).toBe("520489");
  });

  it.each([
    [59, "287082"],
    [1111111109, "081804"],
    [1234567890, "005924"],
    [2000000000, "279037"],
  ])("at T=%i produces %s", (seconds, expected) => {
    expect(totpCode(RFC_SECRET, seconds * 1000)).toBe(expected);
  });

  it("accepts one step of clock drift, rejects more, and blocks replays", () => {
    const now = 1_800_000_000_000;
    const previous = totpCode(RFC_SECRET, now - 30_000);
    const tooOld = totpCode(RFC_SECRET, now - 90_000);
    expect(verifyTotp(RFC_SECRET, previous, now, null)).toBe(totpStep(now) - 1);
    expect(verifyTotp(RFC_SECRET, tooOld, now, null)).toBeNull();
    const current = totpCode(RFC_SECRET, now);
    const step = verifyTotp(RFC_SECRET, current, now, null);
    expect(step).toBe(totpStep(now));
    expect(verifyTotp(RFC_SECRET, current, now, step)).toBeNull();
    expect(verifyTotp(RFC_SECRET, "12345", now, null)).toBeNull();
    expect(verifyTotp(RFC_SECRET, "abcdef", now, null)).toBeNull();
  });

  it("builds an otpauth URI for authenticator apps", () => {
    const secret = generateTotpSecret();
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);
    const uri = new URL(otpauthUri(secret, "admin"));
    expect(uri.protocol).toBe("otpauth:");
    expect(uri.searchParams.get("secret")).toBe(secret);
    expect(uri.searchParams.get("issuer")).toBe("PitikaConsole");
  });
});

describe("PasswordHasher", () => {
  const hasher = new PasswordHasher(FAST_HASH);

  it("produces salted Argon2id hashes that verify only the right password", async () => {
    const a = await hasher.hash("Correct-Horse-Battery-9");
    const b = await hasher.hash("Correct-Horse-Battery-9");
    expect(a).toMatch(/^\$argon2id\$/);
    expect(a).not.toBe(b);
    expect(await hasher.verify(a, "Correct-Horse-Battery-9")).toBe(true);
    expect(await hasher.verify(a, "correct-horse-battery-9")).toBe(false);
    expect(await hasher.verify("not a hash", "x")).toBe(false);
  });

  it("spends comparable work on unknown users", async () => {
    expect(await hasher.verifyDummy("anything")).toBe(false);
  });
});

describe("AuthService lockout", () => {
  it("locks an account after repeated failures and unlocks after the lock period", async () => {
    let clock = 1_800_000_000_000;
    const { db, close } = openDatabase(":memory:");
    const service = new AuthService(
      db,
      new PasswordHasher(FAST_HASH),
      await AuthKey.load(":memory:"),
      { ...DEFAULT_AUTH_POLICY, maxLoginFailures: 3, lockoutMs: 60_000 },
      () => clock,
    );
    await service.createUser({
      username: "op",
      password: "Operator-Password-77",
      role: "operator",
    });
    const client = { ip: "127.0.0.1", userAgent: null };

    for (let i = 0; i < 2; i += 1) {
      expect(await service.login("op", "wrong", client)).toMatchObject({
        ok: false,
        reason: "invalid",
      });
    }
    // The third failure trips the lock.
    expect(await service.login("op", "wrong", client)).toMatchObject({
      ok: false,
      reason: "locked",
    });
    // Locked: even the right password is refused.
    expect(await service.login("op", "Operator-Password-77", client)).toMatchObject({
      ok: false,
      reason: "locked",
    });
    clock += 61_000;
    const outcome = await service.login("op", "Operator-Password-77", client);
    expect(outcome).toMatchObject({ ok: true, state: "authenticated" });
    expect(service.findUserByName("op")?.failedLogins).toBe(0);

    expect(await service.login("ghost", "whatever", client)).toMatchObject({
      ok: false,
      reason: "invalid",
    });
    close();
  });

  it("stores TOTP secrets encrypted, never in plain text", async () => {
    const { db, close } = openDatabase(":memory:");
    const service = new AuthService(
      db,
      new PasswordHasher(FAST_HASH),
      await AuthKey.load(":memory:"),
      DEFAULT_AUTH_POLICY,
    );
    const user = await service.createUser({
      username: "admin",
      password: "Correct-Horse-Battery-9",
      role: "admin",
    });
    const { secret } = service.beginEnrollment(user);
    const raw = db.$client.prepare("SELECT totp_pending FROM users WHERE id = ?").get(user.id) as {
      totp_pending: Buffer;
    };
    expect(Buffer.isBuffer(raw.totp_pending)).toBe(true);
    expect(raw.totp_pending.toString("latin1")).not.toContain(secret);
    close();
  });
});
