import { describe, expect, it } from "vitest";
import { ConnectionInputSchema } from "@pitikaconsole/shared";
import { AuditLog } from "../audit/audit-log.js";
import { openDatabase } from "../db/index.js";
import { migrateLegacyWebConnections } from "../db/legacy-web.js";
import { HttpError } from "../lib/errors.js";
import { FAST_KDF } from "../test/helpers.js";
import { Vault, VaultLockedError } from "../vault/vault.js";
import { runInVaultSession } from "../vault/scope.js";
import { insertTestUser } from "../test/helpers.js";
import { InventoryRepository } from "./repository.js";

const base = { tags: [], groupId: null, osType: "linux" as const, notes: null, favorite: false };
const ssh = (port?: number) =>
  ConnectionInputSchema.parse({ protocol: "ssh", ...(port ? { port } : {}) });

function fixture() {
  const { db, close } = openDatabase(":memory:");
  return { db, close, repo: new InventoryRepository(db) };
}

describe("migrations", () => {
  it("apply cleanly to a fresh database and create every table", () => {
    const { db, close } = openDatabase(":memory:");
    const tables = (
      db.$client
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all() as {
        name: string;
      }[]
    ).map((row) => row.name);
    expect(tables).toEqual(
      expect.arrayContaining([
        "audit_log",
        "connections",
        "credentials",
        "devices",
        "groups",
        "sessions",
        "users",
        "vault_meta",
        "app_settings",
        "session_recordings",
      ]),
    );
    expect(db.$client.pragma("foreign_keys", { simple: true })).toBe(1);
    close();
  });

  it("make the audit log append-only", () => {
    const { db, close } = openDatabase(":memory:");
    const audit = new AuditLog(db);
    audit.record({ action: "login", result: "success", username: "admin" });
    expect(() => db.$client.prepare("UPDATE audit_log SET action = 'x'").run()).toThrow(
      /append-only/,
    );
    expect(() => db.$client.prepare("DELETE FROM audit_log").run()).toThrow(/append-only/);
    expect(audit.list({ limit: 10 }).items).toHaveLength(1);
    close();
  });
});

describe("InventoryRepository", () => {
  it("creates, filters and searches devices", () => {
    const { repo, close } = fixture();
    const lab = repo.createGroup({ name: "Lab", parentId: null });
    const rack = repo.createGroup({ name: "Rack 1", parentId: lab.id });
    repo.createDevice(
      { ...base, name: "pve-01", host: "192.168.1.10", tags: ["proxmox", "lab"], groupId: rack.id },
      [ssh()],
    );
    repo.createDevice(
      { ...base, name: "nas", host: "nas.home.arpa", tags: ["storage"], favorite: true },
      [],
    );
    repo.createDevice({ ...base, name: "100%_odd", host: "10.0.0.5" }, []);

    expect(repo.listDevices().map((d) => d.name)).toEqual(["100%_odd", "nas", "pve-01"]);
    expect(repo.listDevices({ tag: "proxmox" }).map((d) => d.name)).toEqual(["pve-01"]);
    expect(repo.listDevices({ group: rack.id }).map((d) => d.name)).toEqual(["pve-01"]);
    // Filtering by a parent group includes its sub-groups.
    expect(repo.listDevices({ group: lab.id }).map((d) => d.name)).toEqual(["pve-01"]);
    expect(repo.listDevices({ favorite: true }).map((d) => d.name)).toEqual(["nas"]);
    expect(repo.listDevices({ query: "home.arpa" }).map((d) => d.name)).toEqual(["nas"]);
    // LIKE wildcards in the search text are literal.
    expect(repo.listDevices({ query: "%" }).map((d) => d.name)).toEqual(["100%_odd"]);
    close();
  });

  it("applies protocol default ports and validated options", () => {
    const { repo, close } = fixture();
    const device = repo.createDevice({ ...base, name: "win", host: "10.0.0.9" }, [
      ConnectionInputSchema.parse({ protocol: "rdp" }),
    ]);
    const [rdp] = device.connections;
    expect(rdp).toMatchObject({ protocol: "rdp", port: 3389 });
    expect(rdp?.options).toMatchObject({ security: "any", ignoreCert: false });
    expect(() => ConnectionInputSchema.parse({ protocol: "rdp", options: { bogus: 1 } })).toThrow();

    const updated = repo.updateConnection(rdp?.id ?? "", { protocol: "vnc" });
    expect(updated.protocol).toBe("vnc");
    // The port followed the protocol default, so it moves to the new protocol's default.
    expect(updated.port).toBe(5900);
    close();
  });

  it("protects group structure", () => {
    const { repo, close } = fixture();
    const a = repo.createGroup({ name: "A", parentId: null });
    const b = repo.createGroup({ name: "B", parentId: a.id });
    expect(() => repo.createGroup({ name: "a", parentId: null })).toThrow(HttpError);
    expect(() => repo.updateGroup(a.id, { parentId: b.id })).toThrow(/cycle|inside itself/i);
    expect(() => repo.deleteGroup(a.id)).toThrow(/not empty|sub-groups|contains/i);
    repo.deleteGroup(b.id);
    repo.deleteGroup(a.id);
    expect(repo.listGroups()).toEqual([]);
    close();
  });

  it("cascades connection deletes with the device", () => {
    const { repo, db, close } = fixture();
    const device = repo.createDevice({ ...base, name: "pi", host: "10.0.0.2" }, [ssh(), ssh(2222)]);
    expect(repo.statusTargets()).toEqual([
      expect.objectContaining({ deviceId: device.id, port: 22 }),
    ]);
    repo.deleteDevice(device.id);
    expect(db.$client.prepare("SELECT COUNT(*) AS n FROM connections").get()).toEqual({ n: 0 });
    expect(() => repo.getDevice(device.id)).toThrow(HttpError);
    close();
  });

  it("encrypts credential secrets, returns metadata only and requires an unlocked vault", async () => {
    const { repo, db, close } = fixture();
    const vault = new Vault({ db, kdfParams: FAST_KDF, idleTimeoutMs: 0 });
    insertTestUser(db, "u1");
    await vault.initialize("u1", "s1", "Master password 123!");
    runInVaultSession("s1", () => {
      const credential = repo.createCredential(
        {
          label: "root@pve",
          username: "root",
          secretType: "password",
          secret: "hunter2-very-secret",
        },
        vault,
      );
      expect(credential).not.toHaveProperty("secret");
      expect(JSON.stringify(credential)).not.toContain("hunter2");
      const raw = db.$client.prepare("SELECT secret_blob FROM credentials").get() as {
        secret_blob: Buffer;
      };
      expect(raw.secret_blob.toString("latin1")).not.toContain("hunter2");
      expect(repo.revealSecretForServerUse(credential.id, vault).secret).toBe(
        "hunter2-very-secret",
      );

      // Linked connections lose the credential (set null) when it is deleted.
      const device = repo.createDevice({ ...base, name: "pve", host: "10.0.0.3" }, [
        ConnectionInputSchema.parse({ protocol: "ssh", credentialId: credential.id }),
      ]);
      expect(device.connections[0]?.credentialId).toBe(credential.id);

      vault.lock("manual");
      expect(() =>
        repo.createCredential(
          { label: "x", username: null, secretType: "token", secret: "t" },
          vault,
        ),
      ).toThrow(VaultLockedError);
      // Metadata edits work while locked; secret changes do not.
      expect(
        repo.updateCredential(credential.id, { label: "root@pve-01" }, vault).credential.label,
      ).toBe("root@pve-01");
      expect(() => repo.updateCredential(credential.id, { secret: "new" }, vault)).toThrow(
        VaultLockedError,
      );

      repo.deleteCredential(credential.id);
      expect(repo.getDevice(device.id).connections[0]?.credentialId).toBeNull();
    });
    close();
  });

  it("rejects connections that point at a missing credential", () => {
    const { repo, close } = fixture();
    expect(() =>
      repo.createDevice({ ...base, name: "x", host: "10.0.0.4" }, [
        ConnectionInputSchema.parse({
          protocol: "ssh",
          credentialId: "0190a0a0-0000-7000-8000-000000000000",
        }),
      ]),
    ).toThrow(HttpError);
    close();
  });
});

