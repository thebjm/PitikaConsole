// Plain helpers for the alerts UI (kept out of the component files for fast refresh).
import { EmailSchema } from "@pitikaconsole/shared";
import type { ConnectionStatus, DeviceStatusValue } from "@pitikaconsole/shared";
import { useDeviceStatusStore } from "../../stores/deviceStatus";

/** Dot colours: green up, amber some services down, red down, grey not checked yet. */
export const STATUS_DOT: Record<DeviceStatusValue, string> = {
  online: "bg-emerald-500",
  degraded: "bg-amber-500",
  offline: "bg-rose-500",
  unknown: "bg-slate-400",
};

export const STATUS_TEXT: Record<DeviceStatusValue, string> = {
  online: "online",
  degraded: "some services down",
  offline: "offline",
  unknown: "not checked yet",
};

const EMPTY: ConnectionStatus[] = [];

/** The live per-service states of one device (empty until the first check). */
export function useServiceStatuses(deviceId: string): ConnectionStatus[] {
  return useDeviceStatusStore((s) => s.byId[deviceId]?.services ?? EMPTY);
}

export function serviceTitle(service: ConnectionStatus): string {
  const state =
    service.status === "online"
      ? `online${service.latencyMs === null ? "" : ` · ${String(service.latencyMs)} ms`}`
      : service.status === "offline"
        ? "offline"
        : "not checked yet";
  return `${service.label} (port ${String(service.port)}) · ${state}${
    service.alertsIgnored ? " · alerts ignored" : ""
  }`;
}

/** "12:40", or "3 Dec, 12:40" for older ones, in the browser's time zone. */
export function formatWhen(iso: string, now = Date.now()): string {
  const date = new Date(iso);
  const time = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (now - date.getTime() < 20 * 60 * 60_000 && new Date(now).getDate() === date.getDate()) {
    return time;
  }
  return `${date.toLocaleDateString([], { day: "numeric", month: "short" })}, ${time}`;
}

/** Split a typed list of addresses (commas, spaces, new lines) and check each one. */
export function parseAddresses(text: string): { addresses: string[]; invalid: string[] } {
  const parts = text
    .split(/[\s,;]+/)
    .map((p) => p.trim())
    .filter((p) => p !== "");
  const addresses: string[] = [];
  const invalid: string[] = [];
  for (const part of parts) {
    if (!EmailSchema.safeParse(part).success) invalid.push(part);
    else if (!addresses.some((a) => a.toLowerCase() === part.toLowerCase())) addresses.push(part);
  }
  return { addresses, invalid };
}
