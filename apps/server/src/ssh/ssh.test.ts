import { describe, expect, it } from "vitest";
import type { Connection, Credential, Device } from "@pitikaconsole/shared";
import { openDatabase } from "../db/index.js";
import { FakeClock } from "../test/helpers.js";
import { HostKeyStore, fingerprintOf, keyAlgorithmOf, normalizeHost } from "./host-keys.js";
import { SshConfigError, attachSecrets, resolveSshPlan } from "./params.js";
import type { SshInventoryView } from "./params.js";
import {
  contentDisposition,
  entryTypeOf,
  permissionString,
  sanitizeRemoteName,
  sanitizeRemotePath,
} from "./sftp-paths.js";
import { TunnelTokenStore } from "./tunnel-tokens.js";

/** A wire-format key blob: string(type) + string(payload). */
function keyBlob(type: string, payload: string): Buffer {
  const name = Buffer.from(type);
  const body = Buffer.from(payload);
  const out = Buffer.alloc(8 + name.length + body.length);
  out.writeUInt32BE(name.length, 0);
  name.copy(out, 4);
  out.writeUInt32BE(body.length, 4 + name.length);
  body.copy(out, 8 + name.length);
  return out;
}

describe("TunnelTokenStore", () => {
  it("returns the bound value exactly once", () => {
    const store = new TunnelTokenStore<string>(30_000);
    const { token } = store.issue("session-1");
    expect(token.length).toBeGreaterThanOrEqual(32);
    expect(store.consume(token)).toBe("session-1");
    expect(store.consume(token)).toBeNull();
  });

  it("rejects expired, unknown and malformed tokens", () => {
    const clock = new FakeClock();
    const store = new TunnelTokenStore<string>(30_000, clock.now);
    const { token } = store.issue("s");
    clock.advance(30_001);
    expect(store.consume(token)).toBeNull();
    expect(store.consume("x".repeat(43))).toBeNull();
    expect(store.consume("short")).toBeNull();
    expect(store.consume("y".repeat(500))).toBeNull();
  });

  it("can revoke tokens for a closed session", () => {
    const store = new TunnelTokenStore<string>();
    const a = store.issue("a");
    const b = store.issue("b");
    store.revokeWhere((value) => value === "a");
    expect(store.consume(a.token)).toBeNull();
    expect(store.consume(b.token)).toBe("b");
  });
});

describe("host key helpers", () => {
  it("formats OpenSSH SHA256 fingerprints without padding", () => {
    // sha256("") in base64 is 47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=
    expect(fingerprintOf(Buffer.alloc(0))).toBe(
      "SHA256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU",
    );
  });

  it("reads the key type from the wire format", () => {
    expect(keyAlgorithmOf(keyBlob("ssh-ed25519", "abc"))).toBe("ssh-ed25519");
    expect(keyAlgorithmOf(Buffer.from([0, 0, 0]))).toBe("unknown");
    expect(keyAlgorithmOf(Buffer.from([0, 0, 1, 0, 65]))).toBe("unknown");
  });

  it("normalises hosts", () => {
    expect(normalizeHost(" PITIKA-Host ")).toBe("pitika-host");
    expect(normalizeHost("[::1]")).toBe("::1");
  });
});

describe("HostKeyStore (trust on first use)", () => {
  const setup = () => {
    const database = openDatabase(":memory:");
    return { store: new HostKeyStore(database.db), close: database.close };
  };

  it("is unknown first, trusted after trust(), and a mismatch for a different key", () => {
    const { store, close } = setup();
    const key = keyBlob("ssh-ed25519", "first");
    expect(store.check("192.168.1.129", 22, key).status).toBe("unknown");
    const saved = store.trust("192.168.1.129", 22, key, null);
    expect(saved.fingerprint).toBe(fingerprintOf(key));
    expect(saved.algorithm).toBe("ssh-ed25519");
    expect(store.check("192.168.1.129", 22, key).status).toBe("trusted");

    const other = keyBlob("ssh-ed25519", "second");
    const check = store.check("192.168.1.129", 22, other);
    expect(check.status).toBe("mismatch");
    if (check.status === "mismatch") {
      expect(check.record.fingerprint).toBe(fingerprintOf(key));
      expect(check.fingerprint).toBe(fingerprintOf(other));
    }
    // A different key type for the same host:port is also a mismatch (no silent downgrade).
    expect(store.check("192.168.1.129", 22, keyBlob("ssh-rsa", "x")).status).toBe("mismatch");
    // Another port is another target.
    expect(store.check("192.168.1.129", 2222, other).status).toBe("unknown");
    close();
  });

  it("refuses to overwrite a trusted key and forgets it on delete", () => {
    const { store, close } = setup();
    const key = keyBlob("ssh-ed25519", "one");
    const saved = store.trust("Host.Example", 22, key, null);
    expect(() => store.trust("host.example", 22, keyBlob("ssh-ed25519", "two"), null)).toThrow();
    expect(store.list().map((k) => k.host)).toEqual(["host.example"]);
    store.delete(saved.id);
    expect(store.list()).toEqual([]);
    expect(() => store.delete(saved.id)).toThrow("not found");
    close();
  });
});

