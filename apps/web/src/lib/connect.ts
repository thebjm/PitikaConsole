import { isGuacProtocol, resolveWebTarget } from "@pitikaconsole/shared";
import type { Device, Protocol } from "@pitikaconsole/shared";
import type { OpenPanelRequest } from "../stores/workspace";
import { connectionLabel } from "./inventory";

type Connection = Device["connections"][number];

export const PROTOCOL_LABELS: Record<Protocol, string> = {
  ssh: "SSH",
  rdp: "RDP",
  vnc: "VNC",
  telnet: "Telnet",
  web: "Web",
  winrm: "Windows services",
  docker: "Docker",
};

/** Phase in which each protocol becomes usable. Anything above BUILT_PHASE is shown disabled. */
export const PROTOCOL_PHASE: Record<Protocol, number> = {
  ssh: 2,
  rdp: 3,
  vnc: 3,
  telnet: 3,
  web: 4,
  winrm: 5,
  docker: 5,
};

export const BUILT_PHASE = 4;

export function isProtocolAvailable(protocol: Protocol): boolean {
  return PROTOCOL_PHASE[protocol] <= BUILT_PHASE;
}

/** Panel request for a new SSH terminal sub-tab on this connection. */
export function sshPanelRequest(device: Device, connection: Connection): OpenPanelRequest {
  return {
    id: `terminal:${connection.id}:${String(Date.now())}`,
    component: "terminal",
    title: `SSH: ${device.name}`,
    params: { connectionId: connection.id, label: connectionLabel(device, connection) },
  };
}

/** Panel request for a new RDP/VNC/Telnet sub-tab (guacd) on this connection. */
export function remotePanelRequest(device: Device, connection: Connection): OpenPanelRequest {
  return {
    id: `remote:${connection.id}:${String(Date.now())}`,
    component: "remote",
    title: `${PROTOCOL_LABELS[connection.protocol]}: ${device.name}`,
    params: {
      connectionId: connection.id,
      protocol: connection.protocol,
      label: connectionLabel(device, connection),
    },
  };
}

/** Panel request for a new web sub-tab (device web UI through the reverse proxy). */
export function webPanelRequest(device: Device, connection: Connection): OpenPanelRequest {
  return {
    id: `web:${connection.id}:${String(Date.now())}`,
    component: "web",
    title: `Web: ${device.name}`,
    params: { connectionId: connection.id, label: connectionLabel(device, connection) },
  };
}

/** The sub-tab that opens a session on this connection, or null when none exists yet. */
export function connectPanelRequest(
  device: Device,
  connection: Connection,
): OpenPanelRequest | null {
  if (!isProtocolAvailable(connection.protocol)) return null;
  if (connection.protocol === "ssh") return sshPanelRequest(device, connection);
  if (isGuacProtocol(connection.protocol)) return remotePanelRequest(device, connection);
  if (connection.protocol === "web") return webPanelRequest(device, connection);
  return null;
}

/** SSH needs a saved credential; RDP/VNC/Telnet can also sign in on the remote login screen. */
export function needsCredential(protocol: Protocol): boolean {
  return protocol === "ssh";
}

/** Panel request for the device settings tab (name, host, connections...). */
export function editPanelRequest(device: Pick<Device, "id" | "name">): OpenPanelRequest {
  return {
    id: `device:${device.id}`,
    component: "device",
    title: `Edit · ${device.name}`,
    params: { deviceId: device.id },
  };
}

/** The first page a web connection opens (scheme://host:port/start-page), or null if unset. */
export function webUrl(connection: Connection, deviceHost: string): string | null {
  if (connection.protocol !== "web") return null;
  const resolved = resolveWebTarget(connection, deviceHost);
  return "error" in resolved ? null : resolved.target.startUrl;
}
