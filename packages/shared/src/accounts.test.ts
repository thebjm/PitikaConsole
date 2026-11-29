import { describe, expect, it } from "vitest";
import {
  CreateAccessGrantRequestSchema,
  MfaLoginRequestSchema,
  RecoveryCodeSchema,
  checkPasswordPolicy,
  isCommonPassword,
  passwordStrengthScore,
} from "./accounts.js";

const ok = (pw: string, level: Parameters<typeof checkPasswordPolicy>[1], user?: string) =>
  checkPasswordPolicy(pw, level, user).length === 0;

describe("password policies", () => {
  it("Strong: 12+ with upper, lower, digit and symbol, not common", () => {
    expect(ok("Abcdefgh12!x", "strong")).toBe(true);
    expect(ok("Abcdefgh12!", "strong")).toBe(false); // 11 characters
    expect(ok("abcdefgh12!x", "strong")).toBe(false); // no upper case
    expect(ok("Abcdefghijk!", "strong")).toBe(false); // no digit
    expect(ok("Abcdefgh1234", "strong")).toBe(false); // no symbol
  });

  it("Moderate: 10+ with three of the four classes", () => {
    expect(ok("abcdefgh12", "moderate")).toBe(false); // two classes
    expect(ok("Abcdefgh12", "moderate")).toBe(true);
    expect(ok("abcdefg12!", "moderate")).toBe(true);
    expect(ok("Abcdefg1!", "moderate")).toBe(false); // 9 characters
  });

  it("Weak: 8+ characters; None: anything non-empty", () => {
    expect(ok("abcdefgh", "weak")).toBe(true);
    expect(ok("abcdefg", "weak")).toBe(false);
    expect(ok("a", "none")).toBe(true);
    expect(ok("", "none")).toBe(false);
  });

  it("rejects common passwords and the username on Moderate and Strong", () => {
    expect(isCommonPassword("Password123")).toBe(true);
    expect(ok("Password123", "moderate")).toBe(false);
    expect(ok("Nmsadmin-2026!", "strong", "nmsadmin")).toBe(false);
    expect(ok("Nmsadmin-2026!", "strong", "other")).toBe(true);
    // E-mail sign-in: the local part counts as the username.
    expect(ok("Bhaskar-2026-xyz!", "strong", "bhaskar@example.test")).toBe(false);
  });

  it("scores strength for the live meter", () => {
    expect(passwordStrengthScore("")).toBe(0);
    expect(passwordStrengthScore("password")).toBe(0);
    expect(passwordStrengthScore("A-much-Better-pass-77!")).toBeGreaterThanOrEqual(3);
  });
});

describe("recovery and access schemas", () => {
  it("normalises recovery codes", () => {
    expect(RecoveryCodeSchema.parse("7kq4-m2px-9d")).toBe("7KQ4M2PX9D");
    expect(RecoveryCodeSchema.safeParse("7KQ4-M2PX").success).toBe(false);
    expect(MfaLoginRequestSchema.safeParse({ code: "123456" }).success).toBe(true);
    expect(
      MfaLoginRequestSchema.safeParse({ recoveryCode: "7KQ4M2PX9D", resetAuthenticator: true })
        .success,
    ).toBe(true);
  });

  it("requires a target unless the grant is for all devices", () => {
    const base = { principalType: "user", principalId: "0193a6b2-7c1d-7e2f-8a9b-0c1d2e3f4a5b" };
    expect(CreateAccessGrantRequestSchema.safeParse({ ...base, targetType: "all" }).success).toBe(
      true,
    );
    expect(
      CreateAccessGrantRequestSchema.safeParse({ ...base, targetType: "device" }).success,
    ).toBe(false);
    expect(
      CreateAccessGrantRequestSchema.safeParse({
        ...base,
        targetType: "all",
        targetId: "0193a6b2-7c1d-7e2f-8a9b-0c1d2e3f4a5b",
      }).success,
    ).toBe(false);
  });
});