describe("SFTP path sanitising", () => {
  const home = "/home/alice";

  it("expands ~ and resolves relative paths against home", () => {
    expect(sanitizeRemotePath("~", home)).toBe("/home/alice");
    expect(sanitizeRemotePath("~/docs", home)).toBe("/home/alice/docs");
    expect(sanitizeRemotePath("docs/../notes", home)).toBe("/home/alice/notes");
    expect(sanitizeRemotePath(".", home)).toBe("/home/alice");
  });

  it("normalises absolute paths", () => {
    expect(sanitizeRemotePath("/etc//ssh/", home)).toBe("/etc/ssh");
    expect(sanitizeRemotePath("/../../etc", home)).toBe("/etc");
    expect(sanitizeRemotePath("/", home)).toBe("/");
  });

  it("refuses control characters, empty and very long paths", () => {
    expect(() => sanitizeRemotePath("/tmp/a\u0000b", home)).toThrow("control characters");
    expect(() => sanitizeRemotePath("/tmp/a\nb", home)).toThrow("control characters");
    expect(() => sanitizeRemotePath("/tmp/\u001b[31m", home)).toThrow("control characters");
    expect(() => sanitizeRemotePath("", home)).toThrow("required");
    expect(() => sanitizeRemotePath(`/${"a".repeat(5000)}`, home)).toThrow("too long");
  });

  it("accepts only single names for new files", () => {
    expect(sanitizeRemoteName("report.txt")).toBe("report.txt");
    for (const bad of ["", ".", "..", "a/b", "x\u0000", "n".repeat(256), 5]) {
      expect(() => sanitizeRemoteName(bad)).toThrow();
    }
  });

  it("formats modes and download names", () => {
    expect(permissionString(0o100644)).toBe("rw-r--r--");
    expect(permissionString(0o040755)).toBe("rwxr-xr-x");
    expect(permissionString(undefined)).toBeNull();
    expect(entryTypeOf(0o040755)).toBe("directory");
    expect(entryTypeOf(0o100644)).toBe("file");
    expect(entryTypeOf(0o120777)).toBe("symlink");
    expect(entryTypeOf(0o020666)).toBe("other");
    expect(contentDisposition('we"ird\\näme.txt')).toBe(
      `attachment; filename="we_ird_n_me.txt"; filename*=UTF-8''we%22ird%5Cn%C3%A4me.txt`,
    );
  });
});

