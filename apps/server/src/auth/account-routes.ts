import type { FastifyPluginCallback } from "fastify";
import {
  API_ROUTES,
  ChangePasswordRequestSchema,
  DesignateSuperuserRequestSchema,
  DisableMfaRequestSchema,
  MailTestRequestSchema,
  RegenerateRecoveryCodesRequestSchema,
  ReplaceAuthenticatorRequestSchema,
  TransferSuperuserRequestSchema,
  UpdateMailSettingsRequestSchema,
  UpdateOwnEmailRequestSchema,
} from "@pitikaconsole/shared";
import type {
  LoginResponse,
  MailSettingsResponse,
  MailTestResult,
  RecoveryCodesResponse,
  RecoveryCodesStatus,
  User,
} from "@pitikaconsole/shared";
import type { FastifyRequest } from "fastify";
import type { AppContext } from "../context.js";
import {
  auditFor,
  authOf,
  clientInfo,
  parse,
  requireRole,
  requireSessionState,
  setSessionCookie,
} from "../context.js";
import { badRequest, conflict, forbidden, unauthorized } from "../lib/errors.js";
import { SmtpError } from "../mail/smtp.js";
import type { ResolvedSession } from "./service.js";

/**
 * Your own account (password, e-mail, recovery codes, replacing the authenticator), the
 * superuser role, and the optional SMTP mail settings.
 */
