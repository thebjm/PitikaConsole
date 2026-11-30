// NTLMv2 client (MS-NLMP), written in-house: negotiate → challenge → authenticate, with
// extended session security, 128-bit key exchange, a MIC, optional TLS channel binding, and
// message sealing/signing for WinRM over plain HTTP. Kerberos is not supported.
import { randomBytes } from "node:crypto";
import { Rc4, hmacMd5, md4, md5, rc4 } from "./crypto.js";

export const NTLM_FLAGS = {
  UNICODE: 0x00000001,
  REQUEST_TARGET: 0x00000004,
  SIGN: 0x00000010,
  SEAL: 0x00000020,
  NTLM: 0x00000200,
  ALWAYS_SIGN: 0x00008000,
  EXTENDED_SESSIONSECURITY: 0x00080000,
  TARGET_INFO: 0x00800000,
  VERSION: 0x02000000,
  N128: 0x20000000,
  KEY_EXCH: 0x40000000,
  N56: 0x80000000,
} as const;

const SIGNATURE = Buffer.from("NTLMSSP\0", "latin1");

const CLIENT_FLAGS =
  (NTLM_FLAGS.UNICODE |
    NTLM_FLAGS.REQUEST_TARGET |
    NTLM_FLAGS.SIGN |
    NTLM_FLAGS.SEAL |
    NTLM_FLAGS.NTLM |
    NTLM_FLAGS.ALWAYS_SIGN |
    NTLM_FLAGS.EXTENDED_SESSIONSECURITY |
    NTLM_FLAGS.TARGET_INFO |
    NTLM_FLAGS.VERSION |
    NTLM_FLAGS.N128 |
    NTLM_FLAGS.KEY_EXCH |
    NTLM_FLAGS.N56) >>>
  0;

/** Windows 10 / build 19041, NTLM revision 15: only informational. */
const VERSION = Buffer.from([10, 0, 0x61, 0x4a, 0, 0, 0, 15]);

export const AV = {
  EOL: 0,
  NB_COMPUTER: 1,
  NB_DOMAIN: 2,
  DNS_COMPUTER: 3,
  DNS_DOMAIN: 4,
  TIMESTAMP: 7,
  FLAGS: 6,
  TARGET_NAME: 9,
  CHANNEL_BINDINGS: 10,
} as const;

export class NtlmError extends Error {
  override readonly name = "NtlmError";
}

export interface NtlmCredentials {
  /** "DOMAIN\\user", "user@domain.tld" or "user". */
  username: string;
  password: string;
}

/** Split the usual Windows forms; a UPN stays whole in the user field with an empty domain. */
export function splitUsername(username: string): { user: string; domain: string } {
  const slash = username.indexOf("\\");
  if (slash > 0) return { domain: username.slice(0, slash), user: username.slice(slash + 1) };
  return { domain: "", user: username };
}

export function ntowfv2(password: string, user: string, domain: string): Buffer {
  const ntHash = md4(Buffer.from(password, "utf16le"));
  return hmacMd5(ntHash, Buffer.from(user.toUpperCase() + domain, "utf16le"));
}

/** Windows FILETIME: 100 ns intervals since 1601-01-01. */
export function fileTime(ms: number): Buffer {
  const out = Buffer.alloc(8);
  out.writeBigUInt64LE((BigInt(Math.trunc(ms)) + 11_644_473_600_000n) * 10_000n);
  return out;
}

export interface AvPair {
  id: number;
  value: Buffer;
}

export function parseAvPairs(buffer: Buffer): AvPair[] {
  const pairs: AvPair[] = [];
  let offset = 0;
  while (offset + 4 <= buffer.length) {
    const id = buffer.readUInt16LE(offset);
    const length = buffer.readUInt16LE(offset + 2);
    if (id === AV.EOL) break;
    if (offset + 4 + length > buffer.length) throw new NtlmError("Malformed NTLM target info.");
    pairs.push({ id, value: buffer.subarray(offset + 4, offset + 4 + length) });
    offset += 4 + length;
  }
  return pairs;
}

export function encodeAvPairs(pairs: AvPair[]): Buffer {
  const parts: Buffer[] = [];
  for (const pair of pairs) {
    const head = Buffer.alloc(4);
    head.writeUInt16LE(pair.id, 0);
    head.writeUInt16LE(pair.value.length, 2);
    parts.push(head, pair.value);
  }
  parts.push(Buffer.alloc(4)); // MsvAvEOL
  return Buffer.concat(parts);
}