describe("SSH parameter builder", () => {
  const ids = {
    device: "0190e4a0-0000-7000-8000-000000000001",
    jumpDevice: "0190e4a0-0000-7000-8000-000000000002",
    conn: "0190e4a0-0000-7000-8000-000000000011",
    jumpConn: "0190e4a0-0000-7000-8000-000000000012",
    pw: "0190e4a0-0000-7000-8000-000000000021",
    key: "0190e4a0-0000-7000-8000-000000000022",
    token: "0190e4a0-0000-7000-8000-000000000023",
    nouser: "0190e4a0-0000-7000-8000-000000000024",
  };
  const ts = "2026-11-28T12:00:00.000Z";
  const device = (id: string, name: string, host: string): Device => ({
    id,
    name,
    host,
    tags: [],
    groupId: null,
    osType: "linux",
    notes: null,
    favorite: false,
    connections: [],
    createdAt: ts,
    updatedAt: ts,
  });
  const credential = (
    id: string,
    secretType: Credential["secretType"],
    username: string | null,
  ): Credential => ({
    id,
    label: `cred-${id.slice(-2)}`,
    username,
    secretType,
    hasPassphrase: secretType === "key",
    createdAt: ts,
    updatedAt: ts,
  });
  const connection = (
    id: string,
    deviceId: string,
    credentialId: string | null,
    options: Record<string, unknown> = {},
    protocol: Connection["protocol"] = "ssh",
  ): Connection => ({
    id,
    deviceId,
    protocol,
    port: 22,
    credentialId,
    signIn: "shared",
    adUsernameFormat: null,
    adDomain: null,
    options: { keepaliveSeconds: 30, term: "xterm-256color", ...options },
    createdAt: ts,
  });

  const view = (connections: Connection[]): SshInventoryView => {
    const devices = [
      device(ids.device, "pitika-host", "192.168.1.129"),
      device(ids.jumpDevice, "bastion", "10.0.0.1"),
    ];
    const credentials = [
      credential(ids.pw, "password", "admin"),
      credential(ids.key, "key", "deploy"),
      credential(ids.token, "token", "x"),
      credential(ids.nouser, "password", null),
    ];
    const find = <T extends { id: string }>(list: T[], id: string): T => {
      const found = list.find((item) => item.id === id);
      if (found === undefined) throw new Error("not found");
      return found;
    };
    return {
      getConnection: (id) => find(connections, id),
      getDevice: (id) => find(devices, id),
      getCredential: (id) => find(credentials, id),
    };
  };

  it("builds a direct password hop and attaches the secret only on request", () => {
    const target = connection(ids.conn, ids.device, ids.pw);
    const v = view([target]);
    const plan = resolveSshPlan(v, target);
    expect(plan.target).toMatchObject({
      host: "192.168.1.129",
      port: 22,
      username: "admin",
      label: "pitika-host (192.168.1.129:22)",
    });
    expect(JSON.stringify(plan)).not.toContain("hunter2");
    expect(plan.jump).toBeNull();
    expect(plan.keepaliveMs).toBe(30_000);
    const withSecrets = attachSecrets(v, plan, () => ({ secret: "hunter2", passphrase: null }));
    expect(withSecrets.target.auth).toEqual({ type: "password", password: "hunter2" });
    expect("credentialId" in withSecrets.target).toBe(false);
  });

  it("uses private keys with their passphrase", () => {
    const target = connection(ids.conn, ids.device, ids.key);
    const v = view([target]);
    const plan = attachSecrets(v, resolveSshPlan(v, target), () => ({
      secret: "-----BEGIN OPENSSH PRIVATE KEY-----",
      passphrase: "pp",
    }));
    expect(plan.target.auth).toEqual({
      type: "key",
      privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----",
      passphrase: "pp",
    });
    expect(plan.target.username).toBe("deploy");
  });

  it("resolves a jump host by connection reference and inline", () => {
    const jump = connection(ids.jumpConn, ids.jumpDevice, ids.key);
    const target = connection(ids.conn, ids.device, ids.pw, {
      jumpHost: { connectionId: ids.jumpConn },
    });
    const plan = resolveSshPlan(view([target, jump]), target);
    expect(plan.jump).toMatchObject({
      host: "10.0.0.1",
      port: 22,
      username: "deploy",
      deviceId: ids.jumpDevice,
    });

    const inline = connection(ids.conn, ids.device, ids.pw, {
      jumpHost: { host: "bastion.lan", port: 2222, username: "jumper", credentialId: ids.key },
    });
    const inlinePlan = resolveSshPlan(view([inline]), inline);
    expect(inlinePlan.jump).toMatchObject({
      host: "bastion.lan",
      port: 2222,
      username: "jumper",
      deviceId: null,
      label: "bastion.lan:2222",
    });
  });

  it("explains configuration problems", () => {
    const cases: [Connection, Connection[], RegExp][] = [
      [connection(ids.conn, ids.device, null), [], /no saved credential/],
      [connection(ids.conn, ids.device, ids.token), [], /token credential/],
      [connection(ids.conn, ids.device, ids.nouser), [], /no username/],
      [connection(ids.conn, ids.device, ids.pw, {}, "rdp"), [], /not SSH/],
      [
        connection(ids.conn, ids.device, ids.pw, { jumpHost: { connectionId: ids.conn } }),
        [],
        /own jump host/,
      ],
      [
        connection(ids.conn, ids.device, ids.pw, { jumpHost: { connectionId: ids.jumpConn } }),
        [
          connection(ids.jumpConn, ids.jumpDevice, ids.pw, {
            jumpHost: { host: "x.lan", credentialId: ids.pw },
          }),
        ],
        /Only one hop/,
      ],
      [
        connection(ids.conn, ids.device, ids.pw, { jumpHost: { connectionId: ids.jumpConn } }),
        [connection(ids.jumpConn, ids.jumpDevice, ids.pw, { url: "http://x" }, "web")],
        /must be an SSH connection/,
      ],
      [
        connection(ids.conn, ids.device, ids.pw, { jumpHost: { host: "x.lan" } }),
        [],
        /jump host has no saved credential/i,
      ],
    ];
    for (const [target, others, message] of cases) {
      expect(() => resolveSshPlan(view([target, ...others]), target)).toThrow(SshConfigError);
      expect(() => resolveSshPlan(view([target, ...others]), target)).toThrow(message);
    }
  });
});
