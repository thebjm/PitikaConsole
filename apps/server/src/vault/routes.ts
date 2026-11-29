import type { FastifyPluginCallback } from "fastify";
import {
  API_ROUTES,
  ChangeMasterPasswordRequestSchema,
  VaultUnlockRequestSchema,
} from "@pitikaconsole/shared";
import type { VaultStatus } from "@pitikaconsole/shared";
import type { AppContext } from "../context.js";
import { auditFor, authOf, parse, requireRole } from "../context.js";
import { HttpError, badRequest, conflict, forbidden, unauthorized } from "../lib/errors.js";

/**
 * The vault, per browser session. Each user unlocks with their own master password (viewers
 * too, when they are given vault access: read-only service panels need saved logins). Master passwords are checked against the
 * master password policy when they are set and every time someone unlocks (a password that no
 * longer meets a tightened policy must be replaced right there).
 */
export const vaultRoutes: FastifyPluginCallback<{ ctx: AppContext }> = (app, { ctx }, done) => {
  const rateLimit = {
    rateLimit: { max: ctx.config.loginRateLimitPerMinute, timeWindow: "1 minute" },
  };

  app.get(
    API_ROUTES.vaultStatus,
    { preHandler: requireRole(ctx, "viewer") },
    (request): VaultStatus => {
      const auth = authOf(request);
      return ctx.vault.status(auth.session.id, auth.user.id);
    },
  );

  app.post(
    API_ROUTES.vaultUnlock,
    { preHandler: requireRole(ctx, "viewer"), config: rateLimit },
    async (request): Promise<VaultStatus> => {
      const auth = authOf(request);
      const { masterPassword, newMasterPassword } = parse(VaultUnlockRequestSchema, request.body);
      if (!ctx.vault.isInitialized())
        throw conflict("The vault has not been set up", "vault_uninitialized");
      const audit = auditFor(ctx, request);
      const access = ctx.vault.accessState(auth.user.id);
      if (access !== "none") {
        // Check first, so a temporary or non-compliant password never unlocks on its own.
        if (!(await ctx.vault.verifyMasterPassword(auth.user.id, masterPassword))) {
          audit({ action: "vault.unlock", result: "failure" });
          throw unauthorized("Wrong master password", "invalid_master_password");
        }
        const mustReplace =
          access === "must_change" ||
          !ctx.auth.meetsPolicy("master", masterPassword, auth.user.username);
        if (mustReplace && newMasterPassword === undefined) {
          throw new HttpError(
            409,
            "master_password_change_required",
            access === "must_change"
              ? "This is a temporary master password. Choose your own to continue."
              : "Your master password no longer meets the master password rules. Choose a new one to continue.",
          );
        }
        if (newMasterPassword !== undefined) {
          if (newMasterPassword === masterPassword) {
            throw badRequest("Choose a different master password", "master_password_reused");
          }
          ctx.auth.assertPolicy(
            "master",
            newMasterPassword,
            auth.user.username,
            "New master password",
          );
        }
      } else if (auth.user.role !== "admin" || !ctx.vault.legacySharedPasswordOpen()) {
        audit({ action: "vault.unlock", result: "denied", detail: { reason: "no_access" } });
        throw forbidden(
          "You have no master password yet. Ask the superuser or an admin to give you vault access.",
          "vault_no_access",
        );
      }
      const result = await ctx.vault.unlock(auth.session.id, auth.user.id, masterPassword, true);
      if (!result.ok) {
        audit({ action: "vault.unlock", result: "failure" });
        throw unauthorized("Wrong master password", "invalid_master_password");
      }
      if (newMasterPassword !== undefined) {
        await ctx.vault.setOwnMasterPassword(auth.session.id, auth.user.id, newMasterPassword);
        audit({
          action: "vault.master_password.change",
          result: "success",
          detail: { at: "unlock" },
        });
      }
      audit({
        action: "vault.unlock",
        result: "success",
        ...(result.claimedLegacy ? { detail: { claimedSharedPassword: true } } : {}),
      });
      return ctx.vault.status(auth.session.id, auth.user.id);
    },
  );

  app.post(
    API_ROUTES.vaultLock,
    { preHandler: requireRole(ctx, "viewer") },
    (request): VaultStatus => {
      const auth = authOf(request);
      if (ctx.vault.lockSession(auth.session.id, "manual")) {
        auditFor(ctx, request)({ action: "vault.lock", result: "success" });
      }
      return ctx.vault.status(auth.session.id, auth.user.id);
    },
  );

  /** Change your own master password (re-seals only your copy of the vault key). */
  app.post(
    API_ROUTES.vaultMasterPassword,
    { preHandler: requireRole(ctx, "viewer"), config: rateLimit },
    async (request): Promise<VaultStatus> => {
      const auth = authOf(request);
      const body = parse(ChangeMasterPasswordRequestSchema, request.body);
      if (ctx.vault.accessState(auth.user.id) === "none") {
        throw forbidden("You have no master password yet", "vault_no_access");
      }
      if (body.newMasterPassword === body.currentMasterPassword) {
        throw badRequest("Choose a different master password", "master_password_reused");
      }
      ctx.auth.assertPolicy(
        "master",
        body.newMasterPassword,
        auth.user.username,
        "New master password",
      );
      const ok = await ctx.vault.changeMasterPassword(
        auth.user.id,
        body.currentMasterPassword,
        body.newMasterPassword,
      );
      auditFor(
        ctx,
        request,
      )({
        action: "vault.master_password.change",
        result: ok ? "success" : "failure",
      });
      if (!ok) throw unauthorized("Wrong master password", "invalid_master_password");
      return ctx.vault.status(auth.session.id, auth.user.id);
    },
  );

  /** Stop accepting the pre-upgrade shared master password. */
  app.post(
    API_ROUTES.vaultRetireShared,
    { preHandler: requireRole(ctx, "admin") },
    (request): VaultStatus => {
      const auth = authOf(request);
      const superuser = ctx.auth.findSuperuser();
      if (superuser !== undefined && !auth.user.isSuperuser) {
        throw forbidden("Only the superuser can do this", "superuser_required");
      }
      if (ctx.vault.accessState(auth.user.id) === "none") {
        throw conflict(
          "Unlock the vault once yourself first, so you have your own master password",
          "vault_no_access",
        );
      }
      if (ctx.vault.retireLegacySharedPassword()) {
        auditFor(ctx, request)({ action: "vault.shared_password.retire", result: "success" });
      }
      return ctx.vault.status(auth.session.id, auth.user.id);
    },
  );

  done();
};
