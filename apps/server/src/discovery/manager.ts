import {
  DISCOVERY_DEFAULT_PORTS,
  guessOs,
  intToIpv4,
  ipv4ToInt,
  parseScanTarget,
} from "@pitikaconsole/shared";
import type { Scan, ScanHost, ScanSummary } from "@pitikaconsole/shared";
import type { AuditEvent } from "../audit/audit-log.js";
import { HttpError, badRequest, notFound } from "../lib/errors.js";
import { nowIso, uuidv7 } from "../lib/ids.js";
import { defaultHintProbes } from "./hints.js";
import type { HintProbes } from "./hints.js";
import { mapLimit, sweep, tcpProbe } from "./scanner.js";
import type { TcpProbe } from "./scanner.js";

export interface ScanActor {
  userId: string;
  username: string;
  role: "admin" | "operator" | "viewer";
  clientIp: string | null;
}

export interface DiscoveryManagerOptions {
  audit: (event: AuditEvent) => void;
  /** Inventory devices by lowercased host. */
  findDevices: (hosts: string[]) => Map<string, { id: string; name: string }[]>;
  maxHosts: number;
  concurrency: number;
  timeoutMs: number;
  ratePerSecond: number;
  /** Test hooks. */
  probe?: TcpProbe;
  hints?: HintProbes;
  hintTimeoutMs?: number;
  /** Finished scans are kept this long (default 1 hour), at most `maxKept` of them. */
  retentionMs?: number;
  maxKept?: number;
  maxRunningPerUser?: number;
  maxRunningTotal?: number;
  now?: () => number;
}

type HostResult = Omit<ScanHost, "existingDevices">;

interface ScanRecord {
  scan: Omit<Scan, "hosts">;
  hosts: Map<string, HostResult>;
  controller: AbortController;
  options: { reverseDns: boolean; hints: boolean };
  clientIp: string | null;
}

/**
 * Network discovery scans. Runs on the server (so it sees the server's networks), with TCP
 * connects only, bounded concurrency, a start-rate limit and per-user / global limits. Results
 * live in memory for an hour; nothing is written to the inventory until someone imports rows.
 */
