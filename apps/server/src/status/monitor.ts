import { Socket } from "node:net";
import type {
  ConnectionStatus,
  ConnectionStatusValue,
  DeviceStatus,
  DeviceStatusValue,
  NotificationKind,
  Protocol,
} from "@pitikaconsole/shared";
import { nowIso } from "../lib/ids.js";

/** One service of a device: a connection's host:port. */
export interface ServiceTarget {
  connectionId: string;
  protocol: Protocol;
  host: string;
  port: number;
  /** "SSH", "RDP", "HTTPS", "RDP :3390"… */
  label: string;
}

export interface MonitorTarget {
  deviceId: string;
  name: string;
  /** Connections to check; empty when the device has none (status stays unknown). */
  services: ServiceTarget[];
}

export interface ProbeResult {
  online: boolean;
  latencyMs: number | null;
}

export type Probe = (host: string, port: number, timeoutMs: number) => Promise<ProbeResult>;

/** TCP reachability: online when a connection to host:port completes within the timeout. */
export const tcpProbe: Probe = (host, port, timeoutMs) =>
  new Promise((resolve) => {
    const started = performance.now();
    const socket = new Socket();
    let settled = false;
    const finish = (online: boolean): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({ online, latencyMs: online ? Math.round(performance.now() - started) : null });
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => {
      finish(true);
    });
    socket.once("timeout", () => {
      finish(false);
    });
    socket.once("error", () => {
      finish(false);
    });
    socket.connect({ host: host.replace(/^\[|\]$/g, ""), port });
  });

/**
 * A confirmed change, raised after `confirmChecks` checks in a row agree. A whole-device event
 * (connectionId null) replaces the per-service events when every service goes down together.
 */
export interface AlertEvent {
  kind: NotificationKind;
  deviceId: string;
  deviceName: string;
  connectionId: string | null;
  serviceLabel: string | null;
  /** Whole-device events: the device's service labels (down) or those still down (up). */
  services: string[];
}

export interface StatusMonitorOptions {
  listTargets: () => MonitorTarget[];
  /** A device's dots changed (status of the device or of one of its services). */
  onChange: (status: DeviceStatus) => void;
  /** Confirmed downs and ups from one sweep, together (so one e-mail can cover them). */
  onAlerts?: (events: AlertEvent[]) => void;
  /** Whether alerts for a device (connectionId null) or a service are ignored, for the flags. */
  isIgnored?: (deviceId: string, connectionId: string | null) => boolean;
  /** 0 disables periodic checks (tests); checkNow() / checkAll() still work. */
  intervalMs: number;
  timeoutMs?: number;
  concurrency?: number;
  /** Checks in a row needed before a change raises an alert (default 2: no alert for a blip). */
  confirmChecks?: number;
  probe?: Probe;
  now?: () => number;
}

interface Confirmed {
  state: "online" | "offline";
  /** Checks in a row that disagree with `state`. */
  streak: number;
}

type DeviceState = "up" | "partial" | "down";

const key = (host: string, port: number): string => `${host.toLowerCase()}|${String(port)}`;

/**
 * Periodically probes every service (connection) of every device, keeps the live dots up to date
 * and raises confirmed down / up alerts. The first result for a service is its baseline: starting
 * the server never raises "down" for things that were already down.
 */
export class StatusMonitor {
  private readonly statuses = new Map<string, DeviceStatus>();
  private readonly raw = new Map<string, ProbeResult>();
  private readonly confirmed = new Map<string, Confirmed>();
  private readonly deviceStates = new Map<string, DeviceState>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private running: Promise<void> | null = null;
  private readonly probe: Probe;
  private readonly now: () => number;

  constructor(private readonly options: StatusMonitorOptions) {
    this.probe = options.probe ?? tcpProbe;
    this.now = options.now ?? Date.now;
  }

