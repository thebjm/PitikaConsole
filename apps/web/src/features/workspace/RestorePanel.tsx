import { useQuery } from "@tanstack/react-query";
import type { IDockviewPanelProps } from "dockview-react";
import type { ServiceKind } from "@pitikaconsole/shared";
import { Button } from "../../components/ui";
import { apiClient, queryKeys } from "../../lib/api";
import {
  connectionBlockReason,
  connectPanelRequest,
  servicesPanelRequest,
  webPanelRequest,
} from "../../lib/connect";
import { useHasRole } from "../../lib/session";
import type { RestorePanelParams } from "../../lib/tabRestore";
import type { OpenPanelRequest } from "../../stores/workspace";

/**
 * Placeholder for a restored tab that connects to a device. Nothing connects until the user
 * clicks Reconnect; then the real tab replaces this one in the same place.
 */
export function RestorePanel({
  params,
  api,
  containerApi,
}: IDockviewPanelProps<RestorePanelParams>) {
  const original = params.original;
  const canConnect = useHasRole("operator");
  const devices = useQuery({
    queryKey: queryKeys.devices(),
    queryFn: ({ signal }) => apiClient.listDevices({}, signal),
  });

  const connectionId = original.params.connectionId;
  const device = devices.data?.find((d) => d.connections.some((c) => c.id === connectionId));
  const connection = device?.connections.find((c) => c.id === connectionId);

  let request: OpenPanelRequest | null = null;
  let blocked: string | null = null;
  if (device && connection) {
    if (original.component === "services") {
      const kind = (original.params.kind ?? "systemd") as ServiceKind;
      request = servicesPanelRequest(device, connection.id, kind);
    } else {
      blocked = connectionBlockReason(connection, canConnect);
      if (blocked === null) {
        // Terminal and remote tabs follow the connection's current Engine setting (a Telnet tab
        // reopens on PitikaEngine or Classic, whichever the connection uses now).
        if (original.component === "terminal" || original.component === "remote") {
          request = connectPanelRequest(device, connection);
        } else if (original.component === "web") request = webPanelRequest(device, connection);
      }
    }
  }

  const reconnect = () => {
    if (!request) return;
    const existing = containerApi.getPanel(request.id);
    if (existing) {
      existing.api.setActive();
    } else {
      containerApi.addPanel({
        id: request.id,
        component: request.component,
        title: request.title,
        ...(request.params ? { params: request.params } : {}),
        position: { referencePanel: api.id, direction: "within" },
      });
    }
    api.close();
  };

  const close = () => {
    api.close();
  };

  return (
    <div className="flex h-full items-center justify-center overflow-y-auto p-6">
      <div className="max-w-sm text-center text-sm text-slate-600 dark:text-slate-300">
        <p className="text-base font-semibold text-slate-900 dark:text-slate-100">
          {original.title || "Restored tab"}
        </p>
        {original.params.label ? (
          <p className="mt-1 text-xs text-slate-500">{original.params.label}</p>
        ) : null}
        {devices.isPending ? (
          <p className="mt-4" role="status">
            Checking the device…
          </p>
        ) : devices.isError ? (
          <p className="mt-4 text-rose-600" role="alert">
            Could not load devices. Try again in a moment.
          </p>
        ) : !connection ? (
          <>
            <p className="mt-4">This connection no longer exists.</p>
            <Button className="mt-4" onClick={close}>
              Close tab
            </Button>
          </>
        ) : request ? (
          <>
            <p className="mt-4">This tab was open before. Nothing connects until you ask.</p>
            <div className="mt-4 flex justify-center gap-2">
              <Button variant="primary" onClick={reconnect} autoFocus>
                Reconnect
              </Button>
              <Button variant="secondary" onClick={close}>
                Close
              </Button>
            </div>
          </>
        ) : (
          <>
            <p className="mt-4">{blocked ?? "This tab can't be reopened."}</p>
            <Button className="mt-4" variant="secondary" onClick={close}>
              Close tab
            </Button>
          </>
        )}
      </div>
    </div>
  );
}
