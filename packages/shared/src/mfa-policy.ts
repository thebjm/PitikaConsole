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
 * - "optional": each person decides; someone who has set up an authenticator is asked for a
 *   code at sign-in until they turn it off themselves.
 * - "off": nobody is asked for a code, even with an authenticator set up. The authenticator and
 *   recovery codes are kept, so switching back to "required" or "optional" asks for codes again.
 * - "custom": a default plus rules for roles, user groups and single users.
 *
 * In custom mode the most specific rule wins: a rule for the user, then any group or role rule
 * that says "required", then "optional", then "off", then the default.
 */
export const MfaRequirementSchema = z.enum(["required", "optional", "off"]);
export type MfaRequirement = z.infer<typeof MfaRequirementSchema>;

export const MfaPolicyModeSchema = z.enum(["required", "optional", "off", "custom"]);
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
  requirement: MfaRequirement;
  /** requirement === "required" */
  required: boolean;
  source: MfaRuleSource;
  /** Group id when source is "group". */
  groupId?: string;
}

function resolution(
  requirement: MfaRequirement,
  source: MfaRuleSource,
  groupId?: string,
): MfaResolution {
  return {
    requirement,
    required: requirement === "required",
    source,
    ...(groupId === undefined ? {} : { groupId }),
  };
}

/** Strongest first: a group or role rule saying "required" beats "optional", which beats "off". */
const STRENGTH: readonly MfaRequirement[] = ["required", "optional", "off"];

/** The one place that decides a user's 2FA requirement (server and UI share it). */
export function resolveMfaRequirement(policy: MfaPolicy, subject: MfaSubject): MfaResolution {
  if (policy.mode !== "custom") return resolution(policy.mode, "everyone");
  const own = policy.users.find((rule) => rule.userId === subject.userId);
  if (own !== undefined) return resolution(own.requirement, "user");
  const groups = policy.groups.filter((rule) => subject.groupIds.includes(rule.groupId));
  const role = policy.roles[subject.role];
  for (const level of STRENGTH) {
    const group = groups.find((rule) => rule.requirement === level);
    if (group !== undefined) return resolution(level, "group", group.groupId);
    if (role === level) return resolution(level, "role");
  }
  return resolution(policy.defaultRequirement, "default");
}

function policyUses(policy: MfaPolicy, requirement: MfaRequirement): boolean {
  if (policy.mode !== "custom") return policy.mode === requirement;
  return (
    policy.defaultRequirement === requirement ||
    Object.values(policy.roles).includes(requirement) ||
    policy.groups.some((g) => g.requirement === requirement) ||
    policy.users.some((u) => u.requirement === requirement)
  );
}

/** True when this policy can let at least someone sign in without a second factor. */
export function policyAllowsSkipping(policy: MfaPolicy): boolean {
  return policyUses(policy, "optional") || policyUses(policy, "off");
}

/** True when this policy turns 2FA off for at least someone (nobody asked for a code). */
export function policyTurnsOff(policy: MfaPolicy): boolean {
  return policyUses(policy, "off");
}

export const MfaEffectiveSchema = z.object({
  userId: IdSchema,
  requirement: MfaRequirementSchema,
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
