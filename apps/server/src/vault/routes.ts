import type { FastifyPluginCallback } from "fastify";
import {
  API_ROUTES,
  ChangeMasterPasswordRequestSchema,
  CreatePersonalVaultRequestSchema,
  RecoverVaultRequestSchema,
  VaultUnlockRequestSchema,
} from "@pitikaconsole/shared";
import type {
  CreateRecoveryKeyResponse,
  RecoveryKeyStatus,
  VaultStatus,
} from "@pitikaconsole/shared";
import type { AppContext } from "../context.js";
import { auditFor, authOf, parse, requireRole } from "../context.js";
import { HttpError, badRequest, conflict, forbidden, unauthorized } from "../lib/errors.js";
import { InvalidRecoveryKeyError, VaultLockedError, VaultResetError } from "./vault.js";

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
      // The pre-upgrade shared master password: only the superuser (or, before one is designated,
      // the admin doing the upgrade) may still claim a copy with it. Everyone else gets shared
      // access from the superuser, so a removed person cannot let themselves back in this way.
      const superuser = ctx.auth.findSuperuser();
      const allowLegacy = superuser === undefined || superuser.id === auth.user.id;
      if (ctx.vault.hasMasterPassword(auth.user.id)) {
        // Check first, so a temporary or non-compliant password never unlocks on its own.
        if (!(await ctx.vault.verifyMasterPassword(auth.user.id, masterPassword))) {
          audit({ action: "vault.unlock", result: "failure" });
          throw unauthorized("Wrong master password", "invalid_master_password");
        }
        const temporary = ctx.vault.mustChangeMasterPassword(auth.user.id);
        const mustReplace =
          temporary || !ctx.auth.meetsPolicy("master", masterPassword, auth.user.username);
        if (mustReplace && newMasterPassword === undefined) {
          throw new HttpError(
            409,
            "master_password_change_required",
            temporary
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
      } else if (
        auth.user.role !== "admin" ||
        !ctx.vault.legacySharedPasswordOpen() ||
        !allowLegacy
      ) {
        audit({ action: "vault.unlock", result: "denied", detail: { reason: "no_access" } });
        throw forbidden(
          "You have no master password yet. Create your personal vault, or ask the superuser to give you shared vault access.",
          "vault_no_access",
        );
      }
      const result = await ctx.vault.unlock(
        auth.session.id,
        auth.user.id,
        masterPassword,
        allowLegacy,
      );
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
      const detail: Record<string, unknown> = {};
      if (result.claimedLegacy) detail.claimedSharedPassword = true;
      if (result.claimedGrant) detail.claimedSharedAccess = true;
      if (result.createdPersonal) detail.createdPersonalVault = true;
      audit({
        action: "vault.unlock",
        result: "success",
        ...(Object.keys(detail).length === 0 ? {} : { detail }),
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
      if (!ctx.vault.hasMasterPassword(auth.user.id)) {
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

  /** Someone with no master password at all creates their own (empty) personal vault. */
  app.post(
    API_ROUTES.vaultPersonal,
    { preHandler: requireRole(ctx, "viewer"), config: rateLimit },
    async (request, reply): Promise<VaultStatus> => {
      const auth = authOf(request);
      const { masterPassword } = parse(CreatePersonalVaultRequestSchema, request.body);
      if (!ctx.vault.isInitialized())
        throw conflict("The vault has not been set up", "vault_uninitialized");
      if (ctx.vault.hasMasterPassword(auth.user.id)) {
        throw conflict("You already have a master password: unlock with it", "vault_exists");
      }
      ctx.auth.assertPolicy("master", masterPassword, auth.user.username);
      await ctx.vault.createPersonalVault(auth.session.id, auth.user.id, masterPassword);
      auditFor(ctx, request)({ action: "vault.personal.create", result: "success" });
      void reply.code(201);
      return ctx.vault.status(auth.session.id, auth.user.id);
    },
  );

  const requireSuperuser = (isSuperuser: boolean) => {
    if (!isSuperuser) throw forbidden("Only the superuser can do this", "superuser_required");
  };

  app.get(
    API_ROUTES.vaultRecoveryKey,
    { preHandler: requireRole(ctx, "admin") },
    (request): RecoveryKeyStatus => {
      requireSuperuser(authOf(request).user.isSuperuser);
      return ctx.vault.recoveryStatus();
    },
  );

  /** Make (or replace) the vault recovery key. Shown once; the server keeps only its public half. */
  app.post(
    API_ROUTES.vaultRecoveryKey,
    { preHandler: requireRole(ctx, "admin"), config: rateLimit },
    async (request): Promise<CreateRecoveryKeyResponse> => {
      const auth = authOf(request);
      requireSuperuser(auth.user.isSuperuser);
      const replaced = ctx.vault.recoveryStatus().exists;
      let recoveryKey: string;
      try {
        recoveryKey = await ctx.vault.createRecoveryKey(auth.session.id, auth.user.username);
      } catch (error) {
        if (error instanceof VaultLockedError) {
          throw conflict(
            "Unlock your vault first: the shared vault key is sealed to the recovery key",
            "vault_locked",
          );
        }
        throw error;
      }
      const status = ctx.vault.recoveryStatus();
      auditFor(
        ctx,
        request,
      )({
        action: "vault.recovery_key.create",
        result: "success",
        detail: { replaced, personalCovered: status.personalCovered },
      });
      return { recoveryKey, status };
    },
  );

  /** The superuser forgot their own master password: unlock with the recovery key. */
  app.post(
    API_ROUTES.vaultRecover,
    { preHandler: requireRole(ctx, "admin"), config: rateLimit },
    async (request): Promise<VaultStatus> => {
      const auth = authOf(request);
      requireSuperuser(auth.user.isSuperuser);
      const body = parse(RecoverVaultRequestSchema, request.body);
      ctx.auth.assertPolicy(
        "master",
        body.newMasterPassword,
        auth.user.username,
        "New master password",
      );
      const audit = auditFor(ctx, request);
      try {
        const result = await ctx.vault.recoverOwnVault(
          auth.session.id,
          auth.user.id,
          body.recoveryKey,
          body.newMasterPassword,
          body.allowEmptyPersonal === true,
        );
        audit({
          action: "vault.recover",
          result: "success",
          detail: {
            personalKept: result.personalKept,
            personalRemoved: result.personalRemoved,
            shared: result.shared,
          },
        });
      } catch (error) {
        if (error instanceof InvalidRecoveryKeyError) {
          audit({ action: "vault.recover", result: "failure", detail: { reason: "invalid_key" } });
          throw badRequest("That is not this vault's recovery key", "invalid_recovery_key");
        }
        if (error instanceof VaultResetError) {
          if (error.code === "personal_not_covered") {
            throw conflict(error.message, "personal_not_covered");
          }
          throw conflict(error.message, error.code);
        }
        throw error;
      }
      return ctx.vault.status(auth.session.id, auth.user.id);
    },
  );

  done();
};
