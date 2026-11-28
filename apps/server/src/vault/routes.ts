import type { FastifyPluginCallback } from "fastify";
import { API_ROUTES, VaultUnlockRequestSchema } from "@pitikaconsole/shared";
import type { VaultStatus } from "@pitikaconsole/shared";
import type { AppContext } from "../context.js";
import { auditFor, parse, requireRole } from "../context.js";
import { conflict, unauthorized } from "../lib/errors.js";

export const vaultRoutes: FastifyPluginCallback<{ ctx: AppContext }> = (app, { ctx }, done) => {
  app.get(API_ROUTES.vaultStatus, { preHandler: requireRole(ctx, "viewer") }, (): VaultStatus =>
    ctx.vault.status(),
  );

  app.post(
    API_ROUTES.vaultUnlock,
    {
      preHandler: requireRole(ctx, "admin"),
      config: { rateLimit: { max: ctx.config.loginRateLimitPerMinute, timeWindow: "1 minute" } },
    },
    async (request): Promise<VaultStatus> => {
      const { masterPassword } = parse(VaultUnlockRequestSchema, request.body);
      if (!ctx.vault.isInitialized())
        throw conflict("The vault has not been set up", "vault_uninitialized");
      const ok = await ctx.vault.unlock(masterPassword);
      auditFor(ctx, request)({ action: "vault.unlock", result: ok ? "success" : "failure" });
      if (!ok) throw unauthorized("Wrong master password", "invalid_master_password");
      return ctx.vault.status();
    },
  );

  app.post(
    API_ROUTES.vaultLock,
    { preHandler: requireRole(ctx, "admin") },
    (request): VaultStatus => {
      const wasLocked = ctx.vault.isLocked();
      ctx.vault.lock("manual");
      if (!wasLocked) auditFor(ctx, request)({ action: "vault.lock", result: "success" });
      return ctx.vault.status();
    },
  );

  done();
};
