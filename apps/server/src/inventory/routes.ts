import type { FastifyPluginCallback, FastifyRequest } from "fastify";
import {
  API_ROUTES,
  ConnectionInputSchema,
  CreateCredentialRequestSchema,
  CreateDeviceRequestSchema,
  CreateGroupRequestSchema,
  DeviceListQuerySchema,
  IdSchema,
  UpdateConnectionRequestSchema,
  UpdateCredentialRequestSchema,
  UpdateDeviceRequestSchema,
  UpdateGroupRequestSchema,
} from "@pitikaconsole/shared";
import type { InventoryExport } from "@pitikaconsole/shared";
import { z } from "zod";
import type { AppContext } from "../context.js";
import {
  assertSharedVaultAccess,
  auditFor,
  authOf,
  hasSharedVaultAccess,
  parse,
  requireRole,
  requireSharedVaultAccess,
} from "../context.js";
import { forbidden, notFound } from "../lib/errors.js";
import { assertConnectionAccess, assertDeviceAccess, subjectOf } from "../access/routes.js";
import { nowIso } from "../lib/ids.js";
import { inventoryCsv } from "../import/export.js";
import { NO_SHARED_REFS, sharedCredentialRefs } from "./shared-refs.js";

const IdParams = z.object({ id: IdSchema });

