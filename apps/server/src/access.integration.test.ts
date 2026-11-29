import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { TestClient } from "./test/helpers.js";
import { openDatabase } from "./db/index.js";
import { AccessService, EVERYONE_GROUP_ID } from "./access/service.js";
import { FakeClock, login, setupAdmin, testApp, insertTestUser } from "./test/helpers.js";

let app: FastifyInstance | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
});

const EVERYONE_GRANT_ID = "00000000-0000-7000-8000-000000000002";

async function start() {
  const clock = new FakeClock();
  app = await testApp({ now: clock.now });
  const { client: admin } = await setupAdmin(app, clock);
  return { app, clock, admin };
}

async function addUser(
  instance: FastifyInstance,
  admin: TestClient,
  clock: FakeClock,
  username: string,
  role: "operator" | "viewer",
): Promise<{ id: string; client: TestClient }> {
  const password = "Strong-Pass-42!-access";
  const created = await admin.post("/api/v1/users", { username, password, role });
  expect(created.statusCode, created.body).toBe(201);
  return {
    id: created.json<{ id: string }>().id,
    client: await login(instance, username, password, clock),
  };
}

async function addDevice(admin: TestClient, name: string, groupId: string | null = null) {
  const created = await admin.post("/api/v1/devices", {
    name,
    host: "10.0.0.9",
    groupId,
    connections: [{ protocol: "telnet" }],
  });
  expect(created.statusCode, created.body).toBe(201);
  const device = created.json<{ id: string; connections: { id: string }[] }>();
  return { id: device.id, connectionId: device.connections[0]?.id ?? "" };
}

const names = (response: { json: () => unknown }) =>
  (response.json() as { items: { name: string }[] }).items.map((d) => d.name).sort();

describe("migration 0007", () => {
  it("creates the built-in Everyone group with access to all devices", () => {
    const { db, close } = openDatabase(":memory:");
    const group = db.$client
      .prepare("SELECT * FROM user_groups WHERE id = ?")
      .get(EVERYONE_GROUP_ID) as Record<string, unknown> | undefined;
    expect(group).toMatchObject({ name: "Everyone", builtin: "everyone" });
    const grant = db.$client
      .prepare("SELECT * FROM access_grants WHERE id = ?")
      .get(EVERYONE_GRANT_ID);
    expect(grant).toMatchObject({
      principal_type: "group",
      principal_id: EVERYONE_GROUP_ID,
      target_type: "all",
    });
    close();
  });

  it("maps AD/LDAP groups onto user groups at sign-in", () => {
    const { db, close } = openDatabase(":memory:");
    insertTestUser(db, "00000000-0000-7000-8000-0000000000aa", "operator", "dir.user");
    const access = new AccessService(db);
    const noc = access.createUserGroup({
      name: "NOC team",
      ldapGroup: "CN=NOC,OU=Groups,DC=corp,DC=local",
    });
    const userId = "00000000-0000-7000-8000-0000000000aa";
    const sync = access.syncDirectoryGroups(userId, ["CN=NOC,OU=Groups,DC=corp,DC=local"]);
    expect(sync.added).toEqual(["NOC team"]);
    expect(access.getUserGroup(noc.id).memberIds).toContain(userId);
    const removed = access.syncDirectoryGroups(userId, []);
    expect(removed.removed).toEqual(["NOC team"]);
    expect(access.getUserGroup(noc.id).memberIds).not.toContain(userId);
    close();
  });
});

