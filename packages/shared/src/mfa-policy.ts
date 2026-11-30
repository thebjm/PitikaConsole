import { z } from "zod";
import { IdSchema, PasswordSchema } from "./domain.js";
import { RoleSchema } from "./schemas.js";
import type { Role } from "./schemas.js";
import { SecondFactorSchema } from "./accounts.js";

/**
 * Two-factor authentication policy, set by the superuser (organisation head).
 *
 * - "required": everyone must use an authenticator app (the default; same as before this policy
 *   existed on servers reachable from the network).
 * - "optional": everyone decides for themselves.
 * - "custom": a default plus rules for roles, user groups and single users.
 *
 * In custom mode the most specific rule wins: a rule for the user, then any group or role rule
 * that says "required", then group or role rules that say "optional", then the default.
 *
 * Whatever the policy, someone who has set up an authenticator is always asked for a code at
 * sign-in until they turn it off.
 */
export const MfaRequirementSchema = z.enum(["required", "optional"]);
export type MfaRequirement = z.infer<typeof MfaRequirementSchema>;

export const MfaPolicyModeSchema = z.enum(["required", "optional", "custom"]);
export type MfaPolicyMode = z.infer<typeof MfaPolicyModeSchema>;

/** Most rules a policy may hold per kind (keeps requests and the resolver small). */
export const MFA_POLICY_MAX_RULES = 1000;

export const MfaPolicySchema = z.object({
  mode: MfaPolicyModeSchema,
  /** Custom mode: what applies when no rule matches. */
  defaultRequirement: MfaRequirementSchema,
  /** Custom mode: per role (admin / operator / viewer); a missing role has no rule. */
  roles: z.partialRecord(RoleSchema, MfaRequirementSchema),
  /** Custom mode: per user group (including the built-in Everyone group). */
  groups: z
    .array(z.object({ groupId: IdSchema, requirement: MfaRequirementSchema }))
    .max(MFA_POLICY_MAX_RULES),
  /** Custom mode: per user; beats every other rule. */
  users: z
    .array(z.object({ userId: IdSchema, requirement: MfaRequirementSchema }))
    .max(MFA_POLICY_MAX_RULES),
});
export type MfaPolicy = z.infer<typeof MfaPolicySchema>;

export const UpdateMfaPolicyRequestSchema = MfaPolicySchema.superRefine((value, ctx) => {
  const seen = (ids: string[], kind: string) => {
    if (new Set(ids).size !== ids.length) {
      ctx.addIssue({ code: "custom", message: `Each ${kind} can only have one rule` });
    }
  };
  seen(
    value.groups.map((g) => g.groupId),
    "group",
  );
  seen(
    value.users.map((u) => u.userId),
    "user",
  );
});
export type UpdateMfaPolicyRequest = z.input<typeof UpdateMfaPolicyRequestSchema>;

export const REQUIRED_FOR_EVERYONE: MfaPolicy = {
  mode: "required",
  defaultRequirement: "required",
  roles: {},
  groups: [],
  users: [],
};

/** Where an effective requirement comes from, for the Users list. */
export const MfaRuleSourceSchema = z.enum(["everyone", "user", "group", "role", "default"]);
export type MfaRuleSource = z.infer<typeof MfaRuleSourceSchema>;

export interface MfaSubject {
  userId: string;
  role: Role;
  /** Every user group the user is in, including the built-in Everyone group. */
  groupIds: readonly string[];
}

export interface MfaResolution {
  required: boolean;
  source: MfaRuleSource;
  /** Group id when source is "group". */
  groupId?: string;
}

/** The one place that decides whether a user must use 2FA (server and UI share it). */
export function resolveMfaRequirement(policy: MfaPolicy, subject: MfaSubject): MfaResolution {
  if (policy.mode === "required") return { required: true, source: "everyone" };
  if (policy.mode === "optional") return { required: false, source: "everyone" };
  const own = policy.users.find((rule) => rule.userId === subject.userId);
  if (own !== undefined) return { required: own.requirement === "required", source: "user" };
  const groups = policy.groups.filter((rule) => subject.groupIds.includes(rule.groupId));
  const role = policy.roles[subject.role];
  const requiredGroup = groups.find((rule) => rule.requirement === "required");
  if (requiredGroup !== undefined) {
    return { required: true, source: "group", groupId: requiredGroup.groupId };
  }
  if (role === "required") return { required: true, source: "role" };
  const optionalGroup = groups.find((rule) => rule.requirement === "optional");
  if (optionalGroup !== undefined) {
    return { required: false, source: "group", groupId: optionalGroup.groupId };
  }
  if (role === "optional") return { required: false, source: "role" };
  return { required: policy.defaultRequirement === "required", source: "default" };
}

/** True when this policy can let at least someone sign in without a second factor. */
export function policyAllowsSkipping(policy: MfaPolicy): boolean {
  if (policy.mode === "required") return false;
  if (policy.mode === "optional") return true;
  return (
    policy.defaultRequirement === "optional" ||
    Object.values(policy.roles).includes("optional") ||
    policy.groups.some((g) => g.requirement === "optional") ||
    policy.users.some((u) => u.requirement === "optional")
  );
}

export const MfaEffectiveSchema = z.object({
  userId: IdSchema,
  required: z.boolean(),
  source: MfaRuleSourceSchema,
  groupId: IdSchema.optional(),
});
export type MfaEffective = z.infer<typeof MfaEffectiveSchema>;

export const MfaPolicyResponseSchema = z.object({
  policy: MfaPolicySchema,
  /** "saved" once the superuser has saved a policy; "initial" = the starting default. */
  source: z.enum(["saved", "initial"]),
  /** Why the starting default is what it is (env var / network exposure), for the page. */
  initialReason: z.string(),
  /** The server listens beyond this machine (LAN mode). */
  lanExposed: z.boolean(),
  /** Per user: must they use 2FA, and which rule decided it. */
  effective: z.array(MfaEffectiveSchema),
  updatedAt: z.iso.datetime().nullable(),
});
export type MfaPolicyResponse = z.infer<typeof MfaPolicyResponseSchema>;

/** Turn your own 2FA off (only when the policy lets you): password + a current code. */
export const DisableMfaRequestSchema = z.intersection(
  z.object({ password: PasswordSchema }),
  SecondFactorSchema,
);
export type DisableMfaRequest = z.input<typeof DisableMfaRequestSchema>;
