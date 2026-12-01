import type { FastifyPluginCallback, FastifyReply } from "fastify";
import QRCode from "qrcode";
import {
  API_ROUTES,
  LoginRequestSchema,
  MfaCodeRequestSchema,
  MfaEmailResetConfirmSchema,
  MfaLoginRequestSchema,
  SetupRequestSchema,
} from "@pitikaconsole/shared";
import type {
  LoginResponse,
  MeResponse,
  MfaEnrollResponse,
  MfaOptions,
  SessionState,
  SetupStatus,
} from "@pitikaconsole/shared";
import type { AppContext } from "../context.js";
import {
  authOf,
  clearSessionCookie,
  clientInfo,
  parse,
  requireSessionState,
  setSessionCookie,
} from "../context.js";
import { HttpError, badRequest, conflict, forbidden, unauthorized } from "../lib/errors.js";
import { sha256Hex } from "../lib/ids.js";
import type { CodeOutcome, LoginOutcome } from "./service.js";
import { EMAIL_TOKENS_PER_HOUR, EMAIL_TOKEN_TTL_MS } from "./recovery.js";

export interface AuthRouteOptions {
  ctx: AppContext;
}

export function isSetupComplete(ctx: AppContext): boolean {
  return ctx.auth.hasUsers() && ctx.vault.isInitialized();
}

