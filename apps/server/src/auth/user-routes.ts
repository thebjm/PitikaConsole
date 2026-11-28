import type { FastifyPluginCallback } from "fastify";
import {
  API_ROUTES,
  CreateUserRequestSchema,
  IdSchema,
  UpdateUserRequestSchema,
} from "@pitikaconsole/shared";
import type { User } from "@pitikaconsole/shared";
import { z } from "zod";
import type { AppContext } from "../context.js";
import { auditFor, authOf, parse, requireRole } from "../context.js";
import { conflict } from "../lib/errors.js";

const IdParams = z.object({ id: IdSchema });

export const userRoutes: FastifyPluginCallback<{ ctx: AppContext }> = (app, { ctx }, done) => {
  const admin = { preHandler: requireRole(ctx, "admin") };

  app.get(API_ROUTES.users, admin, () => ({
    items: ctx.auth.listUsers().map((row) => ctx.auth.toUser(row)),
  }));

  app.post(API_ROUTES.users, admin, async (request, reply): Promise<User> => {
    const body = parse(CreateUserRequestSchema, request.body);
    const audit = auditFor(ctx, request);
    const created = await ctx.auth.createUser(body);
    audit({
      action: "user.create",
      result: "success",
      target: `user:${created.id}`,
      detail: { role: body.role },
    });
    void reply.code(201);
    return ctx.auth.toUser(created);
  });

  app.patch(`${API_ROUTES.users}/:id`, admin, async (request): Promise<User> => {
    const { id } = parse(IdParams, request.params);
    const body = parse(UpdateUserRequestSchema, request.body);
    const actor = authOf(request).user;
    if (
      id === actor.id &&
      (body.disabled === true || (body.role !== undefined && body.role !== actor.role))
    ) {
      throw conflict(
        "You cannot disable your own account or change your own role",
        "cannot_modify_self",
      );
    }
    const updated = await ctx.auth.updateUser(id, body);
    ctx.hub.closeWhere((client) => client.userId === id);
    auditFor(
      ctx,
      request,
    )({
      action: "user.update",
      result: "success",
      target: `user:${id}`,
      detail: {
        fields: Object.keys(body).filter((key) => body[key as keyof typeof body] !== undefined),
        ...(body.role !== undefined ? { role: body.role } : {}),
        ...(body.disabled !== undefined ? { disabled: body.disabled } : {}),
      },
    });
    return ctx.auth.toUser(updated);
  });

  done();
};
