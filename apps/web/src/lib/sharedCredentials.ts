import { useQuery } from "@tanstack/react-query";
import { apiClient, queryKeys } from "./api";
import { useSharedVaultAccess } from "./session";

/**
 * Is the shared vault unlocked in this browser session? The vault status is kept current by the
 * live "vault.state" event (manual lock, auto-lock, sign-out), so this flips as soon as it locks.
 */
export function useSharedVaultUnlocked(): boolean {
  const vault = useQuery({
    queryKey: queryKeys.vault,
    queryFn: ({ signal }) => apiClient.getVaultStatus(signal),
  });
  const data = vault.data;
  if (data === undefined) return false;
  return data.sharedUnlocked ?? !data.locked;
}

/**
 * The shared credentials, for pickers and labels. The server only lists them to people with
 * shared vault access whose shared vault is unlocked in this session (403 / 423 otherwise), so
 * nothing is asked then and the list is simply empty. `locked` tells pickers to say why.
 */
export function useSharedCredentials(enabled = true) {
  const access = useSharedVaultAccess();
  const unlocked = useSharedVaultUnlocked();
  const open = access && unlocked;
  const query = useQuery({
    queryKey: [...queryKeys.credentials, open ? "open" : access ? "locked" : "none"],
    queryFn: ({ signal }) => (open ? apiClient.listCredentials(signal) : Promise.resolve([])),
    enabled,
  });
  return { ...query, locked: access && !unlocked };
}

export const SHARED_LOCKED_PICKER_TEXT = "Unlock the vault to choose a shared credential.";
