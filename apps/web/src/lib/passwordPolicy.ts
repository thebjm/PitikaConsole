import { DEFAULT_PASSWORD_POLICY, checkPasswordPolicy } from "@pitikaconsole/shared";
import type { PasswordPolicyLevel } from "@pitikaconsole/shared";

/** True when the password meets the policy (the same rules the server enforces). */
export function meetsPolicy(
  password: string,
  level: PasswordPolicyLevel = DEFAULT_PASSWORD_POLICY,
  username?: string,
): boolean {
  return checkPasswordPolicy(password, level, username).length === 0;
}
