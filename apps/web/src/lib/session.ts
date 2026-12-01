import { createContext, useContext } from "react";
import { roleAtLeast, sharedAccessOf } from "@pitikaconsole/shared";
import type { MeResponse, Role } from "@pitikaconsole/shared";

/** The signed-in user; provided by AuthGate once the session is fully authenticated. */
export const SessionContext = createContext<MeResponse | null>(null);

export function useSession(): MeResponse {
  const session = useContext(SessionContext);
  if (session === null) throw new Error("useSession outside an authenticated session");
  return session;
}

export function useHasRole(minimum: Role): boolean {
  return roleAtLeast(useSession().user.role, minimum);
}

/**
 * May this user see and use shared credentials (the Shared credentials page, "Shared password"
 * sign-in, shared credential pickers)? Only the superuser gives or removes shared vault access.
 * A session payload without either field (older server) keeps the old behaviour.
 */
export function useSharedVaultAccess(): boolean {
  const user = useContext(SessionContext)?.user;
  if (user === undefined) return false;
  if (user.sharedVaultAccess === undefined && user.vaultAccess === undefined) return true;
  return (user.sharedVaultAccess ?? sharedAccessOf(user.vaultAccess)) === "active";
}
