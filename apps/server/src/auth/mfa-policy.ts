import { eq, inArray } from "drizzle-orm";
import { REQUIRED_FOR_EVERYONE, resolveMfaRequirement } from "@pitikaconsole/shared";
import type {
  MfaEffective,
  MfaPolicy,
  MfaRequirement,
  MfaResolution,
  Role,
  UpdateMfaPolicyRequest,
} from "@pitikaconsole/shared";
import type { Db } from "../db/index.js";
import {
  mfaGroupRules,
  mfaPolicy,
  mfaUserRules,
  userGroupMembers,
  userGroups,
  users,
} from "../db/schema.js";
import { badRequest } from "../lib/errors.js";
import { nowIso } from "../lib/ids.js";

const ROW_ID = 1;

/** Starting policy until the superuser saves one (see config.requireMfaForAll). */
export function initialMfaPolicy(requireForAll: boolean): { policy: MfaPolicy; reason: string } {
  if (requireForAll) {
    return {
      policy: REQUIRED_FOR_EVERYONE,
      reason:
        "Starting default: required for everyone, because this server listens on the network (or PITIKA_REQUIRE_MFA_FOR_ALL is set).",
    };
  }
  return {
    policy: {
      mode: "custom",
      defaultRequirement: "optional",
      roles: { admin: "required" },
      groups: [],
      users: [],
    },
    reason:
      "Starting default: required for admins only, because this server only listens on this machine.",
  };
}

export interface MfaSubjectRow {
  id: string;
  role: Role;
}

/**
 * The two-factor authentication policy (Settings → Two-factor authentication, superuser).
 * Stored in mfa_policy (one row) + mfa_user_rules + mfa_group_rules; rules for deleted users or
 * groups go with them (foreign keys). The decision itself is resolveMfaRequirement (shared).
 */
export class MfaPolicyStore {
  constructor(
    private readonly db: Db,
    private readonly initial: { policy: MfaPolicy; reason: string },
    private readonly now: () => number = Date.now,
  ) {}

  get initialReason(): string {
    return this.initial.reason;
  }

  /** The policy in force, and whether it was saved or is still the starting default. */
  get(): { policy: MfaPolicy; source: "saved" | "initial"; updatedAt: string | null } {
    const row = this.db.select().from(mfaPolicy).where(eq(mfaPolicy.id, ROW_ID)).get();
    if (row === undefined)
      return { policy: this.initial.policy, source: "initial", updatedAt: null };
    const userRules = this.db.select().from(mfaUserRules).all();
    const groupRules = this.db.select().from(mfaGroupRules).all();
    return {
      policy: {
        mode: row.mode,
        defaultRequirement: row.defaultRequirement,
        roles: { ...row.roleRules },
        users: userRules.map((r) => ({ userId: r.userId, requirement: r.requirement })),
        groups: groupRules.map((r) => ({ groupId: r.groupId, requirement: r.requirement })),
      },
      source: "saved",
      updatedAt: row.updatedAt,
    };
  }

  /** Replace the whole policy. Unknown user or group ids are rejected. */
  save(next: UpdateMfaPolicyRequest, userId: string | null): MfaPolicy {
    const userIds = next.users.map((r) => r.userId);
    const groupIds = next.groups.map((r) => r.groupId);
    if (userIds.length > 0) {
      const found = this.db
        .select({ id: users.id })
        .from(users)
        .where(inArray(users.id, userIds))
        .all().length;
      if (found !== new Set(userIds).size)
        throw badRequest("A rule names a user that does not exist");
    }
    if (groupIds.length > 0) {
      const found = this.db
        .select({ id: userGroups.id })
        .from(userGroups)
        .where(inArray(userGroups.id, groupIds))
        .all().length;
      if (found !== new Set(groupIds).size) {
        throw badRequest("A rule names a user group that does not exist");
      }
    }
    const updatedAt = nowIso(this.now());
    this.db.transaction((tx) => {
      tx.insert(mfaPolicy)
        .values({
          id: ROW_ID,
          mode: next.mode,
          defaultRequirement: next.defaultRequirement,
          roleRules: { ...next.roles },
          updatedAt,
          updatedBy: userId,
        })
        .onConflictDoUpdate({
          target: mfaPolicy.id,
          set: {
            mode: next.mode,
            defaultRequirement: next.defaultRequirement,
            roleRules: { ...next.roles },
            updatedAt,
            updatedBy: userId,
          },
        })
        .run();
      tx.delete(mfaUserRules).run();
      tx.delete(mfaGroupRules).run();
      for (const rule of next.users) tx.insert(mfaUserRules).values(rule).run();
      for (const rule of next.groups) tx.insert(mfaGroupRules).values(rule).run();
    });
    return this.get().policy;
  }

  private everyoneGroupIds(): string[] {
    return this.db
      .select({ id: userGroups.id })
      .from(userGroups)
      .where(eq(userGroups.builtin, "everyone"))
      .all()
      .map((r) => r.id);
  }

  /** Must this user use an authenticator? */
  resolve(user: MfaSubjectRow, policy: MfaPolicy = this.get().policy): MfaResolution {
    // Cheap paths first: most servers never use custom rules.
    if (policy.mode !== "custom")
      return resolveMfaRequirement(policy, { userId: user.id, role: user.role, groupIds: [] });
    const groupIds = [
      ...this.db
        .select({ id: userGroupMembers.groupId })
        .from(userGroupMembers)
        .where(eq(userGroupMembers.userId, user.id))
        .all()
        .map((r) => r.id),
      ...this.everyoneGroupIds(),
    ];
    return resolveMfaRequirement(policy, { userId: user.id, role: user.role, groupIds });
  }

  required(user: MfaSubjectRow): boolean {
    return this.resolve(user).required;
  }

  /** "required", "optional" (the user decides) or "off" (never asked for a code). */
  requirement(user: MfaSubjectRow): MfaRequirement {
    return this.resolve(user).requirement;
  }

  /** Every user's effective requirement, for the policy page and the Users list. */
  effectiveForAll(policy: MfaPolicy = this.get().policy): MfaEffective[] {
    const all = this.db.select({ id: users.id, role: users.role }).from(users).all();
    const everyone = this.everyoneGroupIds();
    const memberships = new Map<string, string[]>();
    if (policy.mode === "custom") {
      for (const m of this.db.select().from(userGroupMembers).all()) {
        const list = memberships.get(m.userId) ?? [];
        list.push(m.groupId);
        memberships.set(m.userId, list);
      }
    }
    return all.map((user) => {
      const result = resolveMfaRequirement(policy, {
        userId: user.id,
        role: user.role,
        groupIds: [...(memberships.get(user.id) ?? []), ...everyone],
      });
      return {
        userId: user.id,
        requirement: result.requirement,
        required: result.required,
        source: result.source,
        ...(result.groupId === undefined ? {} : { groupId: result.groupId }),
      };
    });
  }
}