describe("user and group based device allocation", () => {
  it("keeps everyone's access on upgrade, then limits operators and viewers to their grants", async () => {
    const { app, clock, admin } = await start();
    const dc = await admin.post("/api/v1/groups", { name: "DC-1", parentId: null });
    const dcId = dc.json<{ id: string }>().id;
    const rack = await admin.post("/api/v1/groups", { name: "Rack A", parentId: dcId });
    const rackId = rack.json<{ id: string }>().id;
    const sw = await addDevice(admin, "sw-01", rackId);
    const fw = await addDevice(admin, "fw-01");
    const op = await addUser(app, admin, clock, "noc.op", "operator");
    const viewer = await addUser(app, admin, clock, "noc.viewer", "viewer");

    // Everyone → all devices: nothing changes after the upgrade.
    expect(names(await op.client.get("/api/v1/devices"))).toEqual(["fw-01", "sw-01"]);

    // A "NOC team" with the operator, allowed into DC-1 (subgroups included).
    const team = await admin.post("/api/v1/user-groups", { name: "NOC team", memberIds: [op.id] });
    expect(team.statusCode, team.body).toBe(201);
    const teamId = team.json<{ id: string }>().id;
    const grant = await admin.post("/api/v1/access-grants", {
      principalType: "group",
      principalId: teamId,
      targetType: "device_group",
      targetId: dcId,
    });
    expect(grant.statusCode, grant.body).toBe(201);
    const viewerGrant = await admin.post("/api/v1/access-grants", {
      principalType: "user",
      principalId: viewer.id,
      targetType: "device",
      targetId: fw.id,
    });
    expect(viewerGrant.statusCode).toBe(201);
    // Remove the Everyone grant.
    expect((await admin.delete(`/api/v1/access-grants/${EVERYONE_GRANT_ID}`)).statusCode).toBe(204);
    clock.advance(5000);

    expect(names(await op.client.get("/api/v1/devices"))).toEqual(["sw-01"]);
    expect(names(await viewer.client.get("/api/v1/devices"))).toEqual(["fw-01"]);
    expect(names(await admin.get("/api/v1/devices"))).toEqual(["fw-01", "sw-01"]);
    // Group tree: the operator sees DC-1 and Rack A; the viewer none.
    expect(names(await op.client.get("/api/v1/groups"))).toEqual(["DC-1", "Rack A"]);
    expect(names(await viewer.client.get("/api/v1/groups"))).toEqual([]);

    // Hidden devices look like they do not exist, on every path.
    for (const url of [
      `/api/v1/devices/${fw.id}`,
      `/api/v1/devices/${fw.id}/connections`,
      `/api/v1/services/${fw.connectionId}`,
    ]) {
      expect((await op.client.get(url)).statusCode, url).toBe(404);
    }
    expect((await op.client.patch(`/api/v1/devices/${fw.id}`, { name: "x" })).statusCode).toBe(404);
    expect((await op.client.delete(`/api/v1/devices/${fw.id}`)).statusCode).toBe(404);
    expect(
      (await op.client.patch(`/api/v1/connections/${fw.connectionId}`, { port: 2323 })).statusCode,
    ).toBe(404);
    const session = await op.client.post("/api/v1/sessions", { connectionId: fw.connectionId });
    expect(session.statusCode).toBe(404);
    expect((await op.client.get(`/api/v1/devices/${sw.id}`)).statusCode).toBe(200);
    expect(app.ctx.audit.list({ limit: 50, action: "access.denied" }).items.length).toBeGreaterThan(
      0,
    );

    // An operator keeps access to a device they add, even outside their grants.
    const mine = await op.client.post("/api/v1/devices", {
      name: "lab-01",
      host: "10.0.0.20",
      connections: [{ protocol: "telnet" }],
    });
    expect(mine.statusCode, mine.body).toBe(201);
    expect(names(await op.client.get("/api/v1/devices"))).toEqual(["lab-01", "sw-01"]);
    // But cannot put it into a group they cannot see.
    const otherGroup = await admin.post("/api/v1/groups", { name: "Secret", parentId: null });
    const moved = await op.client.patch(`/api/v1/devices/${mine.json<{ id: string }>().id}`, {
      groupId: otherGroup.json<{ id: string }>().id,
    });
    expect(moved.statusCode).toBe(404);

    // Effective access for the admin UI.
    const effective = await admin.get(`/api/v1/access/users/${op.id}`);
    expect(effective.statusCode, effective.body).toBe(200);
    expect(effective.json()).toMatchObject({ all: false });

    // Only admins manage groups and grants.
    expect((await op.client.get("/api/v1/user-groups")).statusCode).toBe(403);
    expect(
      (
        await op.client.post("/api/v1/access-grants", {
          principalType: "user",
          principalId: op.id,
          targetType: "all",
        })
      ).statusCode,
    ).toBe(403);
    // The built-in Everyone group cannot be deleted.
    expect((await admin.delete(`/api/v1/user-groups/${EVERYONE_GROUP_ID}`)).statusCode).toBe(400);
  });

  it("filters the device status list too", async () => {
    const { app, clock, admin } = await start();
    await addDevice(admin, "a-01");
    const viewer = await addUser(app, admin, clock, "v.one", "viewer");
    await admin.delete(`/api/v1/access-grants/${EVERYONE_GRANT_ID}`);
    clock.advance(5000);
    const status = await viewer.client.get("/api/v1/devices/status");
    expect(status.statusCode).toBe(200);
    expect(status.json<{ items: unknown[] }>().items).toEqual([]);
  });
});