export interface ChallengeMessage {
  flags: number;
  serverChallenge: Buffer;
  targetInfo: Buffer;
  targetName: string;
  raw: Buffer;
}

function readSecBuf(message: Buffer, offset: number): Buffer {
  const length = message.readUInt16LE(offset);
  const start = message.readUInt32LE(offset + 4);
  if (start + length > message.length) throw new NtlmError("Malformed NTLM message.");
  return message.subarray(start, start + length);
}

export function parseChallenge(raw: Buffer): ChallengeMessage {
  if (raw.length < 48 || !raw.subarray(0, 8).equals(SIGNATURE) || raw.readUInt32LE(8) !== 2) {
    throw new NtlmError("The server did not send an NTLM challenge.");
  }
  const flags = raw.readUInt32LE(20);
  return {
    flags,
    serverChallenge: Buffer.from(raw.subarray(24, 32)),
    targetName: readSecBuf(raw, 12).toString(flags & NTLM_FLAGS.UNICODE ? "utf16le" : "latin1"),
    targetInfo: Buffer.from(readSecBuf(raw, 40)),
    raw: Buffer.from(raw),
  };
}

export function negotiateMessage(): Buffer {
  const out = Buffer.alloc(40);
  SIGNATURE.copy(out, 0);
  out.writeUInt32LE(1, 8);
  out.writeUInt32LE(CLIENT_FLAGS, 12);
  // Domain and workstation fields stay empty (offsets point at the end of the message).
  out.writeUInt32LE(40, 20);
  out.writeUInt32LE(40, 28);
  VERSION.copy(out, 32);
  return out;
}

/**
 * The 16-byte MsvAvChannelBindings value for TLS ("tls-server-end-point", RFC 5929): MD5 of a
 * gss_channel_bindings_struct whose application data is the prefix plus the certificate hash.
 */
export function channelBindingHash(certificateHash: Buffer): Buffer {
  const app = Buffer.concat([Buffer.from("tls-server-end-point:", "latin1"), certificateHash]);
  const head = Buffer.alloc(20);
  head.writeUInt32LE(app.length, 16);
  return md5(head, app);
}

export interface AuthenticateInput {
  credentials: NtlmCredentials;
  negotiate: Buffer;
  challenge: ChallengeMessage;
  /** Hash for channel binding (see channelBindingHash); omit for plain HTTP. */
  channelBinding?: Buffer | undefined;
  /** "HTTP/host" SPN, sent as MsvAvTargetName. */
  targetName?: string | undefined;
  /** Test hooks: fixed client challenge, session key and time. */
  clientChallenge?: Buffer;
  exportedSessionKey?: Buffer;
  nowMs?: number;
}

export interface AuthenticateResult {
  message: Buffer;
  session: NtlmSession;
}

const MAGIC = {
  clientSign: "session key to client-to-server signing key magic constant\0",
  serverSign: "session key to server-to-client signing key magic constant\0",
  clientSeal: "session key to client-to-server sealing key magic constant\0",
  serverSeal: "session key to server-to-client sealing key magic constant\0",
};

export function deriveKeys(exportedSessionKey: Buffer) {
  const k = (text: string) => md5(exportedSessionKey, Buffer.from(text, "latin1"));
  return {
    clientSign: k(MAGIC.clientSign),
    serverSign: k(MAGIC.serverSign),
    clientSeal: k(MAGIC.clientSeal),
    serverSeal: k(MAGIC.serverSeal),
  };
}

