import type { FastifyPluginCallback, FastifyReply } from "fastify";
import QRCode from "qrcode";
import {
  API_ROUTES,
  LoginRequestSchema,
  MfaCodeRequestSchema,
  SetupRequestSchema,
  checkPasswordStrength,
} from "@pitikaconsole/shared";
import type {
  LoginResponse,
  MeResponse,
  MfaEnrollResponse,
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
import type { CodeOutcome } from "./service.js";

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
  ): LoginResponse => {
    setSessionCookie(ctx, reply, token);
    const resolved = ctx.auth.resolveSession(token);
    if (resolved === null) throw new Error("session vanished right after creation");
    return { state, csrfToken: resolved.session.csrfToken };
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

  app.get(API_ROUTES.setupStatus, (): SetupStatus => ({ setupComplete: isSetupComplete(ctx) }));

  app.post(API_ROUTES.setup, { config: rateLimit }, async (request, reply) => {
    const body = parse(SetupRequestSchema, request.body);
    if (isSetupComplete(ctx) || setupInProgress) {
      throw conflict("Setup has already been completed", "setup_complete");
    }
    const masterProblems = checkPasswordStrength(body.masterPassword, body.username);
    if (masterProblems.length > 0) {
      throw badRequest(
        `Master password: ${masterProblems.map((p) => p.message).join("; ")}`,
        "weak_password",
      );
    }
    if (body.masterPassword === body.password) {
      throw badRequest(
        "Use a different master password from the admin login password",
        "master_password_reused",
      );
    }
    ctx.auth.assertStrongPassword(body.password, body.username);

    setupInProgress = true;
    try {
      const admin = await ctx.auth.createUser({
        username: body.username,
        password: body.password,
        role: "admin",
      });
      try {
        await ctx.vault.initialize(body.masterPassword);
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
      });
      // The first admin must enrol TOTP before doing anything else.
      const token = ctx.auth.createSession(
        admin.id,
        "mfa_enrollment_required",
        clientInfo(request),
      );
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
    if (request.auth !== null) ctx.auth.deleteSession(request.auth.session.id);
    ctx.audit.record({
      action: outcome.state === "mfa_pending" ? "login.password" : "login",
      result: "success",
      userId: outcome.user.id,
      username: outcome.user.username,
      ...(outcome.via === "ldap" ? { detail: { via: "ldap", role: outcome.user.role } } : {}),
      clientIp: request.ip,
    });
    return respondWithSession(reply, outcome.token, outcome.state);
  });

  app.post(
    API_ROUTES.mfa,
    { config: rateLimit, preHandler: requireSessionState(["mfa_pending"]) },
    (request, reply) => {
      const auth = authOf(request);
      const { code } = parse(MfaCodeRequestSchema, request.body);
      const outcome = ctx.auth.completeMfa(auth, code, clientInfo(request));
      ctx.audit.record({
        action: "login",
        result: outcome.ok ? "success" : "failure",
        userId: auth.user.id,
        username: auth.user.username,
        detail: outcome.ok ? { mfa: true } : { mfa: true, reason: outcome.reason },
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
      mfaRequiredForAll: ctx.auth.policy.mfaRequiredForAll,
    };
  });

  app.post(
    API_ROUTES.mfaEnroll,
    { preHandler: requireSessionState(["mfa_enrollment_required", "authenticated"]) },
    async (request): Promise<MfaEnrollResponse> => {
      const auth = authOf(request);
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
      return respondWithSession(reply, outcome.token, outcome.state);
    },
  );

  done();
};
