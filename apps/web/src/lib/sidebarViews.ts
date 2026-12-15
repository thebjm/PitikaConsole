// Plain helpers for the sidebar's icon strip (Devices / Web UI / RDP / VNC / SSH / Telnet / Docker).
import { MAX_COLLAPSED_GROUPS } from "@pitikaconsole/shared";
import type { ConnectionStatus, Device, SidebarView } from "@pitikaconsole/shared";

type Connection = Device["connections"][number];
export type ProtocolView = Exclude<SidebarView, "devices">;

/** Strip buttons, top to bottom. */
export const SIDEBAR_VIEW_LIST: readonly { view: SidebarView; label: string }[] = [
  { view: "devices", label: "Devices" },
  { view: "web", label: "Web UI" },
  { view: "rdp", label: "RDP" },
  { view: "vnc", label: "VNC" },
  { view: "ssh", label: "SSH" },
  { view: "telnet", label: "Telnet" },
  { view: "docker", label: "Docker" },
];

export function sidebarViewLabel(view: SidebarView): string {
  return SIDEBAR_VIEW_LIST.find((v) => v.view === view)?.label ?? "Devices";
}

/** The connections a protocol view lists for one device (in their saved order). */
export function connectionsOfView(device: Device, view: ProtocolView): Connection[] {
  return device.connections.filter((c) => c.protocol === view);
}

/** Count shown on a strip button: devices for "Devices", otherwise connections of that type. */
export function sidebarViewCount(devices: readonly Device[], view: SidebarView): number {
  if (view === "devices") return devices.length;
  return devices.reduce((n, d) => n + connectionsOfView(d, view).length, 0);
}

/**
 * The live state of one connection. The monitor checks each host:port once, so a second
 * connection on the same port shares the first one's result.
 */
export function statusOfConnection(
  services: readonly ConnectionStatus[],
  connection: Connection,
): ConnectionStatus | undefined {
  return (
    services.find((s) => s.connectionId === connection.id) ??
    services.find((s) => s.protocol === connection.protocol && s.port === connection.port)
  );
}

/**
 * Collapse or expand one group in the saved list. Ids of groups that no longer exist are
 * dropped, and the list never grows past the preference limit.
 */
export function toggleCollapsed(
  current: readonly string[],
  groupId: string,
  knownGroupIds: ReadonlySet<string>,
): string[] {
  if (current.includes(groupId)) return current.filter((id) => id !== groupId);
  return [...current.filter((id) => knownGroupIds.has(id)), groupId].slice(-MAX_COLLAPSED_GROUPS);
}

/**
 * Strip buttons to show: Devices always; a protocol button only when at least one
 * connection of that type exists (no Docker connections, no Docker tab).
 */
export function visibleSidebarViews(
  devices: readonly Device[],
): readonly { view: SidebarView; label: string }[] {
  return SIDEBAR_VIEW_LIST.filter(
    (item) => item.view === "devices" || sidebarViewCount(devices, item.view) > 0,
  );
}
