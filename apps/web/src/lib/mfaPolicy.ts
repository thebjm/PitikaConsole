import type { MfaEffective, MfaRequirement, UserGroup } from "@pitikaconsole/shared";

/** The banner on the 2FA policy page when a LAN-exposed server lets people skip 2FA. */
export const LAN_WARNING =
  "Accounts without 2FA can be signed into with only a password from your network";

/** The stronger banner when the policy turns 2FA off for someone on a LAN-exposed server. */
export const LAN_WARNING_OFF =
  "2FA is off: accounts can be signed into with only a password from your network";

/** How a 2FA requirement reads in lists and selects. */
export const REQUIREMENT_LABELS: Record<MfaRequirement, string> = {
  required: "Required",
  optional: "Optional",
  off: "Off",
};

/** How the effective 2FA rule for one user reads (Users list, policy page). */
export function describeEffective(
  effective: MfaEffective | undefined,
  groups: UserGroup[] = [],
): string {
  if (effective === undefined) return "";
  const what = REQUIREMENT_LABELS[effective.requirement];
  switch (effective.source) {
    case "everyone":
      return `${what} (everyone)`;
    case "user":
      return `${what} (user rule)`;
    case "group": {
      const name = groups.find((g) => g.id === effective.groupId)?.name;
      return `${what} (group${name !== undefined ? `: ${name}` : ""})`;
    }
    case "role":
      return `${what} (role)`;
    case "default":
      return `${what} (default)`;
  }
}

export const mfaPolicyKey = ["settings-mfa-policy"] as const;
