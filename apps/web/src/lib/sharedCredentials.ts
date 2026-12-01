import { useQuery } from "@tanstack/react-query";
import { apiClient, queryKeys } from "./api";
import { useSharedVaultAccess } from "./session";

/**
 * The shared credentials, for pickers and labels. Without shared vault access the server refuses
 * the list (403), so nothing is asked and the list is simply empty.
 */
export function useSharedCredentials(enabled = true) {
  const access = useSharedVaultAccess();
  return useQuery({
    queryKey: [...queryKeys.credentials, access ? "access" : "none"],
    queryFn: ({ signal }) => (access ? apiClient.listCredentials(signal) : Promise.resolve([])),
    enabled,
  });
}
