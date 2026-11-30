import type { MfaEffective, UserGroup } from "@pitikaconsole/shared";

/** The banner on the 2FA policy page when a LAN-exposed server lets people skip 2FA. */
export const LAN_WARNING =
  "Accounts without 2FA can be signed into with only a password from your network";

/** How the effective 2FA rule for one user reads (Users list, policy page). */
export function describeEffective(
  effective: MfaEffective | undefined,
  groups: UserGroup[] = [],
): string {
  if (effective === undefined) return "";
  const what = effective.required ? "Required" : "Optional";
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
