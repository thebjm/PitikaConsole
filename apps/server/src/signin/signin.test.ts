import { beforeAll, describe, expect, it } from "vitest";
import { openDatabase } from "../db/index.js";
import { FAST_KDF, insertTestUser } from "../test/helpers.js";
import { sodiumReady } from "../vault/crypto.js";
import {
  InvalidRecoveryKeyError,
  decodeRecoveryKey,
  encodeRecoveryKey,
  newRecoveryKeyBytes,
} from "../vault/recovery-key.js";
import { Vault } from "../vault/vault.js";
import { SignInMemory } from "./memory.js";
import { bareAccount, domainFromDn, formatAdUsername, sameAccount } from "./resolver.js";

beforeAll(async () => {
  await sodiumReady();
});

describe("AD username formats", () => {
  it("reads the DNS domain from a directory DN", () => {
    expect(domainFromDn("CN=Asha Das,OU=Staff,DC=corp,DC=local")).toBe("corp.local");
    expect(domainFromDn("cn=x,dc=Example,dc=com")).toBe("Example.com");
    expect(domainFromDn("CN=x,OU=y")).toBeNull();
    expect(domainFromDn(null)).toBeNull();
  });

  it("formats as signed in, DOMAIN\\user, user@domain and user only", () => {
    expect(formatAdUsername("asha", "plain", "corp.local", false)).toEqual({
      username: "asha",
      domain: null,
    });
    expect(formatAdUsername("asha", null, null, true)).toEqual({ username: "asha", domain: null });
    expect(formatAdUsername("asha", "upn", "corp.local", false)).toEqual({
      username: "asha@corp.local",
      domain: null,
    });
    expect(formatAdUsername("CORP\\asha", "upn", "corp.local", false).username).toBe(
      "asha@corp.local",
    );
    expect(formatAdUsername("asha@corp.local", "upn", "other.test", false).username).toBe(
      "asha@corp.local",
    );
    // SSH/WinRM get DOMAIN\user in the username; RDP gets the domain as its own parameter.
    expect(formatAdUsername("asha@corp.local", "down_level", "corp.local", false)).toEqual({
      username: "CORP\\asha",
      domain: null,
    });
    expect(formatAdUsername("asha", "down_level", "corp.local", true)).toEqual({
      username: "asha",
      domain: "CORP",
    });
    expect(formatAdUsername("asha", "down_level", null, true)).toEqual({
      username: "asha",
      domain: null,
    });
  });
});

describe("typed AD account matching", () => {
  it("compares bare account names, ignoring domain and case", () => {
    expect(bareAccount("CORP\\Asha")).toBe("asha");
    expect(bareAccount("asha@corp.local")).toBe("asha");
    expect(sameAccount("CORP\\ASHA", "asha")).toBe(true);
    expect(sameAccount("Asha@corp.local", "corp\\asha")).toBe(true);
    expect(sameAccount("ravi", "asha")).toBe(false);
    expect(sameAccount("", "asha")).toBe(false);
  });
});

