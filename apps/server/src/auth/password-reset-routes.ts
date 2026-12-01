import type { FastifyPluginCallback } from "fastify";
import {
  API_ROUTES,
  PasswordResetCompleteSchema,
  PasswordResetRequestSchema,
  PasswordResetTokenSchema,
} from "@pitikaconsole/shared";
import type { PasswordResetCheckResponse } from "@pitikaconsole/shared";
import type { AppContext } from "../context.js";
import { parse } from "../context.js";
import { badRequest } from "../lib/errors.js";
import { EMAIL_TOKENS_PER_HOUR, PASSWORD_RESET_TTL_MS } from "./recovery.js";
import { isSetupComplete } from "./routes.js";

export interface PasswordResetRouteOptions {
  ctx: AppContext;
}

/** Whether the sign-in screen offers "Forgot password?" (mail set up and switched on). */
export function passwordResetAvailable(ctx: AppContext): boolean {
  return ctx.mail.ready();
}

const INVALID_LINK = "This reset link is invalid, used or expired";

/**
 * Forgotten sign-in password, for local accounts, by e-mail.
 *
 * - The request always gets the same 204 reply, sent before any e-mail goes out, so neither the
 *   reply nor its timing says whether the account exists, has an e-mail address, is an AD/LDAP
 *   account or is disabled. Only the audit log records what happened.
 * - The link holds a random single-use token (only its SHA-256 is stored), works for 30 minutes,
 *   and replaces any earlier unused password link for that account. It is a different kind of
 *   token from the authenticator-reset link; neither works for the other.
 * - Setting the new password follows the sign-in password policy, ends every session of the
 *   account, and signs nobody in: the person signs in normally afterwards (2FA as the policy
 *   says). It does not touch the vault master password.
 */
export const passwordResetRoutes: FastifyPluginCallback<PasswordResetRouteOptions> = (
  app,
  { ctx },
  done,
) => {
  const rateLimit = {
    rateLimit: { max: ctx.config.loginRateLimitPerMinute, timeWindow: "1 minute" },
  };

  app.post(API_ROUTES.passwordReset, { config: rateLimit }, (request, reply) => {
    const { login } = parse(PasswordResetRequestSchema, request.body);
    const user = isSetupComplete(ctx) ? ctx.auth.findUserByLogin(login) : undefined;
    const audit = (result: "success" | "failure" | "denied", detail: Record<string, unknown>) => {
      ctx.audit.record({
        action: "auth.password_reset.request",
        result,
        userId: user?.id ?? null,
        username: user?.username ?? login.slice(0, 64),
        detail,
        clientIp: request.ip,
      });
    };

    let reason: string | null = null;
    if (!passwordResetAvailable(ctx)) reason = "mail_off";
    else if (user === undefined) reason = "no_such_account";
    else if (user.source !== "local") reason = "directory_user";
    else if (user.disabled) reason = "disabled";
    else if (user.email === null) reason = "no_email";
    else if (
      ctx.auth.recovery.recentEmailTokens(user.id, "password_reset") >= EMAIL_TOKENS_PER_HOUR
    )
      reason = "rate_limited";

    if (reason !== null || user === undefined || user.email === null) {
      audit(reason === "rate_limited" ? "denied" : "failure", {
        matched: user !== undefined,
        reason,
      });
      return reply.code(204).send();
    }

    const token = ctx.auth.recovery.issueEmailToken(
      user.id,
      "password_reset",
      PASSWORD_RESET_TTL_MS,
    );
    const base = ctx.mail.config().publicUrl.replace(/\/+$/, "");
    const link = `${base}/?password-reset=${encodeURIComponent(token)}`;
    const minutes = Math.round(PASSWORD_RESET_TTL_MS / 60_000);
    const email = user.email;
    const username = user.username;
    // Sent after the reply, so a real account does not answer more slowly than a made-up one.
    setImmediate(() => {
      ctx.mail
        .send(
          email,
          "PitikaConsole: reset your password",
          [
            `Someone (hopefully you) asked to reset the PitikaConsole sign-in password for ${username}.`,
            "",
            `Open this link within ${String(minutes)} minutes to choose a new password:`,
            link,
            "",
            "The link works once. Setting a new password signs you out everywhere; then sign in as usual.",
            "Your vault master password does not change. If you forgot that too, ask the superuser to reset it.",
            "If you did not ask for this, ignore this e-mail: your password stays as it is.",
          ].join("\n"),
        )
        .then(
          () => {
            audit("success", { matched: true, sent: true });
          },
          (error: unknown) => {
            request.log.warn({ err: error }, "password reset e-mail failed");
            audit("failure", { matched: true, reason: "send_failed" });
          },
        );
    });
    return reply.code(204).send();
  });

  app.post(
    API_ROUTES.passwordResetCheck,
    { config: rateLimit },
    (request): PasswordResetCheckResponse => {
      const { token } = parse(PasswordResetTokenSchema, request.body);
      const userId = ctx.auth.recovery.peekEmailToken(token, "password_reset");
      const user = userId === null ? undefined : ctx.auth.findUser(userId);
      if (user === undefined || user.disabled || user.source !== "local") {
        throw badRequest(INVALID_LINK, "invalid_token");
      }
      return { username: user.username, passwordPolicy: ctx.auth.passwordPolicies().login };
    },
  );

  app.post(API_ROUTES.passwordResetComplete, { config: rateLimit }, async (request, reply) => {
    const { token, newPassword } = parse(PasswordResetCompleteSchema, request.body);
    const userId = ctx.auth.recovery.peekEmailToken(token, "password_reset");
    const user = userId === null ? undefined : ctx.auth.findUser(userId);
    if (user === undefined || user.disabled || user.source !== "local") {
      ctx.audit.record({
        action: "auth.password_reset.complete",
        result: "failure",
        userId: user?.id ?? null,
        username: user?.username ?? null,
        detail: { reason: "invalid_token" },
        clientIp: request.ip,
      });
      throw badRequest(INVALID_LINK, "invalid_token");
    }
    // Check the new password first (policy, not the current one), so a typo does not burn the link.
    ctx.auth.assertStrongPassword(newPassword, user.username, "New password");
    if (await ctx.auth.verifyPassword(user, newPassword)) {
      throw badRequest("Choose a password you have not been using", "password_reused");
    }
    // Use the link up now: two racing requests cannot both set a password.
    if (ctx.auth.recovery.consumeEmailToken(token, "password_reset") !== user.id) {
      throw badRequest(INVALID_LINK, "invalid_token");
    }
    const ended = await ctx.auth.resetForgottenPassword(user.id, newPassword);
    ctx.auth.recovery.revokeEmailTokens(user.id, "password_reset");
    for (const sessionId of ended) ctx.signin.forgetSession(sessionId);
    ctx.vault.lockUser(user.id, "signed_out");
    ctx.hub.closeWhere((client) => client.userId === user.id);
    ctx.audit.record({
      action: "auth.password_reset.complete",
      result: "success",
      userId: user.id,
      username: user.username,
      detail: { sessionsEnded: ended.length },
      clientIp: request.ip,
    });
    return reply.code(204).send();
  });

  done();
};
