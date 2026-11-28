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

export const BUILT_PHASE = 2;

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

/** Panel request for the device settings tab (name, host, connections...). */
export function editPanelRequest(device: Pick<Device, "id" | "name">): OpenPanelRequest {
  return {
    id: `device:${device.id}`,
    component: "device",
    title: `Edit · ${device.name}`,
    params: { deviceId: device.id },
  };
}

/** The web URL saved on a web connection, if any. */
export function webUrl(connection: Connection): string | null {
  const url = connection.options.url;
  return typeof url === "string" ? url : null;
}
