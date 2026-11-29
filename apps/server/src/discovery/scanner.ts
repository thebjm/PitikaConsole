import { connect } from "node:net";

/** open: something accepted the connection. refused: the host answered with a reset (it exists). */
export type ProbeResult = "open" | "refused" | "silent";

export type TcpProbe = (host: string, port: number, timeoutMs: number) => Promise<ProbeResult>;

/** A plain TCP connect, closed immediately. No data is sent. */
export const tcpProbe: TcpProbe = (host, port, timeoutMs) =>
  new Promise((resolve) => {
    const socket = connect({ host, port });
    let settled = false;
    const done = (result: ProbeResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => {
      done("silent");
    }, timeoutMs);
    socket.once("connect", () => {
      done("open");
    });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      done(error.code === "ECONNREFUSED" ? "refused" : "silent");
    });
  });

/** Spaces out probe starts to at most `perSecond` per second (simple slot scheduler). */
export class RateLimiter {
  private next = 0;
  private readonly interval: number;

  constructor(
    perSecond: number,
    private readonly now: () => number = Date.now,
  ) {
    this.interval = 1000 / Math.max(1, perSecond);
  }

  async take(signal?: AbortSignal): Promise<void> {
    const current = this.now();
    const slot = Math.max(current, this.next);
    this.next = slot + this.interval;
    const wait = slot - current;
    if (wait >= 1 && signal?.aborted !== true) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, wait);
        signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
    }
  }
}

export interface SweepOptions {
  hosts: string[];
  ports: number[];
  probe: TcpProbe;
  timeoutMs: number;
  concurrency: number;
  ratePerSecond: number;
  signal: AbortSignal;
  /** Called once per host when all its ports were checked, in completion order. */
  onHost: (host: string, result: { openPorts: number[]; alive: boolean }) => void;
}

/**
 * Check every host × port with bounded concurrency and a start-rate limit. Hosts are walked in
 * order, so results arrive roughly in address order and progress is smooth. Stops early (without
 * reporting the unfinished hosts) when the signal aborts.
 */
export async function sweep(options: SweepOptions): Promise<void> {
  const { hosts, ports, signal } = options;
  const limiter = new RateLimiter(options.ratePerSecond);
  const state = hosts.map(() => ({ remaining: ports.length, open: [] as number[], alive: false }));
  const total = hosts.length * ports.length;
  let nextJob = 0;

  const worker = async (): Promise<void> => {
    // A function, not the property: TS would otherwise narrow `aborted` across the awaits below.
    const aborted = () => signal.aborted;
    while (!aborted()) {
      const job = nextJob;
      if (job >= total) return;
      nextJob += 1;
      const hostIndex = Math.floor(job / ports.length);
      const host = hosts[hostIndex] ?? "";
      const port = ports[job % ports.length] ?? 0;
      await limiter.take(signal);
      if (aborted()) return;
      const result = await options.probe(host, port, options.timeoutMs);
      const entry = state[hostIndex];
      if (entry === undefined) continue;
      if (result === "open") entry.open.push(port);
      if (result !== "silent") entry.alive = true;
      entry.remaining -= 1;
      if (entry.remaining === 0 && !aborted()) {
        options.onHost(host, { openPorts: entry.open.sort((a, b) => a - b), alive: entry.alive });
      }
    }
  };

  const workers = Array.from({ length: Math.max(1, Math.min(options.concurrency, total)) }, () =>
    worker(),
  );
  await Promise.all(workers);
}

/** Run `task` over `items` with at most `limit` in flight. */
export async function mapLimit<T>(
  items: T[],
  limit: number,
  task: (item: T) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  let index = 0;
  const run = async (): Promise<void> => {
    while (index < items.length && signal?.aborted !== true) {
      const item = items[index] as T;
      index += 1;
      await task(item);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, run));
}
