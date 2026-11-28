import { createContext, useContext } from "react";
import { roleAtLeast } from "@pitikaconsole/shared";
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
