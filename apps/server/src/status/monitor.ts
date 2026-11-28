import { Socket } from "node:net";
import type { DeviceStatus, DeviceStatusValue } from "@pitikaconsole/shared";
import { nowIso } from "../lib/ids.js";

export interface StatusTarget {
  deviceId: string;
  host: string;
  /** First connection's port; null when the device has no connections (status stays unknown). */
  port: number | null;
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

export interface StatusMonitorOptions {
  listTargets: () => StatusTarget[];
  onChange: (status: DeviceStatus) => void;
  /** 0 disables periodic checks (tests); checkNow() still works. */
  intervalMs: number;
  timeoutMs?: number;
  concurrency?: number;
  probe?: Probe;
  now?: () => number;
}

/** Periodically probes each device and reports online/offline transitions. */
export class StatusMonitor {
  private readonly statuses = new Map<string, DeviceStatus>();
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
    return this.options.listTargets().map((target) => this.get(target.deviceId));
  }

  get(deviceId: string): DeviceStatus {
    return (
      this.statuses.get(deviceId) ?? {
        deviceId,
        status: "unknown",
        checkedAt: null,
        latencyMs: null,
      }
    );
  }

  forget(deviceId: string): void {
    this.statuses.delete(deviceId);
  }

  /** Probe one device now (after it is created or edited). */
  async checkNow(deviceId: string): Promise<DeviceStatus> {
    const target = this.options.listTargets().find((t) => t.deviceId === deviceId);
    if (target === undefined) {
      this.forget(deviceId);
      return this.get(deviceId);
    }
    return this.checkTarget(target);
  }

  /** One sweep over every device, at most `concurrency` probes at a time. Overlapping calls share. */
  checkAll(): Promise<void> {
    this.running ??= this.sweep().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async sweep(): Promise<void> {
    const targets = this.options.listTargets();
    const known = new Set(targets.map((t) => t.deviceId));
    for (const id of this.statuses.keys()) if (!known.has(id)) this.statuses.delete(id);
    const queue = [...targets];
    const workers = Array.from(
      { length: Math.min(this.options.concurrency ?? 16, queue.length) },
      async () => {
        for (let target = queue.shift(); target !== undefined; target = queue.shift()) {
          await this.checkTarget(target);
        }
      },
    );
    await Promise.all(workers);
  }

  private async checkTarget(target: StatusTarget): Promise<DeviceStatus> {
    let value: DeviceStatusValue = "unknown";
    let latencyMs: number | null = null;
    if (target.port !== null) {
      const result = await this.probe(target.host, target.port, this.options.timeoutMs ?? 3000);
      value = result.online ? "online" : "offline";
      latencyMs = result.latencyMs;
    }
    const previous = this.statuses.get(target.deviceId);
    const status: DeviceStatus = {
      deviceId: target.deviceId,
      status: value,
      checkedAt: target.port === null ? null : nowIso(this.now()),
      latencyMs,
    };
    this.statuses.set(target.deviceId, status);
    if (previous?.status !== status.status) this.options.onChange(status);
    return status;
  }
}
