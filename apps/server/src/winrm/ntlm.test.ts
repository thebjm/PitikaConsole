import { describe, expect, it } from "vitest";
import { Rc4, md4 } from "./crypto.js";
import {
  AV,
  NTLM_FLAGS,
  NtlmServerSession,
  authenticateMessage,
  channelBindingHash,
  encodeAvPairs,
  negotiateMessage,
  ntowfv2,
  parseAvPairs,
  parseChallenge,
  splitUsername,
  verifyAuthenticate,
} from "./ntlm.js";

const hex = (value: string) => Buffer.from(value.replace(/\s+/g, ""), "hex");

describe("md4 (RFC 1320 test suite)", () => {
  it.each([
    ["", "31d6cfe0d16ae931b73c59d7e0c089c0"],
    ["a", "bde52cb31de33e46245e05fbdbd6fb24"],
    ["abc", "a448017aaf21d8525fc10ae87aa6729d"],
    ["message digest", "d9130a8164549fe818874806e1c7014b"],
    ["abcdefghijklmnopqrstuvwxyz", "d79e1c308aa5bbcdeea8ed63df412da9"],
    [
      "12345678901234567890123456789012345678901234567890123456789012345678901234567890",
      "e33b4ddc9c38f2199c3e7b164fcc0536",
    ],
  ])("md4(%j)", (input, expected) => {
    expect(md4(Buffer.from(input, "latin1")).toString("hex")).toBe(expected);
  });
});

describe("rc4", () => {
  it("matches the classic test vectors", () => {
    expect(new Rc4(Buffer.from("Key")).update(Buffer.from("Plaintext")).toString("hex")).toBe(
      "bbf316e8d940af0ad3",
    );
    expect(new Rc4(Buffer.from("Wiki")).update(Buffer.from("pedia")).toString("hex")).toBe(
      "1021bf0420",
    );
  });
  it("keeps its state across calls", () => {
    const one = new Rc4(Buffer.from("Secret"));
    const split = Buffer.concat([
      one.update(Buffer.from("Attack ")),
      one.update(Buffer.from("at dawn")),
    ]);
    expect(split.toString("hex")).toBe("45a01f645fc35b383552544b9bf5");
  });
});