export const accountRoutes: FastifyPluginCallback<{ ctx: AppContext }> = (app, { ctx }, done) => {
  const rateLimit = {
    rateLimit: { max: ctx.config.loginRateLimitPerMinute, timeWindow: "1 minute" },
  };
  const signedIn = { preHandler: requireRole(ctx, "viewer") };
  const admin = { preHandler: requireRole(ctx, "admin") };

  /**
   * Re-authentication for sensitive changes: the sign-in password (local accounts; AD/LDAP users
   * have none here) plus a second factor when the account has an authenticator.
   */
  const reauthenticate = async (
    request: FastifyRequest,
    auth: ResolvedSession,
    body: { password?: string | undefined; code?: string; recoveryCode?: string },
  ): Promise<void> => {
    const audit = auditFor(ctx, request);
    if (auth.user.source === "local") {
      if (
        body.password === undefined ||
        !(await ctx.auth.verifyPassword(auth.user, body.password))
      ) {
        audit({ action: "reauth", result: "failure", detail: { factor: "password" } });
        throw unauthorized("Wrong password", "invalid_credentials");
      }
    }
    if (auth.user.totpSecret !== null) {
      const proof =
        body.recoveryCode !== undefined
          ? { recoveryCode: body.recoveryCode }
          : body.code !== undefined
            ? { code: body.code }
            : null;
      if (proof === null || !ctx.auth.verifySecondFactor(auth.user, proof)) {
        audit({ action: "reauth", result: "failure", detail: { factor: "mfa" } });
        throw unauthorized("That code is not valid", "invalid_code");
      }
    }
  };

  // ───────────── Own password and e-mail ─────────────

  /** Works while a password change is required (the only thing such a session may do). */
  app.post(
    API_ROUTES.mePassword,
    { config: rateLimit, preHandler: requireSessionState(["authenticated"]) },
    async (request, reply) => {
      const auth = authOf(request);
      const body = parse(ChangePasswordRequestSchema, request.body);
      const outcome = await ctx.auth.changeOwnPassword(
        auth,
        body.currentPassword,
        body.newPassword,
      );
      auditFor(
        ctx,
        request,
      )({ action: "user.password.change", result: outcome === "ok" ? "success" : "failure" });
      if (outcome !== "ok") throw unauthorized("Wrong current password", "invalid_credentials");
      ctx.hub.closeWhere(
        (client) => client.userId === auth.user.id && client.sessionId !== auth.session.id,
      );
      return reply.code(204).send();
    },
  );

  app.put(
    API_ROUTES.meEmail,
    { ...signedIn, config: rateLimit },
    async (request): Promise<User> => {
      const auth = authOf(request);
      const body = parse(UpdateOwnEmailRequestSchema, request.body);
      if (auth.user.source === "local") {
        if (
          body.password === undefined ||
          !(await ctx.auth.verifyPassword(auth.user, body.password))
        ) {
          throw unauthorized("Wrong password", "invalid_credentials");
        }
      }
      const updated = ctx.auth.setOwnEmail(auth.user.id, body.email);
      auditFor(
        ctx,
        request,
      )({ action: "user.email.change", result: "success", detail: { set: body.email !== null } });
      return ctx.auth.toUser(updated);
    },
  );

  // ───────────── Recovery codes and authenticator ─────────────

  app.get(API_ROUTES.meRecoveryCodes, signedIn, (request): RecoveryCodesStatus => {
    const auth = authOf(request);
    return {
      remaining: ctx.auth.recovery.remaining(auth.user.id),
      generatedAt: ctx.auth.recovery.generatedAt(auth.user.id),
    };
  });

  app.post(
    API_ROUTES.meRecoveryCodes,
    { ...signedIn, config: rateLimit },
    async (request): Promise<RecoveryCodesResponse> => {
      const auth = authOf(request);
      if (auth.user.totpSecret === null) {
        throw conflict("Set up an authenticator first", "mfa_not_enrolled");
      }
      const body = parse(RegenerateRecoveryCodesRequestSchema, request.body);
      await reauthenticate(request, auth, body);
      const codes = ctx.auth.recovery.generate(auth.user.id);
      auditFor(ctx, request)({ action: "mfa.recovery_codes.regenerate", result: "success" });
      return { codes };
    },
  );

  /** New phone: prove the old factor (or a recovery code), then set up a new authenticator. */
  app.post(
    API_ROUTES.meReplaceAuthenticator,
    { ...signedIn, config: rateLimit },
    async (request, reply): Promise<LoginResponse> => {
      const auth = authOf(request);
      if (auth.user.totpSecret === null) {
        throw conflict("There is no authenticator to replace", "mfa_not_enrolled");
      }
      const body = parse(ReplaceAuthenticatorRequestSchema, request.body);
      await reauthenticate(request, auth, body);
      const token = ctx.auth.replaceAuthenticator(auth, clientInfo(request));
      ctx.hub.closeWhere((client) => client.userId === auth.user.id);
      auditFor(ctx, request)({ action: "mfa.replace", result: "success" });
      setSessionCookie(ctx, reply, token);
      const resolved = ctx.auth.resolveSession(token);
      if (resolved === null) throw new Error("session vanished right after creation");
      return { state: resolved.session.state, csrfToken: resolved.session.csrfToken };
    },
  );

  /**
   * Turn your own 2FA off. Only when the organisation's 2FA policy makes it optional for you;
   * needs your sign-in password (AD/LDAP users: the directory password) and a current code or a
   * recovery code. The authenticator and its recovery codes are removed.
   */
  app.post(
    API_ROUTES.meDisableMfa,
    { ...signedIn, config: rateLimit },
    async (request): Promise<User> => {
      const auth = authOf(request);
      const audit = auditFor(ctx, request);
      const body = parse(DisableMfaRequestSchema, request.body);
      if (auth.user.totpSecret === null) {
        throw conflict("Two-factor authentication is not turned on", "mfa_not_enrolled");
      }
      if (ctx.auth.mfaRequiredFor(auth.user)) {
        audit({
          action: "mfa.disable",
          result: "denied",
          detail: { reason: "required_by_policy" },
        });
        throw forbidden(
          "Two-factor authentication is required for your account by the organisation policy",
          "mfa_required_by_policy",
        );
      }
      if (!(await ctx.auth.verifyAnyPassword(auth.user, body.password))) {
        audit({ action: "mfa.disable", result: "failure", detail: { factor: "password" } });
        throw unauthorized("Wrong password", "invalid_credentials");
      }
      const proof =
        "recoveryCode" in body ? { recoveryCode: body.recoveryCode } : { code: body.code };
      if (!ctx.auth.verifySecondFactor(auth.user, proof)) {
        audit({ action: "mfa.disable", result: "failure", detail: { factor: "mfa" } });
        throw unauthorized("That code is not valid", "invalid_code");
      }
      const updated = ctx.auth.disableOwnMfa(auth.user);
      audit({
        action: "mfa.disable",
        result: "success",
        target: `user:${auth.user.id}`,
        detail: { via: "recoveryCode" in body ? "recovery_code" : "code" },
      });
      return ctx.auth.toUser(updated);
    },
  );

  // ───────────── Superuser ─────────────

  app.post(API_ROUTES.superuser, admin, (request): User => {
    const body = parse(DesignateSuperuserRequestSchema, request.body);
    const updated = ctx.auth.designateSuperuser(body.userId, body.email);
    auditFor(
      ctx,
      request,
    )({ action: "superuser.designate", result: "success", target: `user:${updated.id}` });
    return ctx.auth.toUser(updated);
  });

  app.post(
    API_ROUTES.superuserTransfer,
    { ...admin, config: rateLimit },
    async (request): Promise<User> => {
      const auth = authOf(request);
      if (!auth.user.isSuperuser) {
        throw forbidden("Only the superuser can transfer the role", "superuser_required");
      }
      const body = parse(TransferSuperuserRequestSchema, request.body);
      if (!(await ctx.auth.verifyPassword(auth.user, body.password))) {
        auditFor(ctx, request)({ action: "superuser.transfer", result: "failure" });
        throw unauthorized("Wrong password", "invalid_credentials");
      }
      const updated = ctx.auth.transferSuperuser(auth.user.id, body.userId, body.email);
      auditFor(
        ctx,
        request,
      )({
        action: "superuser.transfer",
        result: "success",
        target: `user:${updated.id}`,
        detail: { from: auth.user.id },
      });
      return ctx.auth.toUser(updated);
    },
  );

  // ───────────── Mail (SMTP) ─────────────

  app.get(API_ROUTES.mail, admin, (): MailSettingsResponse => ctx.mail.response());

  app.put(API_ROUTES.mail, admin, (request): MailSettingsResponse => {
    const body = parse(UpdateMailSettingsRequestSchema, request.body);
    let changed: string[];
    try {
      changed = ctx.mail.update(body.config, body.password, authOf(request).user.id);
    } catch (error) {
      if (error instanceof SmtpError) throw badRequest(error.message, "validation_failed");
      throw error;
    }
    auditFor(
      ctx,
      request,
    )({ action: "settings.mail.update", result: "success", detail: { changed } });
    return ctx.mail.response();
  });

  app.post(
    API_ROUTES.mailTest,
    { ...admin, config: rateLimit },
    async (request): Promise<MailTestResult> => {
      const body = parse(MailTestRequestSchema, request.body);
      const audit = auditFor(ctx, request);
      try {
        await ctx.mail.send(
          body.to,
          "PitikaConsole test e-mail",
          "This is a test e-mail from PitikaConsole. Mail settings work.",
          { config: body.config, password: body.password },
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : "The test e-mail failed";
        audit({
          action: "settings.mail.test",
          result: "failure",
          detail: { error: message.slice(0, 200) },
        });
        return { ok: false, message };
      }
      audit({ action: "settings.mail.test", result: "success" });
      return { ok: true, message: `Sent a test e-mail to ${body.to}.` };
    },
  );

  done();
};