describe("web connections", () => {
  it("status checks probe the web target's own host and port", () => {
    const { repo, close } = fixture();
    const device = repo.createDevice({ ...base, name: "dash", host: "10.10.9.175" }, [
      ConnectionInputSchema.parse({
        protocol: "web",
        port: 3001,
        options: { scheme: "http", startPage: "/login" },
      }),
    ]);
    const other = repo.createDevice({ ...base, name: "nas", host: "10.0.0.5" }, [
      ConnectionInputSchema.parse({
        protocol: "web",
        options: { scheme: "https", host: "nas.lan" },
      }),
    ]);
    const targets = repo.statusTargets();
    expect(targets.find((t) => t.deviceId === device.id)).toMatchObject({
      host: "10.10.9.175",
      port: 3001,
    });
    expect(targets.find((t) => t.deviceId === other.id)).toMatchObject({
      host: "nas.lan",
      port: 443,
    });
    close();
  });

  it("checks Docker over SSH on its SSH port and Docker over TLS on its own port", () => {
    const { repo, close } = fixture();
    const device = repo.createDevice({ ...base, name: "nms", host: "10.0.0.7" }, [
      ssh(2222),
      ConnectionInputSchema.parse({ protocol: "docker" }),
    ]);
    const tls = repo.createDevice({ ...base, name: "dock", host: "10.0.0.8" }, [
      ConnectionInputSchema.parse({ protocol: "docker", options: { mode: "tcp-tls" } }),
    ]);
    const lonely = repo.createDevice({ ...base, name: "nossh", host: "10.0.0.9" }, [
      ConnectionInputSchema.parse({ protocol: "docker" }),
    ]);
    const targets = repo.monitorTargets();
    const docker = (id: string) =>
      targets.find((t) => t.deviceId === id)?.services.find((s) => s.protocol === "docker");
    expect(docker(device.id)).toMatchObject({ host: "10.0.0.7", port: 2222 });
    expect(docker(tls.id)).toMatchObject({ host: "10.0.0.8", port: 2376 });
    expect(docker(lonely.id)).toBeUndefined();
    close();
  });

  it("start-up fix rewrites older single-URL rows to the current format", () => {
    const { db, repo, close } = fixture();
    const device = repo.createDevice({ ...base, name: "dash", host: "10.10.9.175" }, [ssh()]);
    // Simulate a row saved by an older version (bypassing today's normalisation).
    db.$client
      .prepare(
        "INSERT INTO connections (id, device_id, protocol, port, credential_id, options_json, created_at) VALUES (?, ?, 'web', 443, NULL, ?, ?)",
      )
      .run(
        "01900000-0000-7000-8000-000000000001",
        device.id,
        JSON.stringify({ url: "http://10.10.9.175:3001/#/home", hostHeader: "dashboard" }),
        new Date().toISOString(),
      );
    expect(migrateLegacyWebConnections(db)).toBe(1);
    expect(migrateLegacyWebConnections(db)).toBe(0);
    const fixed = repo.getConnection("01900000-0000-7000-8000-000000000001");
    expect(fixed.port).toBe(3001);
    expect(fixed.options).toEqual({
      hostHeader: "dashboard",
      scheme: "http",
      host: "10.10.9.175",
      startPage: "/#/home",
    });
    close();
  });
});
