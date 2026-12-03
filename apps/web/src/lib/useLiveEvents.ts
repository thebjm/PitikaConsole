import { useEffect } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { VaultStatus } from "@pitikaconsole/shared";
import { apiClient, queryKeys } from "./api";
import { startControlChannel } from "./controlChannel";
import { useDeviceStatusStore } from "../stores/deviceStatus";

/**
 * While signed in: run the control channel and fold its events into the query cache and the
 * device-status store. Mounted once by AppShell (which only renders for authenticated users).
 */
export function useLiveEvents(): void {
  const queryClient = useQueryClient();
  const statuses = useQuery({
    queryKey: queryKeys.deviceStatuses,
    queryFn: ({ signal }) => apiClient.getDeviceStatuses(signal),
  });

  useEffect(() => {
    if (statuses.data) useDeviceStatusStore.getState().replaceAll(statuses.data);
  }, [statuses.data]);

  useEffect(() => {
    return startControlChannel({
      onEvent: (message) => {
        switch (message.type) {
          case "device.status": {
            useDeviceStatusStore.getState().update({
              deviceId: message.deviceId,
              status: message.status,
              checkedAt: message.checkedAt,
              latencyMs: message.latencyMs,
              services: message.services,
              alertsIgnored: message.alertsIgnored,
            });
            break;
          }
          case "notifications.changed":
            void queryClient.invalidateQueries({ queryKey: queryKeys.notifications });
            void queryClient.invalidateQueries({ queryKey: queryKeys.alertIgnores });
            break;
          case "vault.state":
            queryClient.setQueryData<VaultStatus>(queryKeys.vault, (previous) =>
              previous ? { ...previous, locked: message.locked } : previous,
            );
            void queryClient.invalidateQueries({ queryKey: queryKeys.vault });
            // Shared vault access may have been given or removed: menus follow /me.
            void queryClient.invalidateQueries({ queryKey: queryKeys.me });
            // Locked: no credential lists stay on screen (the server refuses them until unlocked).
            if (message.locked) {
              queryClient.removeQueries({ queryKey: queryKeys.credentials });
              queryClient.removeQueries({ queryKey: queryKeys.personalCredentials });
            }
            break;
          case "inventory.changed":
            void queryClient.invalidateQueries({ queryKey: queryKeys.allDevices });
            void queryClient.invalidateQueries({ queryKey: ["device"] });
            if (message.entity === "group")
              void queryClient.invalidateQueries({ queryKey: queryKeys.groups });
            if (message.entity === "credential")
              void queryClient.invalidateQueries({ queryKey: queryKeys.credentials });
            break;
          default:
            break;
        }
      },
    });
  }, [queryClient]);
}
