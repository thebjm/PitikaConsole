import type { FastifyPluginCallback, FastifyRequest } from "fastify";
import {
  API_ROUTES,
  CreateAccessGrantRequestSchema,
  CreateUserGroupRequestSchema,
  IdSchema,
  UpdateUserGroupRequestSchema,
} from "@pitikaconsole/shared";
import type { EffectiveAccess } from "@pitikaconsole/shared";
import { z } from "zod";
import type { AppContext } from "../context.js";
import { auditFor, authOf, parse, requireRole } from "../context.js";
import { notFound } from "../lib/errors.js";
import type { AccessSubject } from "./service.js";

const IdParams = z.object({ id: IdSchema });

export function subjectOf(request: FastifyRequest): AccessSubject & { username: string } {
  const { user } = authOf(request);
  return { id: user.id, role: user.role, username: user.username };
}

/**
 * The device must be allocated to the caller (admins: always). Otherwise 404, so device ids of
 * other teams do not leak, and an `access.denied` audit entry.
 */
export function assertDeviceAccess(
  ctx: AppContext,
  request: FastifyRequest,
  deviceId: string,
): void {
  if (ctx.access.canAccessDevice(subjectOf(request), deviceId)) return;
  auditFor(
    ctx,
    request,
  )({
    action: "access.denied",
    result: "denied",
    deviceId,
    target: `${request.method} ${request.routeOptions.url ?? ""}`,
    detail: { reason: "device_not_allocated" },
  });
  throw notFound("No such device");
}

/** As assertDeviceAccess, for a connection (resolves its device). */
export function assertConnectionAccess(
  ctx: AppContext,
  request: FastifyRequest,
  connectionId: string,
): void {
  let deviceId: string;
  try {
    deviceId = ctx.inventory.getConnection(connectionId).deviceId;
  } catch {
    throw notFound("No such connection");
  }
  if (ctx.access.canAccessDevice(subjectOf(request), deviceId)) return;
  auditFor(
    ctx,
    request,
  )({
    action: "access.denied",
    result: "denied",
    deviceId,
    target: `${request.method} ${request.routeOptions.url ?? ""}`,
    detail: { reason: "device_not_allocated", connectionId },
  });
  throw notFound("No such connection");
}

/** Admin pages: user groups and device allocation (grants). */
export const accessRoutes: FastifyPluginCallback<{ ctx: AppContext }> = (app, { ctx }, done) => {
  const admin = { preHandler: requireRole(ctx, "admin") };
  const changed = (): void => {
    ctx.hub.broadcast({ type: "inventory.changed", entity: "access" });
  };

  app.get(API_ROUTES.userGroups, admin, () => ({ items: ctx.access.listUserGroups() }));

  app.post(API_ROUTES.userGroups, admin, (request, reply) => {
    const body = parse(CreateUserGroupRequestSchema, request.body);
    const group = ctx.access.createUserGroup(body);
    auditFor(
      ctx,
      request,
    )({
      action: "usergroup.create",
      result: "success",
      target: `usergroup:${group.id}`,
      detail: { name: group.name, members: group.memberIds.length, ldapGroup: group.ldapGroup },
    });
    changed();
    return reply.code(201).send(group);
  });

  app.patch(`${API_ROUTES.userGroups}/:id`, admin, (request) => {
    const { id } = parse(IdParams, request.params);
    const body = parse(UpdateUserGroupRequestSchema, request.body);
    const group = ctx.access.updateUserGroup(id, body);
    auditFor(
      ctx,
      request,
    )({
      action: "usergroup.update",
      result: "success",
      target: `usergroup:${id}`,
      detail: { fields: Object.keys(body), members: group.memberIds.length },
    });
    changed();
    return group;
  });

  app.delete(`${API_ROUTES.userGroups}/:id`, admin, (request, reply) => {
    const { id } = parse(IdParams, request.params);
    const group = ctx.access.deleteUserGroup(id);
    auditFor(
      ctx,
      request,
    )({
      action: "usergroup.delete",
      result: "success",
      target: `usergroup:${id}`,
      detail: { name: group.name },
    });
    changed();
    return reply.code(204).send();
  });

  app.get(API_ROUTES.accessGrants, admin, () => ({ items: ctx.access.listGrants() }));

  app.post(API_ROUTES.accessGrants, admin, (request, reply) => {
    const body = parse(CreateAccessGrantRequestSchema, request.body);
    const grant = ctx.access.createGrant(body, authOf(request).user.username);
    auditFor(
      ctx,
      request,
    )({
      action: "access.grant",
      result: "success",
      target: `${grant.principalType}:${grant.principalId}`,
      ...(grant.targetType === "device" && grant.targetId !== null
        ? { deviceId: grant.targetId }
        : {}),
      detail: { targetType: grant.targetType, targetId: grant.targetId },
    });
    changed();
    return reply.code(201).send(grant);
  });

  app.delete(`${API_ROUTES.accessGrants}/:id`, admin, (request, reply) => {
    const { id } = parse(IdParams, request.params);
    const grant = ctx.access.deleteGrant(id);
    auditFor(
      ctx,
      request,
    )({
      action: "access.revoke",
      result: "success",
      target: `${grant.principalType}:${grant.principalId}`,
      detail: { targetType: grant.targetType, targetId: grant.targetId },
    });
    changed();
    // Open tunnels to devices the user can no longer see end now.
    ctx.closeUnauthorizedSessions();
    return reply.code(204).send();
  });

  app.get(`${API_ROUTES.effectiveAccess}/:id`, admin, (request): EffectiveAccess => {
    const { id } = parse(IdParams, request.params);
    const user = ctx.auth.findUser(id);
    if (user === undefined) throw notFound("No such user");
    const scope = ctx.access.deviceScope(user);
    return {
      userId: user.id,
      all: scope === "all",
      deviceIds: scope === "all" ? [] : [...scope],
    };
  });

  done();
};