export function authenticateMessage(input: AuthenticateInput): AuthenticateResult {
  const { credentials, challenge } = input;
  const flags = (challenge.flags & CLIENT_FLAGS) >>> 0;
  if (!(flags & NTLM_FLAGS.EXTENDED_SESSIONSECURITY)) {
    throw new NtlmError("The server does not offer NTLM extended session security.");
  }
  const { user, domain } = splitUsername(credentials.username);
  const responseKey = ntowfv2(credentials.password, user, domain);
  const clientChallenge = input.clientChallenge ?? randomBytes(8);

  const pairs = parseAvPairs(challenge.targetInfo);
  const serverTime = pairs.find((p) => p.id === AV.TIMESTAMP)?.value;
  const time = serverTime ?? fileTime(input.nowMs ?? Date.now());
  const keep = pairs.filter(
    (p) => p.id !== AV.FLAGS && p.id !== AV.CHANNEL_BINDINGS && p.id !== AV.TARGET_NAME,
  );
  const avFlags = Buffer.alloc(4);
  avFlags.writeUInt32LE(serverTime === undefined ? 0 : 0x2, 0); // 0x2: a MIC is present
  keep.push({ id: AV.FLAGS, value: avFlags });
  keep.push({ id: AV.CHANNEL_BINDINGS, value: input.channelBinding ?? Buffer.alloc(16) });
  if (input.targetName !== undefined) {
    keep.push({ id: AV.TARGET_NAME, value: Buffer.from(input.targetName, "utf16le") });
  }
  const targetInfo = encodeAvPairs(keep);

  const temp = Buffer.concat([
    Buffer.from([1, 1, 0, 0, 0, 0, 0, 0]),
    time,
    clientChallenge,
    Buffer.alloc(4),
    targetInfo,
    Buffer.alloc(4),
  ]);
  const ntProof = hmacMd5(responseKey, challenge.serverChallenge, temp);
  const ntResponse = Buffer.concat([ntProof, temp]);
  // With a server timestamp the LM response must be zeros (MS-NLMP 3.1.5.1.2).
  const lmResponse =
    serverTime === undefined
      ? Buffer.concat([
          hmacMd5(responseKey, challenge.serverChallenge, clientChallenge),
          clientChallenge,
        ])
      : Buffer.alloc(24);
  const sessionBaseKey = hmacMd5(responseKey, ntProof);
  let exportedSessionKey: Buffer = sessionBaseKey;
  let encryptedKey: Buffer = Buffer.alloc(0);
  if (flags & NTLM_FLAGS.KEY_EXCH) {
    exportedSessionKey = input.exportedSessionKey ?? randomBytes(16);
    encryptedKey = rc4(sessionBaseKey, exportedSessionKey);
  }

  const domainBytes = Buffer.from(domain, "utf16le");
  const userBytes = Buffer.from(user, "utf16le");
  const workstation = Buffer.alloc(0);
  const payloads = [lmResponse, ntResponse, domainBytes, userBytes, workstation, encryptedKey];
  const headerLength = 88;
  const header = Buffer.alloc(headerLength);
  SIGNATURE.copy(header, 0);
  header.writeUInt32LE(3, 8);
  let offset = headerLength;
  const secBufAt = [12, 20, 28, 36, 44, 52];
  payloads.forEach((payload, index) => {
    const at = secBufAt[index] ?? 0;
    header.writeUInt16LE(payload.length, at);
    header.writeUInt16LE(payload.length, at + 2);
    header.writeUInt32LE(offset, at + 4);
    offset += payload.length;
  });
  header.writeUInt32LE(flags, 60);
  VERSION.copy(header, 64);
  const message = Buffer.concat([header, ...payloads]);
  if (serverTime !== undefined) {
    const mic = hmacMd5(exportedSessionKey, input.negotiate, challenge.raw, message);
    mic.copy(message, 72);
  }
  return { message, session: new NtlmSession(exportedSessionKey, flags) };
}

/** Sealing and signing after the handshake (one per authenticated HTTP connection). */
export class NtlmSession {
  private readonly keys: ReturnType<typeof deriveKeys>;
  private readonly clientSeal: Rc4;
  private readonly serverSeal: Rc4;
  private clientSeq = 0;
  private serverSeq = 0;

  constructor(
    readonly exportedSessionKey: Buffer,
    readonly flags: number,
  ) {
    this.keys = deriveKeys(exportedSessionKey);
    this.clientSeal = new Rc4(this.keys.clientSeal);
    this.serverSeal = new Rc4(this.keys.serverSeal);
  }

  get canSeal(): boolean {
    return (this.flags & NTLM_FLAGS.SEAL) !== 0 && (this.flags & NTLM_FLAGS.N128) !== 0;
  }

  private signature(signKey: Buffer, handle: Rc4, seq: number, message: Buffer): Buffer {
    const seqBytes = Buffer.alloc(4);
    seqBytes.writeUInt32LE(seq >>> 0, 0);
    let checksum: Buffer = hmacMd5(signKey, seqBytes, message).subarray(0, 8);
    if (this.flags & NTLM_FLAGS.KEY_EXCH) checksum = handle.update(checksum);
    return Buffer.concat([Buffer.from([1, 0, 0, 0]), checksum, seqBytes]);
  }