  start(): void {
    if (this.options.intervalMs <= 0 || this.timer !== undefined) return;
    void this.checkAll();
    this.timer = setInterval(() => {
      void this.checkAll();
    }, this.options.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  list(): DeviceStatus[] {
    return this.options.listTargets().map((target) => this.current(target));
  }

  get(deviceId: string): DeviceStatus {
    const target = this.options.listTargets().find((t) => t.deviceId === deviceId);
    return target === undefined ? this.unknown(deviceId) : this.current(target);
  }

  forget(deviceId: string): void {
    this.statuses.delete(deviceId);
    this.deviceStates.delete(deviceId);
  }

  /** Re-send a device's dots (its ignore flags changed). */
  refresh(deviceId: string): void {
    const target = this.options.listTargets().find((t) => t.deviceId === deviceId);
    if (target === undefined) return;
    const status = this.current(target);
    this.statuses.set(deviceId, status);
    this.options.onChange(status);
  }

  /** Probe one device now (after it is created or edited). Updates the dots, raises no alert. */
  async checkNow(deviceId: string): Promise<DeviceStatus> {
    const target = this.options.listTargets().find((t) => t.deviceId === deviceId);
    if (target === undefined) {
      this.forget(deviceId);
      return this.unknown(deviceId);
    }
    await this.probeAll(target.services);
    return this.publish(target);
  }

  /** One sweep over every device. Overlapping calls share the running sweep. */
  checkAll(): Promise<void> {
    this.running ??= this.sweep().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private unknown(deviceId: string): DeviceStatus {
    return {
      deviceId,
      status: "unknown",
      checkedAt: null,
      latencyMs: null,
      services: [],
      alertsIgnored: this.options.isIgnored?.(deviceId, null) ?? false,
    };
  }

  /** Probe each distinct host:port once, at most `concurrency` at a time. */
  private async probeAll(services: ServiceTarget[]): Promise<void> {
    const unique = new Map<string, ServiceTarget>();
    for (const service of services) unique.set(key(service.host, service.port), service);
    const queue = [...unique.entries()];
    const timeoutMs = this.options.timeoutMs ?? 3000;
    const workers = Array.from(
      { length: Math.min(this.options.concurrency ?? 16, queue.length) },
      async () => {
        for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
          const [id, service] = next;
          this.raw.set(id, await this.probe(service.host, service.port, timeoutMs));
        }
      },
    );
    await Promise.all(workers);
  }

  private async sweep(): Promise<void> {
    const targets = this.options.listTargets();
    const knownDevices = new Set(targets.map((t) => t.deviceId));
    for (const id of [...this.statuses.keys()]) if (!knownDevices.has(id)) this.forget(id);
    const knownServices = new Set(targets.flatMap((t) => t.services.map((s) => s.connectionId)));
    for (const id of [...this.confirmed.keys()]) {
      if (!knownServices.has(id)) this.confirmed.delete(id);
    }
    const probed = new Set(targets.flatMap((t) => t.services.map((s) => key(s.host, s.port))));
    for (const id of [...this.raw.keys()]) if (!probed.has(id)) this.raw.delete(id);

    await this.probeAll(targets.flatMap((t) => t.services));
    const events: AlertEvent[] = [];
    for (const target of targets) {
      this.publish(target);
      events.push(...this.confirm(target));
    }
    if (events.length > 0) this.options.onAlerts?.(events);
  }

  /** The device's dots from the latest probe results (check time kept from the last publish). */
  private current(target: MonitorTarget): DeviceStatus {
    const ignored = (connectionId: string | null): boolean =>
      this.options.isIgnored?.(target.deviceId, connectionId) ?? false;
    const services: ConnectionStatus[] = target.services.map((service) => {
      const result = this.raw.get(key(service.host, service.port));
      const status: ConnectionStatusValue =
        result === undefined ? "unknown" : result.online ? "online" : "offline";
      return {
        connectionId: service.connectionId,
        protocol: service.protocol,
        port: service.port,
        label: service.label,
        status,
        latencyMs: result?.latencyMs ?? null,
        alertsIgnored: ignored(service.connectionId),
      };
    });
    const known = services.filter((s) => s.status !== "unknown");
    const up = known.filter((s) => s.status === "online");
    let status: DeviceStatusValue = "unknown";
    if (known.length > 0) {
      status = up.length === known.length ? "online" : up.length === 0 ? "offline" : "degraded";
    }
    return {
      deviceId: target.deviceId,
      status,
      checkedAt:
        known.length === 0 ? null : (this.statuses.get(target.deviceId)?.checkedAt ?? null),
      latencyMs: up[0]?.latencyMs ?? null,
      services,
      alertsIgnored: ignored(null),
    };
  }

  /** Store the device's dots and report them when something visible changed. */
  private publish(target: MonitorTarget): DeviceStatus {
    const view = this.current(target);
    const status: DeviceStatus = {
      ...view,
      checkedAt: view.status === "unknown" ? null : nowIso(this.now()),
    };
    const previous = this.statuses.get(target.deviceId);
    this.statuses.set(target.deviceId, status);
    if (previous === undefined || signature(previous) !== signature(status)) {
      this.options.onChange(status);
    }
    return status;
  }

  /** Fold this sweep's results into the confirmed states; return the alerts they raise. */
  private confirm(target: MonitorTarget): AlertEvent[] {
    const need = Math.max(1, this.options.confirmChecks ?? 2);
    const changed: { service: ServiceTarget; state: "online" | "offline" }[] = [];
    for (const service of target.services) {
      const result = this.raw.get(key(service.host, service.port));
      if (result === undefined) continue;
      const state = result.online ? "online" : "offline";
      const current = this.confirmed.get(service.connectionId);
      if (current === undefined) {
        this.confirmed.set(service.connectionId, { state, streak: 0 });
      } else if (current.state === state) {
        current.streak = 0;
      } else if (++current.streak >= need) {
        current.state = state;
        current.streak = 0;
        changed.push({ service, state });
      }
    }

    const states: { service: ServiceTarget; confirmed: Confirmed }[] = [];
    for (const service of target.services) {
      const confirmed = this.confirmed.get(service.connectionId);
      if (confirmed !== undefined) states.push({ service, confirmed });
    }
    if (states.length === 0) {
      this.deviceStates.delete(target.deviceId);
      return [];
    }
    const down = states.filter((s) => s.confirmed.state === "offline");
    const now: DeviceState =
      down.length === 0 ? "up" : down.length === states.length ? "down" : "partial";
    const before = this.deviceStates.get(target.deviceId);
    this.deviceStates.set(target.deviceId, now);
    if (before === undefined) return []; // baseline

    const base = { deviceId: target.deviceId, deviceName: target.name };
    if (now === "down" && before !== "down") {
      return [
        {
          ...base,
          kind: "down",
          connectionId: null,
          serviceLabel: null,
          services: states.map((s) => s.service.label),
        },
      ];
    }
    if (before === "down" && now !== "down") {
      return [
        {
          ...base,
          kind: "up",
          connectionId: null,
          serviceLabel: null,
          services: down.map((s) => s.service.label),
        },
      ];
    }
    return changed.map(({ service, state }) => ({
      ...base,
      kind: state === "offline" ? ("down" as const) : ("up" as const),
      connectionId: service.connectionId,
      serviceLabel: service.label,
      services: [],
    }));
  }
}

/** What the dots show (latency and check time do not count as a change). */
function signature(status: DeviceStatus): string {
  return JSON.stringify([
    status.status,
    status.alertsIgnored,
    status.services.map((s) => [s.connectionId, s.label, s.status, s.alertsIgnored]),
  ]);
}

/** "testPC · RDP is down", "testPC is down (SSH)", "testPC is back up (RDP still down)". */
export function alertMessage(event: AlertEvent): string {
  if (event.connectionId !== null) {
    const state = event.kind === "down" ? "down" : "back up";
    return `${event.deviceName} · ${event.serviceLabel ?? "service"} is ${state}`;
  }
  if (event.kind === "down") {
    const what = event.services.length === 1 ? ` (${event.services[0] ?? ""})` : "";
    return `${event.deviceName} is down${what}`;
  }
  const still = event.services.length > 0 ? ` (${event.services.join(", ")} still down)` : "";
  return `${event.deviceName} is back up${still}`;
}