describe("NTLMv2 (MS-NLMP 4.2.4 test vectors)", () => {
  const serverChallenge = hex("0123456789abcdef");
  const clientChallenge = hex("aaaaaaaaaaaaaaaa");
  const sessionKey = Buffer.alloc(16, 0x55);
  const targetInfo = encodeAvPairs([
    { id: AV.NB_DOMAIN, value: Buffer.from("Domain", "utf16le") },
    { id: AV.NB_COMPUTER, value: Buffer.from("Server", "utf16le") },
  ]);

  it("derives the NTOWFv2 response key", () => {
    expect(ntowfv2("Password", "User", "Domain").toString("hex")).toBe(
      "0c868a403bfd7a93a3001ef22ef02e3f",
    );
  });

  it("seals and signs like the spec example", () => {
    const flags =
      NTLM_FLAGS.KEY_EXCH |
      NTLM_FLAGS.N56 |
      NTLM_FLAGS.N128 |
      NTLM_FLAGS.VERSION |
      NTLM_FLAGS.TARGET_INFO |
      NTLM_FLAGS.EXTENDED_SESSIONSECURITY |
      NTLM_FLAGS.ALWAYS_SIGN |
      NTLM_FLAGS.NTLM |
      NTLM_FLAGS.SEAL |
      NTLM_FLAGS.SIGN |
      NTLM_FLAGS.UNICODE;
    // Build a challenge message by hand with the spec's flags and target info.
    const raw = Buffer.alloc(56 + targetInfo.length);
    Buffer.from("NTLMSSP\0", "latin1").copy(raw, 0);
    raw.writeUInt32LE(2, 8);
    raw.writeUInt32LE(56, 16);
    raw.writeUInt32LE(flags >>> 0, 20);
    serverChallenge.copy(raw, 24);
    raw.writeUInt16LE(targetInfo.length, 40);
    raw.writeUInt16LE(targetInfo.length, 42);
    raw.writeUInt32LE(56, 44);
    targetInfo.copy(raw, 56);
    const challenge = parseChallenge(raw);
    const { message, session } = authenticateMessage({
      credentials: { username: "Domain\\User", password: "Password" },
      negotiate: negotiateMessage(),
      challenge,
      clientChallenge,
      exportedSessionKey: sessionKey,
      nowMs: -11_644_473_600_000, // FILETIME 0, as in the spec
    });
    // The NT proof covers our extra AV pairs too, so it differs from the spec's; the encrypted
    // session key depends only on it. Check the round trip through the server verifier instead.
    const verified = verifyAuthenticate(message, serverChallenge, "Password");
    expect(verified.user).toBe("User");
    expect(verified.domain).toBe("Domain");
    expect(verified.exportedSessionKey.equals(sessionKey)).toBe(true);
    // Spec 4.2.4.4: sealing "Plaintext" (UTF-16) with sequence number 0.
    const { sealed, signature } = session.wrap(Buffer.from("Plaintext", "utf16le"));
    expect(sealed.toString("hex")).toBe("54e50165bf1936dc996020c1811b0f06fb5f");
    expect(signature.toString("hex")).toBe("010000007fb38ec5c55d497600000000");
  });

  it("refuses a wrong password on the verifier", () => {
    const raw = Buffer.alloc(56 + targetInfo.length);
    Buffer.from("NTLMSSP\0", "latin1").copy(raw, 0);
    raw.writeUInt32LE(2, 8);
    raw.writeUInt32LE(0xe2898235, 20);
    serverChallenge.copy(raw, 24);
    raw.writeUInt16LE(targetInfo.length, 40);
    raw.writeUInt16LE(targetInfo.length, 42);
    raw.writeUInt32LE(56, 44);
    targetInfo.copy(raw, 56);
    const { message } = authenticateMessage({
      credentials: { username: "User", password: "Password" },
      negotiate: negotiateMessage(),
      challenge: parseChallenge(raw),
    });
    expect(() => verifyAuthenticate(message, serverChallenge, "nope")).toThrow(/wrong password/);
  });

  it("round-trips sealed messages both ways", () => {
    const raw = Buffer.alloc(56 + targetInfo.length);
    Buffer.from("NTLMSSP\0", "latin1").copy(raw, 0);
    raw.writeUInt32LE(2, 8);
    raw.writeUInt32LE(0xe2898235, 20);
    serverChallenge.copy(raw, 24);
    raw.writeUInt16LE(targetInfo.length, 40);
    raw.writeUInt16LE(targetInfo.length, 42);
    raw.writeUInt32LE(56, 44);
    targetInfo.copy(raw, 56);
    const { message, session } = authenticateMessage({
      credentials: { username: "user@corp.example", password: "pw" },
      negotiate: negotiateMessage(),
      challenge: parseChallenge(raw),
      channelBinding: channelBindingHash(Buffer.alloc(32, 7)),
    });
    const verified = verifyAuthenticate(message, serverChallenge, "pw");
    expect(verified.user).toBe("user@corp.example");
    const cbt = verified.targetInfo.find((p) => p.id === AV.CHANNEL_BINDINGS)?.value;
    expect(cbt?.equals(channelBindingHash(Buffer.alloc(32, 7)))).toBe(true);
    const server = new NtlmServerSession(verified.exportedSessionKey, verified.flags);
    for (const text of ["first", "second message", "third"]) {
      const out = session.wrap(Buffer.from(text));
      expect(server.unwrapFromClient(out.sealed, out.signature).toString()).toBe(text);
      const back = server.wrapToClient(Buffer.from(`re: ${text}`));
      expect(session.unwrap(back.sealed, back.signature).toString()).toBe(`re: ${text}`);
    }
    const bad = server.wrapToClient(Buffer.from("tampered"));
    bad.sealed[0] = (bad.sealed[0] ?? 0) ^ 1;
    expect(() => session.unwrap(bad.sealed, bad.signature)).toThrow(/signature/);
  });

  it("splits usernames", () => {
    expect(splitUsername("CORP\\alice")).toEqual({ domain: "CORP", user: "alice" });
    expect(splitUsername("alice@corp.example")).toEqual({ domain: "", user: "alice@corp.example" });
    expect(splitUsername(".\\Administrator")).toEqual({ domain: ".", user: "Administrator" });
    expect(parseAvPairs(encodeAvPairs([]))).toEqual([]);
  });
});
