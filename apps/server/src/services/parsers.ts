// Parsers for what systemctl, PowerShell and the Docker Engine API send back. They are strict
// about shape but forgiving about noise: unknown lines are skipped, never thrown on.
import type { ServiceItem, ServiceStatus } from "@pitikaconsole/shared";
import { isValidServiceName } from "@pitikaconsole/shared";
import { SYSTEMD_LIST_MARKER, SYSTEMD_STATUS_MARKER } from "./commands.js";

// ───────────────────────────── systemd ─────────────────────────────

export function systemdStatus(active: string): ServiceStatus {
  switch (active) {
    case "active":
    case "reloading":
      return "running";
    case "inactive":
    case "dead":
      return "stopped";
    case "failed":
      return "failed";
    case "activating":
    case "deactivating":
    case "maintenance":
    case "refreshing":
      return "changing";
    default:
      return "unknown";
  }
}

interface UnitRow {
  unit: string;
  load: string;
  active: string;
  sub: string;
  description: string;
}

/** `systemctl list-units --type=service --all --no-legend --plain` lines. */
export function parseListUnits(text: string): UnitRow[] {
  const rows: UnitRow[] = [];
  for (const raw of text.split("\n")) {
    // Older systemd prints a "●" in front of not-found / failed units even with --plain.
    const line = raw.replace(/^[\s●*]+/u, "").trimEnd();
    if (line === "") continue;
    const match = /^(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s*(.*)$/.exec(line);
    if (!match) continue;
    const [, unit = "", load = "", active = "", sub = "", description = ""] = match;
    if (!unit.endsWith(".service") || !isValidServiceName("systemd", unit)) continue;
    rows.push({ unit, load, active, sub, description: description.trim() });
  }
  return rows;
}

/** `systemctl list-unit-files --type=service --no-legend` lines: UNIT STATE [PRESET]. */
export function parseListUnitFiles(text: string): Map<string, string> {
  const states = new Map<string, string>();
  for (const raw of text.split("\n")) {
    const match = /^(\S+)\s+(\S+)/.exec(raw.trim());
    if (!match) continue;
    const [, unit = "", state = ""] = match;
    if (!unit.endsWith(".service")) continue;
    states.set(unit, state);
  }
  return states;
}

/**
 * Merge loaded units with installed unit files, so disabled services that are not loaded still
 * appear. Uninstantiated templates ("foo@.service") are skipped: they cannot be started as-is.
 */
export function parseSystemdList(output: string): ServiceItem[] {
  const [unitsText = "", filesText = ""] = output.split(SYSTEMD_LIST_MARKER);
  const units = parseListUnits(unitsText);
  const files = parseListUnitFiles(filesText);
  const items = new Map<string, ServiceItem>();
  for (const row of units) {
    items.set(row.unit, {
      id: row.unit,
      name: row.unit,
      description: row.description,
      status: row.load === "not-found" ? "unknown" : systemdStatus(row.active),
      state: row.active,
      subState: row.sub,
      startup: files.get(row.unit) ?? (row.load === "not-found" ? "not-found" : null),
      health: null,
    });
  }
  for (const [unit, state] of files) {
    if (items.has(unit) || !isValidServiceName("systemd", unit)) continue;
    items.set(unit, {
      id: unit,
      name: unit,
      description: "",
      status: "stopped",
      state: "inactive",
      subState: "dead",
      startup: state,
      health: null,
    });
  }
  return [...items.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** `systemctl show` KEY=value lines. Values may contain "=". */
export function parseKeyValues(text: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const index = line.indexOf("=");
    if (index <= 0) continue;
    const key = line.slice(0, index).trim();
    if (!/^[A-Za-z][A-Za-z0-9]*$/.test(key)) continue;
    result[key] = line.slice(index + 1).trimEnd();
  }
  return result;
}

export function parseSystemdDetails(
  output: string,
  maxStatusChars: number,
): { item: ServiceItem; properties: Record<string, string>; statusText: string } {
  const [showText = "", statusText = ""] = output.split(SYSTEMD_STATUS_MARKER);
  const properties = parseKeyValues(showText);
  const active = properties.ActiveState ?? "unknown";
  const unit = properties.Id ?? "";
  const item: ServiceItem = {
    id: unit,
    name: unit,
    description: properties.Description ?? "",
    status: properties.LoadState === "not-found" ? "unknown" : systemdStatus(active),
    state: active,
    subState: properties.SubState ?? null,
    startup:
      properties.UnitFileState === undefined || properties.UnitFileState === ""
        ? null
        : properties.UnitFileState,
    health: null,
  };
  return { item, properties, statusText: statusText.trim().slice(0, maxStatusChars) };
}

// ───────────────────────────── Windows ─────────────────────────────

export function windowsStatus(status: string): ServiceStatus {
  switch (status) {
    case "Running":
      return "running";
    case "Stopped":
      return "stopped";
    case "StartPending":
    case "StopPending":
    case "ContinuePending":
    case "PausePending":
    case "Paused":
      return "changing";
    default:
      return "unknown";
  }
}

const str = (value: unknown): string =>
  typeof value === "string" ? value : typeof value === "number" ? String(value) : "";

/** Windows PowerShell 5.1 prints enums as numbers unless cast; accept both. */
const SERVICE_STATUS_NAMES: Record<number, string> = {
  1: "Stopped",
  2: "StartPending",
  3: "StopPending",
  4: "Running",
  5: "ContinuePending",
  6: "PausePending",
  7: "Paused",
};
const START_TYPE_NAMES: Record<number, string> = {
  0: "Boot",
  1: "System",
  2: "Automatic",
  3: "Manual",
  4: "Disabled",
};

function windowsItem(raw: Record<string, unknown>): ServiceItem | null {
  const name = str(raw.Name);
  if (name === "" || !isValidServiceName("windows", name)) return null;
  const status =
    typeof raw.Status === "number" ? (SERVICE_STATUS_NAMES[raw.Status] ?? "") : str(raw.Status);
  const startup =
    typeof raw.StartType === "number"
      ? (START_TYPE_NAMES[raw.StartType] ?? "")
      : str(raw.StartType);
  return {
    id: name,
    name,
    description: str(raw.DisplayName),
    status: windowsStatus(status),
    state: status === "" ? "Unknown" : status,
    subState: null,
    startup: startup === "" ? null : startup,
    health: null,
  };
}

/** Strip a BOM or a "#< CLIXML" progress block some hosts put before the JSON. */
function jsonPart(text: string): string {
  const trimmed = text.replace(/^\uFEFF/, "").trim();
  const start = trimmed.search(/[[{]/);
  return start <= 0 ? trimmed : trimmed.slice(start);
}

export class ParseError extends Error {
  override readonly name = "ParseError";
}

function parseJson(text: string, what: string): unknown {
  try {
    return JSON.parse(jsonPart(text));
  } catch {
    throw new ParseError(`Could not read the ${what} reply (not JSON).`);
  }
}

/** Output of `ConvertTo-Json -InputObject @(Get-Service | Select …)`: an array (or one object). */
export function parseWindowsList(text: string): ServiceItem[] {
  if (text.trim() === "") return [];
  const data = parseJson(text, "PowerShell");
  const list = Array.isArray(data) ? data : [data];
  return list
    .filter((x): x is Record<string, unknown> => typeof x === "object" && x !== null)
    .map(windowsItem)
    .filter((x): x is ServiceItem => x !== null)
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function parseWindowsDetails(text: string): {
  item: ServiceItem;
  properties: Record<string, string>;
} {
  const data = parseJson(text, "PowerShell");
  if (typeof data !== "object" || data === null)
    throw new ParseError("Unexpected PowerShell reply.");
  const record = data as { service?: unknown; cim?: unknown };
  const service =
    typeof record.service === "object" && record.service !== null
      ? windowsItem(record.service as Record<string, unknown>)
      : null;
  if (service === null) throw new ParseError("The PowerShell reply has no service.");
  const properties: Record<string, string> = {};
  if (typeof record.cim === "object" && record.cim !== null) {
    for (const [key, value] of Object.entries(record.cim as Record<string, unknown>)) {
      if (value === null || value === undefined) continue;
      properties[key] =
        typeof value === "string"
          ? value
          : typeof value === "number" || typeof value === "boolean"
            ? String(value)
            : JSON.stringify(value);
    }
  }
  return { item: service, properties };
}

// ───────────────────────────── Docker ─────────────────────────────

export function dockerStatus(state: string): ServiceStatus {
  switch (state) {
    case "running":
      return "running";
    case "exited":
    case "created":
      return "stopped";
    case "dead":
      return "failed";
    case "restarting":
    case "paused":
    case "removing":
      return "changing";
    default:
      return "unknown";
  }
}

/** "Up 2 hours (healthy)" → "healthy"; "(health: starting)" → "starting". */
export function healthFromStatus(status: string): string | null {
  const match = /\((healthy|unhealthy|health: starting)\)/.exec(status);
  if (!match?.[1]) return null;
  return match[1] === "health: starting" ? "starting" : match[1];
}

const containerName = (names: unknown, fallback: string): string => {
  const first = Array.isArray(names) ? str(names[0]) : "";
  return first.replace(/^\//, "") || fallback;
};

/** `GET /containers/json?all=1`. */
export function parseDockerList(data: unknown): ServiceItem[] {
  if (!Array.isArray(data)) throw new ParseError("Docker returned an unexpected container list.");
  const items: ServiceItem[] = [];
  for (const entry of data) {
    if (typeof entry !== "object" || entry === null) continue;
    const raw = entry as Record<string, unknown>;
    const id = str(raw.Id);
    if (!/^[a-f0-9]{12,64}$/.test(id)) continue;
    const state = str(raw.State);
    const status = str(raw.Status);
    items.push({
      id,
      name: containerName(raw.Names, id.slice(0, 12)),
      description: str(raw.Image),
      status: dockerStatus(state),
      state,
      subState: status || null,
      startup: null,
      health: healthFromStatus(status),
    });
  }
  return items.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * `GET /containers/{id}/json`, reduced to safe fields. Config.Env, labels, command lines and
 * mounts' sources are left out on purpose: they often hold passwords and tokens.
 */
export function parseDockerInspect(data: unknown): {
  item: ServiceItem;
  properties: Record<string, string>;
  tty: boolean;
} {
  if (typeof data !== "object" || data === null) throw new ParseError("Unexpected Docker reply.");
  const raw = data as Record<string, unknown>;
  const state = (raw.State ?? {}) as Record<string, unknown>;
  const config = (raw.Config ?? {}) as Record<string, unknown>;
  const host = (raw.HostConfig ?? {}) as Record<string, unknown>;
  const restart = (host.RestartPolicy ?? {}) as Record<string, unknown>;
  const health = (state.Health ?? {}) as Record<string, unknown>;
  const network = (raw.NetworkSettings ?? {}) as Record<string, unknown>;
  const id = str(raw.Id);
  const status = str(state.Status);
  const ports: string[] = [];
  if (typeof network.Ports === "object" && network.Ports !== null) {
    for (const [port, bindings] of Object.entries(network.Ports as Record<string, unknown>)) {
      if (!Array.isArray(bindings) || bindings.length === 0) {
        ports.push(port);
        continue;
      }
      for (const binding of bindings as Record<string, unknown>[]) {
        ports.push(`${str(binding.HostIp) || "0.0.0.0"}:${str(binding.HostPort)}->${port}`);
      }
    }
  }
  const properties: Record<string, string> = {
    Id: id,
    Image: str(config.Image),
    Status: status,
    StartedAt: str(state.StartedAt),
    FinishedAt: str(state.FinishedAt),
    ExitCode: str(state.ExitCode),
    RestartCount: str(raw.RestartCount),
    RestartPolicy: str(restart.Name) || "no",
    Health: str(health.Status),
    Ports: ports.join(", "),
    Created: str(raw.Created),
  };
  const nonEmpty = Object.fromEntries(Object.entries(properties).filter(([, v]) => v !== ""));
  const healthStatus = str(health.Status);
  return {
    item: {
      id,
      name: str(raw.Name).replace(/^\//, "") || id.slice(0, 12),
      description: str(config.Image),
      status: dockerStatus(status),
      state: status,
      subState: null,
      startup: str(restart.Name) || null,
      health: healthStatus === "" || healthStatus === "none" ? null : healthStatus,
    },
    properties: nonEmpty,
    tty: config.Tty === true,
  };
}

/**
 * Docker multiplexes stdout/stderr of non-TTY containers in frames: 1 byte stream type, 3 zero
 * bytes, 4 bytes big-endian length, then the payload. Feed chunks in, get payloads out.
 */
export class DockerFrameDecoder {
  private buffer: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): Buffer[] {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    const out: Buffer[] = [];
    while (this.buffer.length >= 8) {
      const size = this.buffer.readUInt32BE(4);
      if (this.buffer.length < 8 + size) break;
      out.push(this.buffer.subarray(8, 8 + size));
      this.buffer = this.buffer.subarray(8 + size);
    }
    return out;
  }
}
