// PitikaEngine as the default engine for NEW connections (2026-12-12), through the whole server.
// Uses the FAKE engine script (src/test/fake-pitika-engine.mjs), not the real engine: these cases
// check which engine a connection is stored with and routed to, not what the engine draws.
import { chmodSync, copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { AuditPageSchema, CSV_TEMPLATE } from "@pitikaconsole/shared";
import type { ImportPreviewResponse } from "@pitikaconsole/shared";
import type { TestClient } from "../test/helpers.js";
import { FakeClock, login, setupAdmin, testApp } from "../test/helpers.js";

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

function fakeEngineBinary(): string {
  const dir = mkdtempSync(join(tmpdir(), "pitika-fake-engine-"));
  cleanup.push(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const target = join(dir, "pitika-engine");
  copyFileSync(fileURLToPath(new URL("../test/fake-pitika-engine.mjs", import.meta.url)), target);
  chmodSync(target, 0o755);
  return target;
}

interface Harness {
  app: FastifyInstance;
  admin: TestClient;
  clock: FakeClock;
}

async function harness(): Promise<Harness> {
  const clock = new FakeClock();
  const app = await testApp({
    now: clock.now,
    env: { PITIKA_PITIKAENGINE_PATH: fakeEngineBinary() },
  });
  cleanup.push(() => app.close());
  const { client: admin } = await setupAdmin(app, clock);
  return { app, admin, clock };
}

interface StoredConnection {
  id: string;
  protocol: string;
  options: Record<string, unknown>;
}

async function createDevice(
  admin: TestClient,
  name: string,
  connections: { protocol: string; options?: Record<string, unknown> }[],
): Promise<{ id: string; connections: StoredConnection[] }> {
  const response = await admin.post("/api/v1/devices", {
    name,
    host: "127.0.0.1",
    osType: "linux",
    connections,
  });
  expect(response.statusCode, response.body).toBe(201);
  return response.json<{ id: string; connections: StoredConnection[] }>();
}

/** A connection saved before this change: no Engine option at all (written straight to the DB). */
async function legacyConnection(h: Harness, protocol: "telnet" | "vnc" | "rdp", security?: string) {
  const device = await createDevice(h.admin, `legacy-${protocol}`, [
    { protocol, options: security ? { security } : {} },
  ]);
  const id = device.connections[0]?.id ?? "";
  const options = security ? JSON.stringify({ security }) : "{}";
  h.app.ctx.db.$client
    .prepare("UPDATE connections SET options_json = ? WHERE id = ?")
    .run(options, id);
  return { deviceId: device.id, id };
}

async function sessionEngine(admin: TestClient, connectionId: string): Promise<string | undefined> {
  const response = await admin.post("/api/v1/sessions", { connectionId });
  expect(response.statusCode, response.body).toBe(201);
  const body = response.json<{ session: { id: string; engine?: string } }>();
  await admin.delete(`/api/v1/sessions/${body.session.id}`);
  return body.session.engine;
}

describe("PitikaEngine default for new connections (FAKE engine)", () => {
  it("stores PitikaEngine explicitly on new Telnet/VNC/RDP connections; SSH/web untouched", async () => {
    const h = await harness();
    const settings = await h.admin.get("/api/v1/settings");
    expect(settings.json()).toMatchObject({ settings: { engine: { defaultEngine: "pitika" } } });

    const device = await createDevice(h.admin, "box", [
      { protocol: "telnet" },
      { protocol: "vnc" },
      { protocol: "rdp" },
      { protocol: "ssh" },
      { protocol: "vnc", options: { engine: "classic" } },
    ]);
    expect(device.connections.map((c) => c.options.engine)).toEqual([
      "pitika",
      "pitika",
      "pitika",
      undefined,
      "classic",
    ]);
    // A connection added later to an existing device gets the default too.
    const added = await h.admin.post(`/api/v1/devices/${device.id}/connections`, {
      protocol: "rdp",
    });
    expect(added.statusCode, added.body).toBe(201);
    expect(added.json<StoredConnection>().options.engine).toBe("pitika");
    // …and opens on PitikaEngine.
    expect(await sessionEngine(h.admin, device.connections[0]?.id ?? "")).toBe("pitika");
  });

  it("keeps an existing connection without the option on Classic, also after an edit", async () => {
    const h = await harness();
    const legacy = await legacyConnection(h, "telnet");
    expect(await sessionEngine(h.admin, legacy.id)).toBeUndefined();
    const device = (await h.admin.get(`/api/v1/devices/${legacy.deviceId}`)).json<{
      connections: StoredConnection[];
    }>();
    expect(device.connections[0]?.options).toEqual({});
    const edited = await h.admin.patch(`/api/v1/connections/${legacy.id}`, {
      options: { fontSize: 14 },
    });
    expect(edited.statusCode, edited.body).toBe(200);
    expect(edited.json<StoredConnection>().options).toMatchObject({ fontSize: 14 });
    expect(edited.json<StoredConnection>().options).not.toHaveProperty("engine");
    expect(await sessionEngine(h.admin, legacy.id)).toBeUndefined();
  });

  it("the setting switches the default to Classic, and only admins may change it", async () => {
    const h = await harness();
    const saved = await h.admin.put("/api/v1/settings", { engine: { defaultEngine: "classic" } });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json()).toMatchObject({ settings: { engine: { defaultEngine: "classic" } } });
    const device = await createDevice(h.admin, "box", [
      { protocol: "rdp" },
      { protocol: "telnet" },
    ]);
    expect(device.connections.map((c) => c.options.engine)).toEqual(["classic", "classic"]);
    expect(await sessionEngine(h.admin, device.connections[1]?.id ?? "")).toBeUndefined();

    const audit = AuditPageSchema.parse((await h.admin.get("/api/v1/audit?limit=50")).json());
    expect(audit.items.find((e) => e.action === "settings.update")?.detail).toMatchObject({
      engine: { defaultEngine: "classic" },
    });

    await h.admin.post("/api/v1/users", {
      username: "oper1",
      password: "Operator password 2026!",
      role: "operator",
    });
    const operator = await login(h.app, "oper1", "Operator password 2026!", h.clock);
    const refused = await operator.put("/api/v1/settings", { engine: { defaultEngine: "pitika" } });
    expect(refused.statusCode).toBe(403);
    expect(
      (await h.admin.get("/api/v1/settings")).json<{ settings: { engine: unknown } }>().settings
        .engine,
    ).toEqual({ defaultEngine: "classic" });
  });

  it("imports (and so discovery, which commits through the importer) follow the setting", async () => {
    const h = await harness();
    const text = `${CSV_TEMPLATE}desk-pc,192.168.1.20,Office,windows,,true,,vnc,5900,,\r\n`;
    const commit = async () => {
      const preview = await h.admin.post("/api/v1/import/preview", {
        format: "csv",
        files: [{ name: "hosts.csv", text }],
      });
      expect(preview.statusCode, preview.body).toBe(200);
      const previewOnly = new Set([
        "key",
        "errors",
        "warnings",
        "duplicateOf",
        "duplicateInImport",
      ]);
      const devices = preview
        .json<ImportPreviewResponse>()
        .rows.map((row) =>
          Object.fromEntries(Object.entries(row).filter(([k]) => !previewOnly.has(k))),
        );
      const committed = await h.admin.post("/api/v1/import/commit", { source: "csv", devices });
      expect(committed.statusCode, committed.body).toBe(200);
      const list = (await h.admin.get("/api/v1/devices")).json<{
        items: { name: string; connections: StoredConnection[] }[];
      }>();
      return list.items.find((d) => d.name === "desk-pc")?.connections ?? [];
    };
    const first = await commit();
    expect(first.map((c) => [c.protocol, c.options.engine])).toEqual([
      ["rdp", "pitika"],
      ["vnc", "pitika"],
    ]);

    // With Classic as the default, a fresh import gets Classic.
    for (const d of (await h.admin.get("/api/v1/devices")).json<{ items: { id: string }[] }>()
      .items) {
      await h.admin.delete(`/api/v1/devices/${d.id}`);
    }
    await h.admin.put("/api/v1/settings", { engine: { defaultEngine: "classic" } });
    const second = await commit();
    expect(second.map((c) => c.options.engine)).toEqual(["classic", "classic"]);
  });

  it("switches existing connections only on request, skipping Security mode RDP, with audit", async () => {
    const h = await harness();
    await legacyConnection(h, "telnet");
    await legacyConnection(h, "vnc");
    const rdpSecurity = await legacyConnection(h, "rdp", "rdp");
    const kept = await createDevice(h.admin, "kept", [
      { protocol: "rdp", options: { engine: "classic" } },
    ]);
    const ssh = await createDevice(h.admin, "ssh-box", [{ protocol: "ssh" }]);

    const preview = await h.admin.post("/api/v1/engine/switch-existing", { apply: false });
    expect(preview.statusCode, preview.body).toBe(200);
    // Telnet + VNC + the explicit-Classic RDP; the Security "RDP" one stays.
    expect(preview.json()).toEqual({ switched: 3, skipped: 1, applied: false });
    // Counting changed nothing and wrote no audit entry.
    const before = AuditPageSchema.parse((await h.admin.get("/api/v1/audit?limit=200")).json());
    expect(before.items.some((e) => e.action === "engine.switch_existing")).toBe(false);

    const applied = await h.admin.post("/api/v1/engine/switch-existing", { apply: true });
    expect(applied.json()).toEqual({ switched: 3, skipped: 1, applied: true });
    const devices = (await h.admin.get("/api/v1/devices")).json<{
      items: { id: string; connections: StoredConnection[] }[];
    }>().items;
    const byId = new Map(devices.flatMap((d) => d.connections.map((c) => [c.id, c])));
    expect(byId.get(kept.connections[0]?.id ?? "")?.options.engine).toBe("pitika");
    expect(byId.get(rdpSecurity.id)?.options).toEqual({ security: "rdp" });
    expect(byId.get(ssh.connections[0]?.id ?? "")?.options.engine).toBeUndefined();
    const audit = AuditPageSchema.parse((await h.admin.get("/api/v1/audit?limit=200")).json());
    expect(audit.items.find((e) => e.action === "engine.switch_existing")?.detail).toEqual({
      switched: 3,
      skipped: 1,
    });

    // Nothing left to switch.
    expect((await h.admin.post("/api/v1/engine/switch-existing", { apply: true })).json()).toEqual({
      switched: 0,
      skipped: 1,
      applied: true,
    });
  });
});
