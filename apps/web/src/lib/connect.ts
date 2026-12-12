import {
  SERVICE_KIND_LABELS,
  isRemoteProtocol,
  resolveWebTarget,
  usesPitikaEngine,
} from "@pitikaconsole/shared";
import type { Device, Protocol, ServiceKind } from "@pitikaconsole/shared";
import type { OpenPanelRequest } from "../stores/workspace";
import { connectionLabel } from "./inventory";

type Connection = Device["connections"][number];

export const PROTOCOL_LABELS: Record<Protocol, string> = {
  ssh: "SSH",
  rdp: "RDP",
  vnc: "VNC",
  telnet: "Telnet",
  web: "Web",
  winrm: "Windows services (WinRM)",
  docker: "Docker containers",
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

export const BUILT_PHASE = 5;

/** Protocols that are part of a built phase but deliberately not implemented. None right now. */
export const DEFERRED_PROTOCOLS: Partial<Record<Protocol, string>> = {};

export function isProtocolAvailable(protocol: Protocol): boolean {
  return PROTOCOL_PHASE[protocol] <= BUILT_PHASE && DEFERRED_PROTOCOLS[protocol] === undefined;
}

/** Connections whose sub-tab is read-only for viewers (the Services list). */
export function viewerCanOpen(protocol: Protocol): boolean {
  return protocol === "docker" || protocol === "winrm";
}

/** Panel request for the Services panel of one connection (SSH → systemd/Windows, Docker). */
export function servicesPanelRequest(
  device: Pick<Device, "id" | "name">,
  connectionId: string,
  kind: ServiceKind,
): OpenPanelRequest {
  return {
    id: `services:${connectionId}`,
    component: "services",
    title: `${kind === "docker" ? "Docker" : "Services"}: ${device.name}`,
    params: { connectionId, kind, label: `${SERVICE_KIND_LABELS[kind]} · ${device.name}` },
  };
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

/** Panel request for a new RDP/VNC/Telnet sub-tab (engine) on this connection. */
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

/**
 * Panel request for a terminal carried by PitikaEngine (Telnet connections whose Engine is set to
 * "PitikaEngine (beta)"): the same xterm.js terminal as SSH.
 */
export function pitikaTerminalPanelRequest(
  device: Device,
  connection: Connection,
): OpenPanelRequest {
  return {
    id: `terminal:${connection.id}:${String(Date.now())}`,
    component: "terminal",
    title: `${PROTOCOL_LABELS[connection.protocol]}: ${device.name}`,
    params: {
      connectionId: connection.id,
      label: connectionLabel(device, connection),
      engine: "pitika",
      protocol: connection.protocol,
    },
  };
}

/**
 * Panel request for a graphical session carried by PitikaEngine (VNC connections whose Engine is
 * "PitikaEngine (beta)"): drawn by @pitikaconsole/display in a display sub-tab.
 */
export function pitikaDisplayPanelRequest(
  device: Device,
  connection: Connection,
): OpenPanelRequest {
  return {
    id: `display:${connection.id}:${String(Date.now())}`,
    component: "display",
    title: `${PROTOCOL_LABELS[connection.protocol]}: ${device.name}`,
    params: {
      connectionId: connection.id,
      label: connectionLabel(device, connection),
      engine: "pitika",
      protocol: connection.protocol,
      viewOnly: connection.options.readOnly === true,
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
  if (usesPitikaEngine(connection.protocol, connection.options)) {
    return connection.protocol === "telnet"
      ? pitikaTerminalPanelRequest(device, connection)
      : pitikaDisplayPanelRequest(device, connection);
  }
  if (isRemoteProtocol(connection.protocol)) return remotePanelRequest(device, connection);
  if (connection.protocol === "web") return webPanelRequest(device, connection);
  if (connection.protocol === "docker")
    return servicesPanelRequest(device, connection.id, "docker");
  // The only protocol left: WinRM opens the Windows services panel.
  return servicesPanelRequest(device, connection.id, "windows");
}

/**
 * SSH and WinRM need a saved credential; RDP/VNC/Telnet can also sign in on the remote login
 * screen.
 */
export function needsCredential(protocol: Protocol): boolean {
  return protocol === "ssh" || protocol === "winrm";
}

/**
 * Why this connection can't be opened by this user, or null when it can. Shared by the connect
 * chooser, the command palette and restored tabs, so all three follow the same rules.
 */
export function connectionBlockReason(connection: Connection, canConnect: boolean): string | null {
  const deferred = DEFERRED_PROTOCOLS[connection.protocol];
  if (deferred !== undefined) return deferred;
  if (!isProtocolAvailable(connection.protocol)) {
    return `Coming in Phase ${String(PROTOCOL_PHASE[connection.protocol])}`;
  }
  if (!canConnect && !viewerCanOpen(connection.protocol)) return "Viewers can't open sessions";
  if (
    connection.credentialId === null &&
    connection.signIn === "shared" &&
    needsCredential(connection.protocol)
  ) {
    return "No credential: pick one in Edit device";
  }
  return null;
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