export class DiscoveryManager {
  private readonly scans = new Map<string, ScanRecord>();
  private readonly now: () => number;
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly options: DiscoveryManagerOptions) {
    this.now = options.now ?? Date.now;
  }

  start(): void {
    this.timer = setInterval(() => {
      this.prune();
    }, 60_000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    for (const record of this.scans.values()) record.controller.abort();
  }

  begin(
    actor: ScanActor,
    request: { target: string; ports?: number[] | undefined; reverseDns: boolean; hints: boolean },
    allowPublic: boolean,
  ): Scan {
    const parsed = parseScanTarget(request.target, {
      maxHosts: this.options.maxHosts,
      allowPublic,
    });
    if (!parsed.ok) throw badRequest(parsed.error, `scan_${parsed.code}`);
    const running = [...this.scans.values()].filter((r) => r.scan.state === "running");
    if (running.some((r) => r.scan.userId === actor.userId)) {
      throw new HttpError(
        429,
        "scan_running",
        "You already have a scan running. Wait for it or cancel it.",
      );
    }
    if (running.length >= (this.options.maxRunningTotal ?? 2)) {
      throw new HttpError(429, "scan_busy", "Too many scans are running. Try again in a minute.");
    }
    this.prune();
    const ports = request.ports ?? [...DISCOVERY_DEFAULT_PORTS];
    const { range } = parsed;
    const record: ScanRecord = {
      scan: {
        id: uuidv7(this.now()),
        target: range.label,
        ports,
        state: "running",
        phase: "ports",
        total: range.count,
        scanned: 0,
        userId: actor.userId,
        username: actor.username,
        startedAt: nowIso(this.now()),
        finishedAt: null,
        error: null,
      },
      hosts: new Map(),
      controller: new AbortController(),
      options: { reverseDns: request.reverseDns, hints: request.hints },
      clientIp: actor.clientIp,
    };
    this.scans.set(record.scan.id, record);
    this.audit(record, {
      action: "discovery.scan",
      result: "success",
      target: range.label,
      detail: { scan: record.scan.id, hosts: range.count, ports, allowPublic },
    });
    const addresses: string[] = [];
    for (let value = range.start; value <= range.end; value += 1) addresses.push(intToIpv4(value));
    void this.run(record, addresses);
    return this.view(record);
  }

  private audit(record: ScanRecord, event: Omit<AuditEvent, "userId" | "username" | "clientIp">) {
    this.options.audit({
      ...event,
      userId: record.scan.userId,
      username: record.scan.username,
      clientIp: record.clientIp,
    });
  }

  private async run(record: ScanRecord, addresses: string[]): Promise<void> {
    const signal = record.controller.signal;
    const started = this.now();
    try {
      await sweep({
        hosts: addresses,
        ports: record.scan.ports,
        probe: this.options.probe ?? tcpProbe,
        timeoutMs: this.options.timeoutMs,
        concurrency: this.options.concurrency,
        ratePerSecond: this.options.ratePerSecond,
        signal,
        onHost: (ip, result) => {
          record.scan.scanned += 1;
          if (!result.alive) return;
          record.hosts.set(ip, {
            ip,
            hostname: null,
            openPorts: result.openPorts,
            alive: true,
            sshBanner: null,
            httpTitle: null,
            httpServer: null,
            httpScheme: null,
            httpPort: null,
            osGuess: guessOs({ openPorts: result.openPorts, sshBanner: null, httpServer: null }),
          });
        },
      });
      if (!signal.aborted) {
        record.scan.phase = "details";
        await this.details(record);
      }
      if (record.scan.state === "running") {
        record.scan.state = signal.aborted ? "cancelled" : "done";
      }
    } catch (error) {
      record.scan.state = "failed";
      record.scan.error = error instanceof Error ? error.message.slice(0, 200) : "Scan failed";
    }
    record.scan.phase = "done";
    record.scan.finishedAt = nowIso(this.now());
    this.audit(record, {
      action: "discovery.scan.finish",
      result: record.scan.state === "failed" ? "failure" : "success",
      target: record.scan.target,
      detail: {
        scan: record.scan.id,
        state: record.scan.state,
        scanned: record.scan.scanned,
        found: record.hosts.size,
        withOpenPorts: [...record.hosts.values()].filter((h) => h.openPorts.length > 0).length,
        durationSeconds: Math.round((this.now() - started) / 1000),
      },
    });
  }

  /** Reverse DNS and banners for hosts that answered (a few at a time). */
  private async details(record: ScanRecord): Promise<void> {
    const probes = this.options.hints ?? defaultHintProbes;
    const timeout = this.options.hintTimeoutMs ?? 2000;
    const signal = record.controller.signal;
    await mapLimit(
      [...record.hosts.values()],
      8,
      async (host) => {
        const open = new Set(host.openPorts);
        const jobs: Promise<void>[] = [];
        if (record.options.reverseDns) {
          jobs.push(
            probes.reverseDns(host.ip, timeout).then((name) => {
              host.hostname = name;
            }),
          );
        }
        if (record.options.hints && open.has(22)) {
          jobs.push(
            probes.sshBanner(host.ip, 22, timeout).then((banner) => {
              host.sshBanner = banner;
            }),
          );
        }
        const web: readonly [number, "http" | "https"] | undefined = (
          [
            [443, "https"],
            [8443, "https"],
            [80, "http"],
            [8080, "http"],
            [9090, "https"],
          ] as const
        ).find(([port]) => open.has(port));
        if (record.options.hints && web !== undefined) {
          const [port, scheme] = web;
          jobs.push(
            probes.httpHint(host.ip, port, scheme, timeout).then((hint) => {
              host.httpPort = port;
              host.httpScheme = scheme;
              host.httpTitle = hint?.title ?? null;
              host.httpServer = hint?.server ?? null;
            }),
          );
        }
        await Promise.all(jobs);
        host.osGuess = guessOs({
          openPorts: host.openPorts,
          sshBanner: host.sshBanner,
          httpServer: host.httpServer,
        });
      },
      signal,
    );
  }

  private view(record: ScanRecord): Scan {
    const hosts = [...record.hosts.values()].sort(
      (a, b) => (ipv4ToInt(a.ip) ?? 0) - (ipv4ToInt(b.ip) ?? 0),
    );
    const keys = hosts.flatMap((h) =>
      h.hostname === null ? [h.ip] : [h.ip, h.hostname.toLowerCase()],
    );
    const known = this.options.findDevices(keys);
    return {
      ...record.scan,
      ports: [...record.scan.ports],
      hosts: hosts.map((host) => {
        const matches = [
          ...(known.get(host.ip) ?? []),
          ...(host.hostname === null ? [] : (known.get(host.hostname.toLowerCase()) ?? [])),
        ];
        const unique = [...new Map(matches.map((m) => [m.id, m])).values()];
        return { ...host, openPorts: [...host.openPorts], existingDevices: unique };
      }),
    };
  }

  private visible(actor: ScanActor, id: string): ScanRecord {
    const record = this.scans.get(id);
    if (record === undefined || (actor.role !== "admin" && record.scan.userId !== actor.userId)) {
      throw notFound("No such scan (results are kept for an hour)");
    }
    return record;
  }

  get(actor: ScanActor, id: string): Scan {
    return this.view(this.visible(actor, id));
  }

  list(actor: ScanActor): ScanSummary[] {
    return [...this.scans.values()]
      .filter((r) => actor.role === "admin" || r.scan.userId === actor.userId)
      .map((r) => ({ ...r.scan, ports: [...r.scan.ports] }))
      .reverse();
  }

  cancel(actor: ScanActor, id: string): Scan {
    const record = this.visible(actor, id);
    if (record.scan.state === "running") {
      record.scan.state = "cancelled";
      record.controller.abort();
    }
    return this.view(record);
  }

  /** Drop finished scans past the retention time, and the oldest beyond the cap. */
  prune(): void {
    const retention = this.options.retentionMs ?? 60 * 60_000;
    const cutoff = this.now() - retention;
    for (const [id, record] of this.scans) {
      const finished = record.scan.finishedAt === null ? null : Date.parse(record.scan.finishedAt);
      if (finished !== null && finished < cutoff) this.scans.delete(id);
    }
    const maxKept = this.options.maxKept ?? 20;
    const finished = [...this.scans.values()].filter((r) => r.scan.state !== "running");
    while (this.scans.size > maxKept && finished.length > 0) {
      const oldest = finished.shift();
      if (oldest !== undefined) this.scans.delete(oldest.scan.id);
    }
  }
}