export const inventoryRoutes: FastifyPluginCallback<{ ctx: AppContext }> = (app, { ctx }, done) => {
  const viewer = { preHandler: requireRole(ctx, "viewer") };
  const operator = { preHandler: requireRole(ctx, "operator") };
  /**
   * Shared credentials ("Shared password" sign-in): only people the superuser gave shared vault
   * access. Admins with access manage them; operators with access pick them on connections.
   */
  const sharedPick = { preHandler: requireSharedVaultAccess(ctx, "operator") };
  const sharedManage = { preHandler: requireSharedVaultAccess(ctx, "admin") };
  const hasShared = (request: FastifyRequest): boolean =>
    hasSharedVaultAccess(ctx, authOf(request).user.id);
  /** New connections from someone without shared vault access carry no shared credential. */
  const assertNewConnectionsAllowed = (
    request: FastifyRequest,
    inputs: { credentialId: string | null; options: Record<string, unknown> }[],
  ): void => {
    if (inputs.every((input) => sharedCredentialRefs(input) === NO_SHARED_REFS)) return;
    assertSharedVaultAccess(ctx, request);
  };
  const repo = ctx.inventory;

  const changed = (entity: "device" | "group" | "credential" | "connection"): void => {
    if (entity === "device" || entity === "group") ctx.access.invalidate();
    ctx.hub.broadcast({ type: "inventory.changed", entity });
  };
  /** Device groups this user can see (all for admins). */
  const visibleGroupIds = (request: FastifyRequest): Set<string> | null => {
    const subject = subjectOf(request);
    if (ctx.access.seesEverything(subject)) return null;
    const visibleDevices = ctx.access.filterDevices(subject, repo.listDevices());
    return new Set(
      ctx.access
        .filterGroups(
          subject,
          repo.listGroups(),
          visibleDevices.map((d) => d.groupId),
        )
        .map((g) => g.id),
    );
  };
  /** A device may be put into any group the user can see (not only ones they manage). */
  const assertGroupVisible = (
    request: FastifyRequest,
    groupId: string | null | undefined,
  ): void => {
    if (groupId == null) return;
    const visible = visibleGroupIds(request);
    if (visible !== null && !visible.has(groupId)) throw notFound("No such group");
  };
  /** Operators and viewers manage only device groups allocated to them (admins: all). */
  const assertGroupManageable = (request: FastifyRequest, groupId: string | null): void => {
    if (groupId === null) return;
    if (ctx.access.canManageGroup(subjectOf(request), groupId)) return;
    throw notFound("No such group");
  };
  /** Re-probe a device after it changes; status arrives over the WebSocket. */
  const recheck = (deviceId: string): void => {
    ctx.monitor.checkNow(deviceId).catch((error: unknown) => {
      app.log.warn({ err: error, deviceId }, "status check failed");
    });
  };
  const id = (request: FastifyRequest): string => parse(IdParams, request.params).id;

  /**
   * "Record sessions" is an admin decision: operators may edit connections but not turn
   * recording on or off (the option must come back unchanged).
   */
  const recordFlag = (options: Record<string, unknown> | undefined): boolean =>
    options?.record === true;
  const assertRecordAllowed = (request: FastifyRequest, changing: boolean): void => {
    if (!changing || authOf(request).user.role === "admin") return;
    auditFor(
      ctx,
      request,
    )({
      action: "access.denied",
      result: "denied",
      target: `${request.method} ${request.routeOptions.url ?? ""}`,
      detail: { option: "record", required: "admin" },
    });
    throw forbidden("Only admins can change session recording", "admin_only_option");
  };

  // ───────────── Groups ─────────────

  app.get(API_ROUTES.groups, viewer, (request) => {
    const visible = visibleGroupIds(request);
    const all = repo.listGroups();
    return { items: visible === null ? all : all.filter((g) => visible.has(g.id)) };
  });

  app.post(API_ROUTES.groups, operator, (request, reply) => {
    const body = parse(CreateGroupRequestSchema, request.body);
    assertGroupManageable(request, body.parentId);
    const group = repo.createGroup(body);
    ctx.access.grantCreator(subjectOf(request), { deviceGroup: group.id });
    auditFor(
      ctx,
      request,
    )({ action: "group.create", result: "success", target: `group:${group.id}` });
    changed("group");
    return reply.code(201).send(group);
  });

  app.patch(`${API_ROUTES.groups}/:id`, operator, (request) => {
    const groupId = id(request);
    const body = parse(UpdateGroupRequestSchema, request.body);
    assertGroupManageable(request, groupId);
    if (body.parentId !== undefined) assertGroupManageable(request, body.parentId);
    const group = repo.updateGroup(groupId, body);
    auditFor(
      ctx,
      request,
    )({
      action: "group.update",
      result: "success",
      target: `group:${groupId}`,
      detail: { fields: Object.keys(body) },
    });
    changed("group");
    return group;
  });

  app.delete(`${API_ROUTES.groups}/:id`, operator, (request, reply) => {
    const groupId = id(request);
    assertGroupManageable(request, groupId);
    repo.deleteGroup(groupId);
    ctx.access.forgetTarget("device_group", groupId);
    auditFor(
      ctx,
      request,
    )({ action: "group.delete", result: "success", target: `group:${groupId}` });
    changed("group");
    return reply.code(204).send();
  });

  // ───────────── Devices ─────────────

  app.get(API_ROUTES.devices, viewer, (request) => {
    const query = parse(DeviceListQuerySchema, request.query);
    return {
      items: ctx.access.filterDevices(
        subjectOf(request),
        repo.listDevices({
          query: query.query,
          tag: query.tag,
          group: query.group,
          favorite: query.favorite === undefined ? undefined : query.favorite === "true",
        }),
      ),
    };
  });

  app.get(API_ROUTES.deviceStatus, viewer, (request) => {
    const subject = subjectOf(request);
    const items = ctx.monitor.list();
    if (ctx.access.seesEverything(subject)) return { items };
    return { items: items.filter((s) => ctx.access.canAccessDevice(subject, s.deviceId)) };
  });

  app.get(`${API_ROUTES.devices}/:id`, viewer, (request) => {
    const deviceId = id(request);
    assertDeviceAccess(ctx, request, deviceId);
    return repo.getDevice(deviceId);
  });

  app.post(API_ROUTES.devices, operator, (request, reply) => {
    const { connections, ...fields } = parse(CreateDeviceRequestSchema, request.body);
    assertRecordAllowed(
      request,
      connections.some((c) => recordFlag(c.options)),
    );
    assertGroupVisible(request, fields.groupId);
    assertNewConnectionsAllowed(request, connections);
    const device = repo.createDevice(fields, connections);
    ctx.access.grantCreator(subjectOf(request), { device: device.id });
    auditFor(
      ctx,
      request,
    )({
      action: "device.create",
      result: "success",
      deviceId: device.id,
      target: `device:${device.id}`,
      detail: {
        connections: device.connections.map((c) => c.protocol),
        signIn: device.connections.map((c) => c.signIn),
      },
    });
    changed("device");
    recheck(device.id);
    return reply.code(201).send(device);
  });

  app.patch(`${API_ROUTES.devices}/:id`, operator, (request) => {
    const deviceId = id(request);
    assertDeviceAccess(ctx, request, deviceId);
    const body = parse(UpdateDeviceRequestSchema, request.body);
    assertGroupVisible(request, body.groupId);
    const { device, changed: fields } = repo.updateDevice(deviceId, body);
    auditFor(
      ctx,
      request,
    )({
      action: "device.update",
      result: "success",
      deviceId,
      target: `device:${deviceId}`,
      detail: { fields },
    });
    changed("device");
    if (fields.includes("host")) recheck(deviceId);
    return device;
  });

  app.delete(`${API_ROUTES.devices}/:id`, operator, (request, reply) => {
    const deviceId = id(request);
    assertDeviceAccess(ctx, request, deviceId);
    const device = repo.deleteDevice(deviceId);
    ctx.monitor.forget(deviceId);
    ctx.access.forgetTarget("device", deviceId);
    auditFor(
      ctx,
      request,
    )({
      action: "device.delete",
      result: "success",
      deviceId,
      target: `device:${deviceId}`,
      detail: { name: device.name },
    });
    changed("device");
    return reply.code(204).send();
  });

  // ───────────── Connections ─────────────

  app.get(`${API_ROUTES.devices}/:id/connections`, viewer, (request) => {
    const deviceId = id(request);
    assertDeviceAccess(ctx, request, deviceId);
    return { items: repo.getDevice(deviceId).connections };
  });

  app.post(`${API_ROUTES.devices}/:id/connections`, operator, (request, reply) => {
    const deviceId = id(request);
    assertDeviceAccess(ctx, request, deviceId);
    const input = parse(ConnectionInputSchema, request.body);
    assertRecordAllowed(request, recordFlag(input.options));
    assertNewConnectionsAllowed(request, [input]);
    const connection = repo.createConnection(deviceId, input);
    auditFor(
      ctx,
      request,
    )({
      action: "connection.create",
      result: "success",
      deviceId,
      protocol: connection.protocol,
      target: `connection:${connection.id}`,
      detail: { signIn: connection.signIn },
    });
    changed("connection");
    recheck(deviceId);
    return reply.code(201).send(connection);
  });

  app.patch(`${API_ROUTES.connections}/:id`, operator, (request) => {
    const connectionId = id(request);
    assertConnectionAccess(ctx, request, connectionId);
    const body = parse(UpdateConnectionRequestSchema, request.body);
    const current = repo.getConnection(connectionId);
    const protocolChanged = body.protocol !== undefined && body.protocol !== current.protocol;
    const nextRecord =
      body.options !== undefined
        ? recordFlag(body.options)
        : protocolChanged
          ? false
          : recordFlag(current.options);
    assertRecordAllowed(request, nextRecord !== recordFlag(current.options));
    // Without shared vault access the connection's shared credentials stay exactly as they are
    // (other fields can still be edited; leaving them out of the request keeps them).
    const connection = repo.updateConnection(connectionId, body, (before, next) => {
      if (sharedCredentialRefs(before) === sharedCredentialRefs(next)) return;
      assertSharedVaultAccess(ctx, request);
    });
    auditFor(
      ctx,
      request,
    )({
      action: "connection.update",
      result: "success",
      deviceId: connection.deviceId,
      protocol: connection.protocol,
      target: `connection:${connectionId}`,
      detail: {
        fields: Object.keys(body),
        // "Sign in with" changes are audited (the mode only; never a login).
        ...(connection.signIn !== current.signIn
          ? { signIn: { from: current.signIn, to: connection.signIn } }
          : {}),
      },
    });
    changed("connection");
    recheck(connection.deviceId);
    return connection;
  });

  app.delete(`${API_ROUTES.connections}/:id`, operator, (request, reply) => {
    const connectionId = id(request);
    assertConnectionAccess(ctx, request, connectionId);
    const connection = repo.deleteConnection(connectionId);
    auditFor(
      ctx,
      request,
    )({
      action: "connection.delete",
      result: "success",
      deviceId: connection.deviceId,
      protocol: connection.protocol,
      target: `connection:${connectionId}`,
    });
    changed("connection");
    recheck(connection.deviceId);
    return reply.code(204).send();
  });

  // ───────────── Credentials (metadata out, secrets in only) ─────────────

  app.get(API_ROUTES.credentials, sharedPick, () => ({ items: repo.listCredentials() }));

  app.post(API_ROUTES.credentials, sharedManage, (request, reply) => {
    const body = parse(CreateCredentialRequestSchema, request.body);
    const credential = repo.createCredential(body, ctx.vault);
    auditFor(
      ctx,
      request,
    )({
      action: "credential.create",
      result: "success",
      target: `credential:${credential.id}`,
      detail: { secretType: credential.secretType },
    });
    changed("credential");
    return reply.code(201).send(credential);
  });

  app.patch(`${API_ROUTES.credentials}/:id`, sharedManage, (request) => {
    const credentialId = id(request);
    const body = parse(UpdateCredentialRequestSchema, request.body);
    const { credential, changed: fields } = repo.updateCredential(credentialId, body, ctx.vault);
    auditFor(
      ctx,
      request,
    )({
      action: "credential.update",
      result: "success",
      target: `credential:${credentialId}`,
      detail: { fields },
    });
    changed("credential");
    return credential;
  });

  app.delete(`${API_ROUTES.credentials}/:id`, sharedManage, (request, reply) => {
    const credentialId = id(request);
    const removed = repo.deleteCredential(credentialId);
    auditFor(
      ctx,
      request,
    )({
      action: "credential.delete",
      result: "success",
      target: `credential:${credentialId}`,
      detail: { label: removed.label },
    });
    changed("credential");
    return reply.code(204).send();
  });

  // ───────────── Export (no secrets) ─────────────

  app.get(
    API_ROUTES.export,
    { preHandler: requireRole(ctx, "admin") },
    (request, reply): InventoryExport | string => {
      const format = (request.query as { format?: unknown } | undefined)?.format;
      if (format === "csv") {
        auditFor(
          ctx,
          request,
        )({ action: "inventory.export", result: "success", detail: { format } });
        void reply
          .header(
            "content-disposition",
            `attachment; filename="pitikaconsole-inventory-${new Date().toISOString().slice(0, 10)}.csv"`,
          )
          .type("text/csv; charset=utf-8");
        return inventoryCsv(
          repo.listGroups(),
          repo.listDevices(),
          hasShared(request) ? repo.listCredentials() : [],
        );
      }
      auditFor(ctx, request)({ action: "inventory.export", result: "success" });
      void reply.header(
        "content-disposition",
        `attachment; filename="pitikaconsole-inventory-${new Date().toISOString().slice(0, 10)}.json"`,
      );
      return {
        format: "pitikaconsole-inventory",
        version: 1,
        exportedAt: nowIso(),
        groups: repo.listGroups(),
        devices: repo.listDevices(),
        // Shared credential labels only for people with shared vault access.
        credentials: hasShared(request) ? repo.listCredentials() : [],
      };
    },
  );

  done();
};