export const authRoutes: FastifyPluginCallback<AuthRouteOptions> = (app, { ctx }, done) => {
  const rateLimit = {
    rateLimit: { max: ctx.config.loginRateLimitPerMinute, timeWindow: "1 minute" },
  };
  let setupInProgress = false;

  /** Rotate to a new session cookie and tell the client its state and CSRF token. */
  const respondWithSession = (
    reply: FastifyReply,
    token: string,
    state: SessionState,
    recoveryCodes?: string[],
  ): LoginResponse => {
    setSessionCookie(ctx, reply, token);
    const resolved = ctx.auth.resolveSession(token);
    if (resolved === null) throw new Error("session vanished right after creation");
    return {
      state,
      csrfToken: resolved.session.csrfToken,
      ...(recoveryCodes === undefined ? {} : { recoveryCodes }),
    };
  };

  /** Audit detail for a successful password step (directory sign-in, 2FA off by policy). */
  const loginDetail = (outcome: Extract<LoginOutcome, { ok: true }>) => {
    const detail: Record<string, unknown> = {};
    if (outcome.via === "ldap") {
      detail.via = "ldap";
      detail.role = outcome.user.role;
    }
    // 2FA turned off by the policy: say so, louder when an authenticator was skipped.
    if (outcome.mfaSkippedByPolicy) detail.mfa = "skipped_by_policy";
    else if (outcome.mfaOff) detail.mfa = "off_by_policy";
    return Object.keys(detail).length === 0 ? undefined : detail;
  };

  const codeFailure = (outcome: Exclude<CodeOutcome, { ok: true }>): HttpError => {
    if (outcome.reason === "too_many_attempts") {
      return unauthorized("Too many wrong codes. Sign in again.", "too_many_attempts");
    }
    if (outcome.reason === "no_enrollment") {
      return conflict("Start MFA enrolment first", "mfa_not_started");
    }
    return unauthorized(
      "That code is not valid. Check your authenticator app's time.",
      "invalid_code",
    );
  };

  app.get(API_ROUTES.setupStatus, (): SetupStatus => ({
    setupComplete: isSetupComplete(ctx),
    // "Forgot password?" on the sign-in screen: only when e-mail is set up and switched on.
    passwordResetAvailable: isSetupComplete(ctx) && ctx.mail.ready(),
  }));

  app.post(API_ROUTES.setup, { config: rateLimit }, async (request, reply) => {
    const body = parse(SetupRequestSchema, request.body);
    if (isSetupComplete(ctx) || setupInProgress) {
      throw conflict("Setup has already been completed", "setup_complete");
    }
    ctx.auth.assertPolicy("master", body.masterPassword, body.username);
    if (body.masterPassword === body.password) {
      throw badRequest(
        "Use a different master password from the admin login password",
        "master_password_reused",
      );
    }
    ctx.auth.assertStrongPassword(body.password, body.username);

    setupInProgress = true;
    try {
      // With an e-mail the first admin is also the superuser (organisation head).
      const admin = await ctx.auth.createUser({
        username: body.username,
        password: body.password,
        role: "admin",
        email: body.email ?? null,
        isSuperuser: body.email !== undefined,
      });
      // The first admin must enrol TOTP before doing anything else.
      const token = ctx.auth.createSession(
        admin.id,
        "mfa_enrollment_required",
        clientInfo(request),
      );
      try {
        await ctx.vault.initialize(admin.id, sha256Hex(token), body.masterPassword);
      } catch (error) {
        ctx.auth.discardUser(admin.id);
        throw error;
      }
      ctx.audit.record({
        action: "setup.complete",
        result: "success",
        userId: admin.id,
        username: admin.username,
        clientIp: request.ip,
        ...(admin.isSuperuser ? { detail: { superuser: true } } : {}),
      });
      return respondWithSession(reply, token, "mfa_enrollment_required");
    } finally {
      setupInProgress = false;
    }
  });

  app.post(API_ROUTES.login, { config: rateLimit }, async (request, reply) => {
    if (!isSetupComplete(ctx)) throw conflict("Finish first-run setup first", "setup_required");
    const body = parse(LoginRequestSchema, request.body);
    const outcome = await ctx.auth.login(body.username, body.password, clientInfo(request));
    if (!outcome.ok) {
      ctx.audit.record({
        action: "login",
        result: "failure",
        userId: outcome.user?.id ?? null,
        username: outcome.user?.username ?? body.username.slice(0, 64),
        detail:
          outcome.detail === undefined
            ? { reason: outcome.reason }
            : { reason: outcome.reason, directory: outcome.detail.slice(0, 200) },
        clientIp: request.ip,
      });
      if (outcome.reason === "unavailable") {
        // Same message whatever the cause, so a failed sign-in reveals nothing about the directory.
        throw new HttpError(
          503,
          "directory_unavailable",
          "AD/LDAP sign-in is not reachable right now. Local accounts still work.",
        );
      }
      if (outcome.reason === "no_role") {
        throw forbidden("Your directory account is not allowed to use PitikaConsole", "no_role");
      }
      if (outcome.reason === "locked") {
        throw new HttpError(
          423,
          "account_locked",
          "Too many failed sign-in attempts for this account. Try again in a few minutes.",
        );
      }
      if (outcome.reason === "disabled") {
        throw forbidden("This account is disabled", "account_disabled");
      }
      throw unauthorized("Invalid username or password", "invalid_credentials");
    }
    // An existing session for this browser is replaced, never reused.
    if (request.auth !== null) {
      ctx.signin.forgetSession(request.auth.session.id);
      ctx.auth.deleteSession(request.auth.session.id);
    }
    // "Sign in with: AD password" connections: keep the AD password for this session, in memory
    // only (sealed; never written to disk, never logged or audited).
    if (outcome.via === "ldap") {
      ctx.signin.rememberDirectoryPassword(
        sha256Hex(outcome.token),
        outcome.user.username,
        body.password,
      );
    }
    const detail = loginDetail(outcome);
    ctx.audit.record({
      action: outcome.state === "mfa_pending" ? "login.password" : "login",
      result: "success",
      userId: outcome.user.id,
      username: outcome.user.username,
      ...(detail === undefined ? {} : { detail }),
      clientIp: request.ip,
    });
    return respondWithSession(reply, outcome.token, outcome.state);
  });

  app.post(
    API_ROUTES.mfa,
    { config: rateLimit, preHandler: requireSessionState(["mfa_pending"]) },
    (request, reply) => {
      const auth = authOf(request);
      const body = parse(MfaLoginRequestSchema, request.body);
      const viaRecovery = "recoveryCode" in body;
      const reset = viaRecovery && body.resetAuthenticator === true;
      const outcome = viaRecovery
        ? ctx.auth.completeMfaWithRecoveryCode(auth, body.recoveryCode, reset, clientInfo(request))
        : ctx.auth.completeMfa(auth, body.code, clientInfo(request));
      const detail: Record<string, unknown> = { mfa: true };
      if (viaRecovery) detail.recoveryCode = true;
      if (reset) detail.authenticatorReset = true;
      if (!outcome.ok) detail.reason = outcome.reason;
      if (outcome.ok && viaRecovery) {
        detail.recoveryCodesLeft = ctx.auth.recovery.remaining(auth.user.id);
      }
      ctx.audit.record({
        action: "login",
        result: outcome.ok ? "success" : "failure",
        userId: auth.user.id,
        username: auth.user.username,
        detail,
        clientIp: request.ip,
      });
      if (!outcome.ok) {
        if (outcome.reason === "too_many_attempts") clearSessionCookie(ctx, reply);
        throw codeFailure(outcome);
      }
      return respondWithSession(reply, outcome.token, outcome.state);
    },
  );

  app.post(API_ROUTES.logout, (request, reply) => {
    const auth = request.auth;
    if (auth !== null) {
      ctx.vault.lockSession(auth.session.id, "signed_out");
      ctx.signin.forgetSession(auth.session.id);
      ctx.auth.deleteSession(auth.session.id);
      ctx.hub.closeWhere((client) => client.sessionId === auth.session.id);
      ctx.audit.record({
        action: "logout",
        result: "success",
        userId: auth.user.id,
        username: auth.user.username,
        clientIp: request.ip,
      });
    }
    clearSessionCookie(ctx, reply);
    return reply.code(204).send();
  });

  app.get(API_ROUTES.me, (request): MeResponse => {
    const auth = authOf(request);
    return {
      state: auth.session.state,
      user: ctx.auth.toUser(auth.user),
      csrfToken: auth.session.csrfToken,
      mfaRequiredForAll: ctx.auth.mfaRequiredForEveryone(),
      superuserExists: ctx.auth.findSuperuser() !== undefined,
      passwordPolicies: ctx.auth.passwordPolicies(),
    };
  });

  // ───────────── Lost authenticator ─────────────

  const emailResetAvailable = (email: string | null): boolean => email !== null && ctx.mail.ready();

  app.get(
    API_ROUTES.mfaOptions,
    { preHandler: requireSessionState(["mfa_pending"]) },
    (request): MfaOptions => {
      const auth = authOf(request);
      return {
        recoveryCodesAvailable: ctx.auth.recovery.remaining(auth.user.id) > 0,
        emailResetAvailable: emailResetAvailable(auth.user.email),
      };
    },
  );

  /**
   * E-mail a one-time link that removes the authenticator. Only after the password step (an
   * mfa_pending session), only to the address on the account, at most a few per hour. The link
   * alone signs nobody in: after using it the person still needs their password, then sets up a
   * new authenticator.
   */
  app.post(
    API_ROUTES.mfaEmailReset,
    { config: rateLimit, preHandler: requireSessionState(["mfa_pending"]) },
    async (request, reply) => {
      const auth = authOf(request);
      const audit = (result: "success" | "failure" | "denied", detail: Record<string, unknown>) => {
        ctx.audit.record({
          action: "mfa.reset.email",
          result,
          userId: auth.user.id,
          username: auth.user.username,
          detail,
          clientIp: request.ip,
        });
      };
      const email = auth.user.email;
      if (email === null || !emailResetAvailable(email)) {
        throw conflict("E-mail reset is not available for this account", "email_reset_unavailable");
      }
      if (ctx.auth.recovery.recentEmailTokens(auth.user.id) >= EMAIL_TOKENS_PER_HOUR) {
        audit("denied", { reason: "rate_limited" });
        throw new HttpError(
          429,
          "rate_limited",
          "Too many reset e-mails. Wait an hour, or use a recovery code.",
        );
      }
      const token = ctx.auth.recovery.issueEmailToken(auth.user.id);
      const base = ctx.mail.config().publicUrl.replace(/\/+$/, "");
      const link = `${base}/?mfa-reset=${encodeURIComponent(token)}`;
      const minutes = Math.round(EMAIL_TOKEN_TTL_MS / 60_000);
      try {
        await ctx.mail.send(
          email,
          "PitikaConsole: reset your authenticator",
          [
            `Someone (hopefully you) signed in to PitikaConsole as ${auth.user.username} and asked to reset the authenticator app.`,
            "",
            `Open this link within ${String(minutes)} minutes to remove the old authenticator:`,
            link,
            "",
            "Then sign in with your password again and set up a new authenticator.",
            "The link works once. If you did not ask for this, ignore this e-mail and tell your admin.",
          ].join("\n"),
        );
      } catch (error) {
        audit("failure", { reason: "send_failed" });
        request.log.warn({ err: error }, "mfa reset e-mail failed");
        throw new HttpError(
          502,
          "mail_failed",
          "The reset e-mail could not be sent. Use a recovery code or ask an admin.",
        );
      }
      audit("success", { sent: true });
      return reply.code(204).send();
    },
  );

  app.post(API_ROUTES.mfaEmailResetConfirm, { config: rateLimit }, (request, reply) => {
    const { token } = parse(MfaEmailResetConfirmSchema, request.body);
    const userId = ctx.auth.recovery.consumeEmailToken(token);
    if (userId === null) {
      ctx.audit.record({
        action: "mfa.reset.email.confirm",
        result: "failure",
        clientIp: request.ip,
      });
      throw badRequest("This reset link is invalid, used or expired", "invalid_token");
    }
    const user = ctx.auth.findUser(userId);
    ctx.auth.clearAuthenticator(userId);
    ctx.auth.revokeUserSessions(userId);
    ctx.vault.lockUser(userId, "signed_out");
    ctx.hub.closeWhere((client) => client.userId === userId);
    ctx.audit.record({
      action: "mfa.reset.email.confirm",
      result: "success",
      userId,
      username: user?.username ?? null,
      clientIp: request.ip,
    });
    return reply.code(204).send();
  });

  app.post(
    API_ROUTES.mfaEnroll,
    { preHandler: requireSessionState(["mfa_enrollment_required", "authenticated"]) },
    async (request): Promise<MfaEnrollResponse> => {
      const auth = authOf(request);
      if (auth.session.state === "authenticated" && auth.user.totpSecret !== null) {
        // Moving to a new phone needs the old factor (or a recovery code): /me/mfa/replace.
        throw conflict(
          "Confirm with your password and a current code to replace the authenticator",
          "mfa_replace_required",
        );
      }
      const { secret, uri } = ctx.auth.beginEnrollment(auth.user);
      const svg = await QRCode.toString(uri, { type: "svg", errorCorrectionLevel: "M", margin: 2 });
      ctx.audit.record({
        action: "mfa.enroll.start",
        result: "success",
        userId: auth.user.id,
        username: auth.user.username,
        clientIp: request.ip,
      });
      return {
        otpauthUri: uri,
        secret,
        qrSvgDataUrl: `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`,
      };
    },
  );

  app.post(
    API_ROUTES.mfaVerify,
    {
      config: rateLimit,
      preHandler: requireSessionState(["mfa_enrollment_required", "authenticated"]),
    },
    (request, reply) => {
      const auth = authOf(request);
      const { code } = parse(MfaCodeRequestSchema, request.body);
      const outcome = ctx.auth.confirmEnrollment(auth, code, clientInfo(request));
      ctx.audit.record({
        action: "mfa.enroll",
        result: outcome.ok ? "success" : "failure",
        userId: auth.user.id,
        username: auth.user.username,
        clientIp: request.ip,
      });
      if (!outcome.ok) throw codeFailure(outcome);
      ctx.hub.closeWhere(
        (client) => client.userId === auth.user.id && client.sessionId !== auth.session.id,
      );
      return respondWithSession(reply, outcome.token, outcome.state, outcome.recoveryCodes);
    },
  );

  done();
};