describe("SignInMemory (AD pass-through and one-off logins, memory only)", () => {
  function memory(alive: Set<string>, clock = { ms: 1_000 }) {
    return new SignInMemory({
      sessionExists: (id) => alive.has(id),
      now: () => clock.ms,
      ephemeralTtlMs: 60_000,
    });
  }

  it("keeps the AD password per session and forgets it on sign-out or when the session ends", () => {
    const alive = new Set(["s1", "s2"]);
    const m = memory(alive);
    m.rememberDirectoryPassword("s1", "asha", "Ad-Pass-1!");
    expect(m.directoryPassword("s1")).toEqual({ username: "asha", password: "Ad-Pass-1!" });
    expect(m.directoryPassword("s2")).toBeNull();
    // The MFA step replaces the session id: the password moves along.
    m.renameSession("s1", "s1b");
    alive.add("s1b");
    expect(m.directoryPassword("s1")).toBeNull();
    expect(m.directoryPassword("s1b")?.password).toBe("Ad-Pass-1!");
    m.forgetSession("s1b");
    expect(m.hasDirectoryPassword("s1b")).toBe(false);
    m.rememberDirectoryPassword("s2", "ravi", "Ad-Pass-2!");
    alive.delete("s2");
    expect(m.directoryPassword("s2")).toBeNull();
    expect(m.sizeForTests().passthrough).toBe(0);
  });

  it("issues one-off logins bound to a session that expire and can be released", () => {
    const alive = new Set(["s1"]);
    const clock = { ms: 1_000 };
    const m = memory(alive, clock);
    const login = {
      label: "RDP sign-in",
      username: "CORP\\asha",
      secretType: "password" as const,
      secret: "typed-secret-9",
      passphrase: null,
      domain: "CORP",
    };
    const id = m.issue("s1", login);
    expect(id.startsWith("eph-")).toBe(true);
    const got = m.get(id);
    expect(got?.credential).toMatchObject({ label: "RDP sign-in", username: "CORP\\asha" });
    expect(JSON.stringify(got?.credential)).not.toContain("typed-secret-9");
    expect(got?.reveal()).toEqual({ secret: "typed-secret-9", passphrase: null });
    expect(m.domainFor(id)).toBe("CORP");
    m.release(id);
    expect(m.get(id)).toBeUndefined();
    const second = m.issue("s1", login);
    clock.ms += 61_000;
    expect(m.get(second)).toBeUndefined();
    const third = m.issue("s1", login);
    alive.delete("s1");
    expect(m.get(third)).toBeUndefined();
    expect(m.get("not-ephemeral")).toBeUndefined();
  });

  it("keeps service-panel logins until cleared or sign-out, and wipes all on stop", () => {
    const alive = new Set(["s1"]);
    const m = memory(alive);
    const id = m.issue("s1", {
      label: "x",
      username: "u",
      secretType: "password",
      secret: "p",
      passphrase: null,
    });
    m.setPanelLogin("s1", "conn-1", id);
    expect(m.panelLogin("s1", "conn-1")).toBe(id);
    expect(m.panelLogin("s2", "conn-1")).toBeNull();
    m.clearPanelLogin("s1", "conn-1");
    expect(m.panelLogin("s1", "conn-1")).toBeNull();
    expect(m.get(id)).toBeUndefined();
    m.rememberDirectoryPassword("s1", "asha", "x");
    m.stop();
    expect(m.sizeForTests()).toEqual({ passthrough: 0, ephemeral: 0, panel: 0 });
  });
});

describe("vault recovery key", () => {
  it("encodes as RK1-… and decodes back, forgiving case, spaces and dashes", () => {
    const bytes = newRecoveryKeyBytes();
    const text = encodeRecoveryKey(bytes);
    expect(text.startsWith("RK1-")).toBe(true);
    expect(Buffer.from(decodeRecoveryKey(text)).equals(Buffer.from(bytes))).toBe(true);
    const sloppy = ` ${text.toLowerCase().replace(/-/g, " ")} `;
    expect(Buffer.from(decodeRecoveryKey(sloppy)).equals(Buffer.from(bytes))).toBe(true);
    expect(() => decodeRecoveryKey("RK1-AAAA")).toThrow(InvalidRecoveryKeyError);
    expect(() => decodeRecoveryKey("hello world, this is not a key")).toThrow(
      InvalidRecoveryKeyError,
    );
  });

  it("lifts the only-key-holder block once it holds a copy of the shared key", async () => {
    const { db, close } = openDatabase(":memory:");
    try {
      insertTestUser(db, "alice");
      const vault = new Vault({ db, kdfParams: FAST_KDF, idleTimeoutMs: 0 });
      await vault.initialize("alice", "s1", "Master password 123!");
      expect(vault.isOnlyKeyHolder("alice")).toBe(true);
      expect(vault.recoveryStatus()).toMatchObject({ exists: false, sharedCovered: false });
      const key = await vault.createRecoveryKey("s1", "alice");
      expect(vault.recoveryStatus()).toMatchObject({ exists: true, sharedCovered: true });
      expect(vault.isOnlyKeyHolder("alice")).toBe(false);
      // Only the public half and sealed copies are stored: the key text is nowhere in the db.
      const rows = JSON.stringify(db.$client.prepare("SELECT * FROM vault_recovery").all());
      expect(rows).not.toContain(key);
      expect(rows).not.toContain(key.slice(4, 20));
    } finally {
      close();
    }
  });
});
