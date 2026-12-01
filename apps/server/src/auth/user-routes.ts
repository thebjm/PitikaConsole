import type { FastifyPluginCallback } from "fastify";
import {
  API_ROUTES,
  CreateUserRequestSchema,
  IdSchema,
  ResetVaultPasswordRequestSchema,
  UpdateUserRequestSchema,
} from "@pitikaconsole/shared";
import type {
  GrantVaultAccessResponse,
  ResetVaultPasswordResponse,
  User,
} from "@pitikaconsole/shared";
import { z } from "zod";
import type { AppContext } from "../context.js";
import { auditFor, authOf, parse, requireRole } from "../context.js";
import { badRequest, conflict, forbidden, notFound } from "../lib/errors.js";
import { InvalidRecoveryKeyError, VaultLockedError, VaultResetError } from "../vault/vault.js";

const IdParams = z.object({ id: IdSchema });

export const userRoutes: FastifyPluginCallback<{ ctx: AppContext }> = (app, { ctx }, done) => {
  const admin = { preHandler: requireRole(ctx, "admin") };
  /** Tell every open browser session of this user to refetch (menus follow shared access). */
  const notifyVaultChange = (userId: string): void => {
    for (const locked of [true, false]) {
      ctx.hub.broadcastWhere(
        { type: "vault.state", locked },
        (client) =>
          client.userId === userId && ctx.vault.isSessionLocked(client.sessionId) === locked,
      );
    }
  };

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
        `${target.username} holds the only copy of the shared vault key. Give someone else vault access first (or make a vault recovery key in Settings), or every shared credential becomes unreadable.`,
        "vault_last_key",
      );
    }
    const personalCount = ctx.personal.count(id);
    // Their personal vault (key and logins) goes with them: rows cascade on the user.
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
      detail: {
        username: deleted.username,
        role: deleted.role,
        source: deleted.source,
        personalCredentialsRemoved: personalCount,
      },
    });
    return reply.code(204).send();
  });

  /**
   * Give a user vault access (their own master password), or reset it: the server seals the vault
   * key for them with a new temporary master password, shown once here; they must replace it at
   * their first unlock. Only the superuser gives, resets or removes shared vault access, and
   * their own vault must be unlocked in this session (their copy of the key is what gets sealed).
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
      // Shared vault access is the superuser's call alone: giving it, resetting it, removing it.
      if (!auth.user.isSuperuser) {
        throw forbidden(
          superuser === undefined
            ? "Only the superuser can give shared vault access. Designate the superuser in Settings first."
            : "Only the superuser can give shared vault access",
          "superuser_required",
        );
      }
      if (target.isSuperuser && target.id !== auth.user.id) {
        throw forbidden(
          "Only the superuser can change their own vault access",
          "superuser_protected",
        );
      }
      let temporaryMasterPassword: string | null;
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
        // Someone who already has a personal vault takes up access at their next unlock.
        ...(temporaryMasterPassword === null ? { detail: { pending: true } } : {}),
      });
      notifyVaultChange(id);
      return { temporaryMasterPassword };
    },
  );

  /**
   * Reset a forgotten master password (anyone, the superuser included): the person gets a
   * temporary one, shown once here, and must choose their own at their next unlock. With the
   * vault recovery key their personal credentials are kept; without it their personal vault is
   * emptied, which must be confirmed by typing their username. Superuser only.
   */
  app.post(
    `${API_ROUTES.users}/:id/vault-reset`,
    admin,
    async (request): Promise<ResetVaultPasswordResponse> => {
      const { id } = parse(IdParams, request.params);
      const auth = authOf(request);
      if (!auth.user.isSuperuser) {
        throw forbidden(
          "Only the superuser can reset someone's master password",
          "superuser_required",
        );
      }
      const target = ctx.auth.findUser(id);
      if (target === undefined) throw notFound("No such user");
      if (!ctx.vault.hasMasterPassword(id)) {
        throw conflict(`${target.username} has no master password to reset`, "vault_no_access");
      }
      const body = parse(ResetVaultPasswordRequestSchema, request.body);
      const confirmed =
        body.confirmEmpty !== undefined &&
        body.confirmEmpty.trim().toLowerCase() === target.username.toLowerCase();
      const personalCount = ctx.personal.count(id);
      if (body.recoveryKey === undefined && personalCount > 0 && !confirmed) {
        throw badRequest(
          `Without the recovery key ${target.username}'s personal vault is emptied (${String(personalCount)} saved logins). Type their username to confirm.`,
          "confirmation_required",
        );
      }
      const audit = auditFor(ctx, request);
      let result;
      try {
        result = await ctx.vault.resetMasterPassword(auth.session.id, id, {
          ...(body.recoveryKey === undefined ? {} : { recoveryKey: body.recoveryKey }),
          allowEmpty: confirmed || personalCount === 0,
        });
      } catch (error) {
        if (error instanceof InvalidRecoveryKeyError) {
          audit({
            action: "vault.reset",
            result: "failure",
            target: `user:${id}`,
            detail: { reason: "invalid_key" },
          });
          throw badRequest("That is not this vault's recovery key", "invalid_recovery_key");
        }
        if (error instanceof VaultResetError) {
          throw conflict(
            error.code === "personal_not_covered"
              ? `${error.message} Type ${target.username}'s username to go ahead and empty it.`
              : error.message,
            error.code,
          );
        }
        throw error;
      }
      audit({
        action: "vault.reset",
        result: "success",
        target: `user:${id}`,
        detail: {
          withRecoveryKey: body.recoveryKey !== undefined,
          personalKept: result.personalKept,
          personalRemoved: result.personalRemoved,
          shared: result.shared,
        },
      });
      return result;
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
    notifyVaultChange(id);
    return reply.code(204).send();
  });

  done();
};
