import type { FastifyPluginCallback } from "fastify";
import {
  API_ROUTES,
  CreateUserRequestSchema,
  IdSchema,
  UpdateUserRequestSchema,
} from "@pitikaconsole/shared";
import type { GrantVaultAccessResponse, User } from "@pitikaconsole/shared";
import { z } from "zod";
import type { AppContext } from "../context.js";
import { auditFor, authOf, parse, requireRole } from "../context.js";
import { conflict, forbidden, notFound } from "../lib/errors.js";
import { VaultLockedError } from "../vault/vault.js";

const IdParams = z.object({ id: IdSchema });

export const userRoutes: FastifyPluginCallback<{ ctx: AppContext }> = (app, { ctx }, done) => {
  const admin = { preHandler: requireRole(ctx, "admin") };

  app.get(API_ROUTES.users, admin, () => ({
    items: ctx.auth.listUsers().map((row) => ctx.auth.toUser(row)),
  }));

  app.post(API_ROUTES.users, admin, async (request, reply): Promise<User> => {
    const body = parse(CreateUserRequestSchema, request.body);
    const audit = auditFor(ctx, request);
    const actor = authOf(request).user;
    if (body.role === "admin" && !actor.isSuperuser && ctx.auth.findSuperuser() !== undefined) {
      throw forbidden(
        "Only the organisation head (superuser) can make someone an admin",
        "superuser_required",
      );
    }
    const created = await ctx.auth.createUser(body);
    audit({
      action: "user.create",
      result: "success",
      target: `user:${created.id}`,
      detail: { role: body.role, mustChangePassword: body.mustChangePassword === true },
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
    const updated = await ctx.auth.updateUser(id, body, actor);
    if (
      body.role !== undefined ||
      body.disabled !== undefined ||
      body.password !== undefined ||
      body.resetMfa !== undefined
    ) {
      ctx.vault.lockUser(id, "signed_out");
      ctx.hub.closeWhere((client) => client.userId === id);
    }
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

  /**
   * Delete a user for good (Disable is the reversible option). Refused when they hold the only
   * copy of the vault key, since every saved credential would become unreadable. Their open
   * sessions, terminals and vault unlocks end first; the audit log keeps their name.
   */
  app.delete(`${API_ROUTES.users}/:id`, admin, (request, reply) => {
    const { id } = parse(IdParams, request.params);
    const actor = authOf(request).user;
    const target = ctx.auth.assertCanDelete(id, actor);
    if (ctx.vault.isOnlyKeyHolder(id)) {
      throw conflict(
        `${target.username} holds the only copy of the vault key. Give someone else vault access first, or every saved credential becomes unreadable.`,
        "vault_last_key",
      );
    }
    const deleted = ctx.auth.deleteUser(id, actor);
    ctx.vault.lockUser(id, "signed_out");
    ctx.hub.closeWhere((client) => client.userId === id);
    ctx.access.invalidate();
    auditFor(
      ctx,
      request,
    )({
      action: "user.delete",
      result: "success",
      target: `user:${id}`,
      detail: { username: deleted.username, role: deleted.role, source: deleted.source },
    });
    return reply.code(204).send();
  });

  /**
   * Give a user vault access (their own master password), or reset it: the server seals the vault
   * key for them with a new temporary master password, shown once here; they must replace it at
   * their first unlock. First-time access: the superuser or an admin. Resetting someone who
   * already has access, or revoking it: only the superuser. Either way the caller's own vault
   * must be unlocked in this session (their copy of the key is what gets sealed).
   */
  app.post(
    `${API_ROUTES.users}/:id/vault-access`,
    admin,
    async (request): Promise<GrantVaultAccessResponse> => {
      const { id } = parse(IdParams, request.params);
      const auth = authOf(request);
      const target = ctx.auth.findUser(id);
      if (target === undefined) throw notFound("No such user");
      const existing = ctx.vault.accessState(id);
      const superuser = ctx.auth.findSuperuser();
      if (existing !== "none" && !auth.user.isSuperuser) {
        throw forbidden(
          superuser === undefined
            ? "Only the superuser can reset someone's master password. Designate the superuser in Settings first."
            : "Only the superuser can reset someone's master password",
          "superuser_required",
        );
      }
      if (target.isSuperuser && target.id !== auth.user.id) {
        throw forbidden(
          "Only the superuser can change their own vault access",
          "superuser_protected",
        );
      }
      let temporaryMasterPassword: string;
      try {
        temporaryMasterPassword = await ctx.vault.grantAccess(
          auth.session.id,
          id,
          auth.user.username,
        );
      } catch (error) {
        if (error instanceof VaultLockedError) {
          throw conflict(
            "Unlock your vault first: your copy of the vault key is sealed for the user",
            "vault_locked",
          );
        }
        throw error;
      }
      auditFor(
        ctx,
        request,
      )({
        action: existing === "none" ? "vault.access.grant" : "vault.access.reset",
        result: "success",
        target: `user:${id}`,
      });
      return { temporaryMasterPassword };
    },
  );

  app.delete(`${API_ROUTES.users}/:id/vault-access`, admin, (request, reply) => {
    const { id } = parse(IdParams, request.params);
    const auth = authOf(request);
    if (!auth.user.isSuperuser) {
      throw forbidden("Only the superuser can remove someone's vault access", "superuser_required");
    }
    if (id === auth.user.id) {
      throw conflict("You cannot remove your own vault access", "cannot_modify_self");
    }
    const target = ctx.auth.findUser(id);
    if (target === undefined) throw notFound("No such user");
    ctx.vault.revokeAccess(id);
    auditFor(
      ctx,
      request,
    )({ action: "vault.access.revoke", result: "success", target: `user:${id}` });
    return reply.code(204).send();
  });

  done();
};
