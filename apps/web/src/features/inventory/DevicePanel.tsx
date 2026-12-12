import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { IDockviewPanelProps } from "dockview-react";
import type { Device } from "@pitikaconsole/shared";
import { apiClient, queryKeys } from "../../lib/api";
import { useSharedCredentials } from "../../lib/sharedCredentials";
import { useHasRole, useSharedVaultAccess } from "../../lib/session";
import { useWorkspaceStore } from "../../stores/workspace";
import { useDeviceStatusStore } from "../../stores/deviceStatus";
import { connectionLabel } from "../../lib/inventory";
import {
  PROTOCOL_LABELS,
  connectPanelRequest,
  editPanelRequest,
  needsCredential,
} from "../../lib/connect";
import { DEFAULT_PORTS } from "@pitikaconsole/shared";
import { DeviceForm } from "./DeviceForm";
import type { ConnectionResult, DeviceFormResult, JumpTarget } from "./DeviceForm";

export interface DevicePanelParams {
  deviceId?: string;
}

const toInput = (c: ConnectionResult) => ({
  protocol: c.protocol,
  ...(c.port !== undefined ? { port: c.port } : {}),
  credentialId: c.credentialId,
  signIn: c.signIn,
  adUsernameFormat: c.adUsernameFormat,
  adDomain: c.adDomain,
  options: c.options,
});

/** Apply the form's connection list to an existing device: delete, update, then create. */
async function syncConnections(device: Device, wanted: ConnectionResult[]): Promise<void> {
  const keep = new Set(wanted.flatMap((c) => (c.id ? [c.id] : [])));
  for (const existing of device.connections) {
    if (!keep.has(existing.id)) await apiClient.deleteConnection(existing.id);
  }
  for (const connection of wanted) {
    if (connection.id) {
      const before = device.connections.find((c) => c.id === connection.id);
      const changed =
        before === undefined ||
        before.protocol !== connection.protocol ||
        (connection.port !== undefined && before.port !== connection.port) ||
        before.credentialId !== connection.credentialId ||
        before.signIn !== connection.signIn ||
        before.adUsernameFormat !== connection.adUsernameFormat ||
        before.adDomain !== connection.adDomain ||
        JSON.stringify(before.options) !== JSON.stringify(connection.options);
      if (changed) await apiClient.updateConnection(connection.id, toInput(connection));
    } else {
      await apiClient.createConnection(device.id, toInput(connection));
    }
  }
}