  /** Encrypt a message to the server; returns the 16-byte signature and the sealed bytes. */
  wrap(message: Buffer): { signature: Buffer; sealed: Buffer } {
    const sealed = this.clientSeal.update(message);
    const signature = this.signature(
      this.keys.clientSign,
      this.clientSeal,
      this.clientSeq,
      message,
    );
    this.clientSeq += 1;
    return { signature, sealed };
  }

  /** Decrypt a message from the server and check its signature. */
  unwrap(sealed: Buffer, signature: Buffer): Buffer {
    const message = this.serverSeal.update(sealed);
    const expected = this.signature(this.keys.serverSign, this.serverSeal, this.serverSeq, message);
    this.serverSeq += 1;
    if (!expected.equals(signature)) {
      throw new NtlmError("The server's reply failed the NTLM signature check.");
    }
    return message;
  }
}

/** Server side of the same: used only by the in-process fake WinRM server in tests. */
export class NtlmServerSession {
  private readonly keys: ReturnType<typeof deriveKeys>;
  private readonly clientSeal: Rc4;
  private readonly serverSeal: Rc4;
  private clientSeq = 0;
  private serverSeq = 0;

  constructor(
    exportedSessionKey: Buffer,
    private readonly flags: number,
  ) {
    this.keys = deriveKeys(exportedSessionKey);
    this.clientSeal = new Rc4(this.keys.clientSeal);
    this.serverSeal = new Rc4(this.keys.serverSeal);
  }

  private signature(signKey: Buffer, handle: Rc4, seq: number, message: Buffer): Buffer {
    const seqBytes = Buffer.alloc(4);
    seqBytes.writeUInt32LE(seq >>> 0, 0);
    let checksum: Buffer = hmacMd5(signKey, seqBytes, message).subarray(0, 8);
    if (this.flags & NTLM_FLAGS.KEY_EXCH) checksum = handle.update(checksum);
    return Buffer.concat([Buffer.from([1, 0, 0, 0]), checksum, seqBytes]);
  }

  unwrapFromClient(sealed: Buffer, signature: Buffer): Buffer {
    const message = this.clientSeal.update(sealed);
    const expected = this.signature(this.keys.clientSign, this.clientSeal, this.clientSeq, message);
    this.clientSeq += 1;
    if (!expected.equals(signature)) throw new NtlmError("bad client signature");
    return message;
  }

  wrapToClient(message: Buffer): { signature: Buffer; sealed: Buffer } {
    const sealed = this.serverSeal.update(message);
    const signature = this.signature(
      this.keys.serverSign,
      this.serverSeal,
      this.serverSeq,
      message,
    );
    this.serverSeq += 1;
    return { signature, sealed };
  }
}

/** For the fake server: check an AUTHENTICATE message against a known password. */
export function verifyAuthenticate(
  message: Buffer,
  serverChallenge: Buffer,
  password: string,
): {
  user: string;
  domain: string;
  exportedSessionKey: Buffer;
  flags: number;
  targetInfo: AvPair[];
} {
  if (
    message.length < 88 ||
    !message.subarray(0, 8).equals(SIGNATURE) ||
    message.readUInt32LE(8) !== 3
  ) {
    throw new NtlmError("not an AUTHENTICATE message");
  }
  const ntResponse = readSecBuf(message, 20);
  const domain = readSecBuf(message, 28).toString("utf16le");
  const user = readSecBuf(message, 36).toString("utf16le");
  const encryptedKey = readSecBuf(message, 52);
  const flags = message.readUInt32LE(60);
  const responseKey = ntowfv2(password, user, domain);
  const proof = ntResponse.subarray(0, 16);
  const temp = ntResponse.subarray(16);
  if (!hmacMd5(responseKey, serverChallenge, temp).equals(proof)) {
    throw new NtlmError("wrong password");
  }
  const sessionBaseKey = hmacMd5(responseKey, proof);
  const exportedSessionKey =
    flags & NTLM_FLAGS.KEY_EXCH ? rc4(sessionBaseKey, encryptedKey) : sessionBaseKey;
  const targetInfo = parseAvPairs(temp.subarray(28));
  return { user, domain, exportedSessionKey, flags, targetInfo };
}
