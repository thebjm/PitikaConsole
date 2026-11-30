import type { FastifyPluginCallback } from "fastify";
import {
  API_ROUTES,
  UpdateMfaPolicyRequestSchema,
  policyAllowsSkipping,
  policyTurnsOff,
} from "@pitikaconsole/shared";
import type { MfaPolicy, MfaPolicyResponse } from "@pitikaconsole/shared";
import type { AppContext } from "../context.js";
import { auditFor, authOf, parse, requireRole } from "../context.js";
import { requireSuperuser } from "../branding/routes.js";

export function mfaPolicyResponse(ctx: AppContext): MfaPolicyResponse {
  const { policy, source, updatedAt } = ctx.mfaPolicy.get();
  return {
    policy,
    source,
    initialReason: ctx.mfaPolicy.initialReason,
    lanExposed: ctx.config.lanExposed,
    effective: ctx.mfaPolicy.effectiveForAll(policy),
    updatedAt,
  };
}

/** What the audit log keeps about a policy: everything (it holds ids, never secrets). */
function summary(policy: MfaPolicy) {
  return {
    mode: policy.mode,
    defaultRequirement: policy.defaultRequirement,
    roles: policy.roles,
    users: policy.users,
    groups: policy.groups,
  };
}

/**
 * Settings → Two-factor authentication. Admins can read it (they see the effective rule per user
 * in the Users list); only the superuser (organisation head) can change it. Every change is
 * audited with the policy before and after.
 */
export const mfaPolicyRoutes: FastifyPluginCallback<{ ctx: AppContext }> = (app, { ctx }, done) => {
  const admin = { preHandler: requireRole(ctx, "admin") };
  const superuser = {
    preHandler: [
      requireRole(ctx, "admin"),
      requireSuperuser(ctx, "change the two-factor authentication policy"),
    ],
  };

  app.get(API_ROUTES.mfaPolicy, admin, (): MfaPolicyResponse => mfaPolicyResponse(ctx));

  app.put(API_ROUTES.mfaPolicy, superuser, (request): MfaPolicyResponse => {
    const body = parse(UpdateMfaPolicyRequestSchema, request.body);
    const before = ctx.mfaPolicy.get();
    const after = ctx.mfaPolicy.save(body, authOf(request).user.id);
    // People waiting at "set up 2FA" who no longer have to may carry on.
    const released = ctx.auth.releaseEnrollmentSessions();
    // People at the code prompt whose 2FA is now off sign in again and go straight in.
    const ended = ctx.auth.endPendingSessionsWhereMfaOff();
    auditFor(
      ctx,
      request,
    )({
      action: "settings.mfa_policy.update",
      result: "success",
      target: "settings:mfa_policy",
      detail: {
        before: { ...summary(before.policy), source: before.source },
        after: summary(after),
        allowsSignInWithoutMfa: policyAllowsSkipping(after),
        turnsMfaOff: policyTurnsOff(after),
        lanExposed: ctx.config.lanExposed,
        ...(released > 0 ? { releasedEnrollmentSessions: released } : {}),
        ...(ended > 0 ? { endedCodePromptSessions: ended } : {}),
      },
    });
    return mfaPolicyResponse(ctx);
  });

  done();
};