export function DevicePanel({ params, api }: IDockviewPanelProps<DevicePanelParams>) {
  const deviceId = params.deviceId;
  const canEdit = useHasRole("operator");
  const queryClient = useQueryClient();
  const openPanel = useWorkspaceStore((s) => s.openPanel);
  const status = useDeviceStatusStore((s) => (deviceId ? s.byId[deviceId] : undefined));

  const groups = useQuery({
    queryKey: queryKeys.groups,
    queryFn: ({ signal }) => apiClient.listGroups(signal),
  });
  const sharedAccess = useSharedVaultAccess();
  const credentials = useSharedCredentials(canEdit);
  // For the Engine of new connections (Settings → PitikaEngine → Default engine).
  const appSettings = useQuery({
    queryKey: queryKeys.settings,
    queryFn: ({ signal }) => apiClient.getSettings(signal),
    enabled: canEdit,
  });
  const allDevices = useQuery({
    queryKey: queryKeys.devices(),
    queryFn: ({ signal }) => apiClient.listDevices({}, signal),
    enabled: canEdit,
  });
  const jumpTargets: JumpTarget[] = (allDevices.data ?? []).flatMap((d) =>
    d.id === deviceId
      ? []
      : d.connections
          .filter((c) => c.protocol === "ssh")
          .map((c) => ({ connectionId: c.id, label: connectionLabel(d, c) })),
  );
  const device = useQuery({
    queryKey: queryKeys.device(deviceId ?? "new"),
    queryFn: ({ signal }) => apiClient.getDevice(deviceId ?? "", signal),
    enabled: deviceId !== undefined,
  });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.allDevices });
    if (deviceId) void queryClient.invalidateQueries({ queryKey: queryKeys.device(deviceId) });
  };

  const save = useMutation({
    mutationFn: async (result: DeviceFormResult): Promise<Device> => {
      if (!device.data) {
        return apiClient.createDevice({
          ...result.fields,
          connections: result.connections.map(toInput),
        });
      }
      await apiClient.updateDevice(device.data.id, result.fields);
      await syncConnections(device.data, result.connections);
      return apiClient.getDevice(device.data.id);
    },
    onSuccess: (saved) => {
      invalidate();
      queryClient.setQueryData(queryKeys.device(saved.id), saved);
      if (!deviceId) {
        // Swap the "New device" tab for the saved device.
        api.close();
        openPanel(editPanelRequest(saved));
      } else {
        api.setTitle(`Edit · ${saved.name}`);
      }
    },
  });

  const remove = useMutation({
    mutationFn: () => apiClient.deleteDevice(deviceId ?? ""),
    onSuccess: () => {
      invalidate();
      api.close();
    },
  });

  const loading =
    groups.isPending ||
    (canEdit && credentials.isPending) ||
    (deviceId !== undefined && device.isPending);
  return (
    <div className="h-full overflow-y-auto p-6 text-slate-800 dark:text-slate-200">
      <h1 className="mb-1 text-lg font-semibold">{device.data?.name ?? "New device"}</h1>
      {device.data ? (
        <p className="mb-4 text-xs text-slate-500">
          {device.data.host} · {status?.status ?? "unknown"}
          {status?.latencyMs != null ? ` · ${String(Math.round(status.latencyMs))} ms` : ""}
        </p>
      ) : (
        <p className="mb-4 text-xs text-slate-500">
          Only add devices you own or are authorized to manage.
        </p>
      )}
      {device.data &&
      canEdit &&
      device.data.connections.some((c) => connectPanelRequest(device.data, c) !== null) ? (
        // Secondary shortcut: the usual way to connect is clicking the device in the sidebar.
        <div className="mb-4 flex flex-wrap gap-2" data-testid="connect-buttons">
          {device.data.connections
            .filter((c) => connectPanelRequest(device.data, c) !== null)
            .map((c) => (
              <button
                key={c.id}
                type="button"
                className="rounded-md border border-slate-300 px-3 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-600 dark:text-slate-200 dark:hover:bg-slate-800"
                onClick={() => {
                  const request = connectPanelRequest(device.data, c);
                  if (request) openPanel(request);
                }}
              >
                Open {PROTOCOL_LABELS[c.protocol]}
                {c.port !== DEFAULT_PORTS[c.protocol] ? ` :${String(c.port)}` : ""}
                {c.credentialId === null && c.signIn === "shared" && needsCredential(c.protocol)
                  ? " (no credential)"
                  : ""}
              </button>
            ))}
        </div>
      ) : null}
      {loading ? (
        <p className="text-sm text-slate-500">Loading…</p>
      ) : device.isError ? (
        <p role="alert" className="text-sm text-rose-600">
          This device no longer exists.
        </p>
      ) : (
        <DeviceForm
          key={device.data?.updatedAt ?? "new"}
          {...(device.data ? { initial: device.data } : {})}
          groups={groups.data ?? []}
          credentials={credentials.data ?? []}
          jumpTargets={jumpTargets}
          defaultEngine={appSettings.data?.settings.engine.defaultEngine}
          readOnly={!canEdit}
          sharedAccess={sharedAccess}
          sharedLocked={credentials.locked}
          submitting={save.isPending}
          error={save.error ?? remove.error}
          onSubmit={(result) => {
            save.mutate(result);
          }}
          {...(device.data && canEdit
            ? {
                onDelete: () => {
                  if (window.confirm(`Delete ${device.data.name} and its connections?`))
                    remove.mutate();
                },
              }
            : {})}
        />
      )}
    </div>
  );
}
