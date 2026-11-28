import { createHash } from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import type { HostKey } from "@pitikaconsole/shared";
import type { Db } from "../db/index.js";
import { sshHostKeys } from "../db/schema.js";
import type { SshHostKeyRow } from "../db/schema.js";
import { notFound } from "../lib/errors.js";
import { nowIso, uuidv7 } from "../lib/ids.js";

/** OpenSSH-style SHA-256 fingerprint of a raw public key blob: "SHA256:<base64, no padding>". */
export function fingerprintOf(key: Buffer): string {
  return `SHA256:${createHash("sha256").update(key).digest("base64").replace(/=+$/, "")}`;
}

/** Key type from the SSH wire format (first length-prefixed string), e.g. "ssh-ed25519". */
export function keyAlgorithmOf(key: Buffer): string {
  if (key.length < 4) return "unknown";
  const length = key.readUInt32BE(0);
  if (length < 1 || length > 64 || key.length < 4 + length) return "unknown";
  const name = key.subarray(4, 4 + length).toString("ascii");
  return /^[a-z0-9@._-]+$/i.test(name) ? name : "unknown";
}

/** Hosts are compared case-insensitively; IPv6 brackets are dropped. */
export function normalizeHost(host: string): string {
  return host
    .trim()
    .replace(/^\[(.*)\]$/, "$1")
    .toLowerCase();
}

export type HostKeyCheck =
  | { status: "trusted"; record: HostKey }
  | { status: "unknown"; algorithm: string; fingerprint: string }
  | { status: "mismatch"; record: HostKey; algorithm: string; fingerprint: string };

function toHostKey(row: SshHostKeyRow): HostKey {
  return {
    id: row.id,
    host: row.host,
    port: row.port,
    deviceId: row.deviceId,
    algorithm: row.algorithm,
    fingerprint: row.fingerprint,
    createdAt: row.createdAt,
    lastSeenAt: row.lastSeenAt,
  };
}

/**
 * Trust-on-first-use store, one key per host:port (like ~/.ssh/known_hosts). A different key,
 * including a different key type, for a known host:port is a mismatch and the connection is
 * refused; only an admin can forget the stored key.
 */
export class HostKeyStore {
  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
  ) {}

  private row(host: string, port: number): SshHostKeyRow | undefined {
    return this.db
      .select()
      .from(sshHostKeys)
      .where(and(eq(sshHostKeys.host, normalizeHost(host)), eq(sshHostKeys.port, port)))
      .get();
  }

  check(host: string, port: number, key: Buffer): HostKeyCheck {
    const algorithm = keyAlgorithmOf(key);
    const fingerprint = fingerprintOf(key);
    const row = this.row(host, port);
    if (row === undefined) return { status: "unknown", algorithm, fingerprint };
    const stored = Buffer.from(row.keyBase64, "base64");
    if (stored.equals(key)) {
      const lastSeenAt = nowIso(this.now());
      this.db.update(sshHostKeys).set({ lastSeenAt }).where(eq(sshHostKeys.id, row.id)).run();
      return { status: "trusted", record: toHostKey({ ...row, lastSeenAt }) };
    }
    return { status: "mismatch", record: toHostKey(row), algorithm, fingerprint };
  }

  /** Store a key the user accepted. Refuses to overwrite an existing, different key. */
  trust(host: string, port: number, key: Buffer, deviceId: string | null): HostKey {
    const existing = this.row(host, port);
    if (existing !== undefined) {
      if (Buffer.from(existing.keyBase64, "base64").equals(key)) return toHostKey(existing);
      throw new Error("A different host key is already trusted for this host");
    }
    const now = nowIso(this.now());
    const row: SshHostKeyRow = {
      id: uuidv7(this.now()),
      host: normalizeHost(host),
      port,
      deviceId,
      algorithm: keyAlgorithmOf(key),
      keyBase64: key.toString("base64"),
      fingerprint: fingerprintOf(key),
      createdAt: now,
      lastSeenAt: now,
    };
    this.db.insert(sshHostKeys).values(row).run();
    return toHostKey(row);
  }

  list(): HostKey[] {
    return this.db
      .select()
      .from(sshHostKeys)
      .orderBy(asc(sshHostKeys.host), asc(sshHostKeys.port))
      .all()
      .map(toHostKey);
  }

  delete(id: string): HostKey {
    const row = this.db.select().from(sshHostKeys).where(eq(sshHostKeys.id, id)).get();
    if (row === undefined) throw notFound("Host key not found");
    this.db.delete(sshHostKeys).where(eq(sshHostKeys.id, id)).run();
    return toHostKey(row);
  }
}
