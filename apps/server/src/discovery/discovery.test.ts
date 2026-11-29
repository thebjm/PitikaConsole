import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import type { AddressInfo, Server } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { Scan } from "@pitikaconsole/shared";
import type { AuditEvent } from "../audit/audit-log.js";
import type { TestClient } from "../test/helpers.js";
import { FakeClock, login, setupAdmin, testApp } from "../test/helpers.js";
import { extractTitle, httpHint, sshBanner } from "./hints.js";
import type { HintProbes } from "./hints.js";
import { DiscoveryManager } from "./manager.js";
import type { ScanActor } from "./manager.js";
import { RateLimiter, sweep, tcpProbe } from "./scanner.js";
import type { TcpProbe } from "./scanner.js";

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function listen(server: Server | ReturnType<typeof createHttpServer>): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      }),
  );
  return (server.address() as AddressInfo).port;
}

/** A port that nothing listens on (bound once, then released). */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) =>
    server.close(() => {
      resolve();
    }),
  );
  return port;
}

const noHints: HintProbes = {
  reverseDns: () => Promise.resolve(null),
  sshBanner: () => Promise.resolve(null),
  httpHint: () => Promise.resolve(null),
};

const ACTOR: ScanActor = { userId: "u-1", username: "op", role: "operator", clientIp: "127.0.0.1" };

async function settle(manager: DiscoveryManager, actor: ScanActor, id: string): Promise<Scan> {
  const deadline = Date.now() + 5000;
  for (;;) {
    const scan = manager.get(actor, id);
    if (scan.state !== "running") return scan;
    if (Date.now() > deadline) throw new Error("scan did not finish");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("TCP probe and sweep (real sockets on loopback)", () => {
  it("tells open from refused ports", async () => {
    const open = await listen(createServer((socket) => socket.destroy()));
    const closed = await closedPort();
    expect(await tcpProbe("127.0.0.1", open, 1000)).toBe("open");
    expect(await tcpProbe("127.0.0.1", closed, 1000)).toBe("refused");
  });

  it("sweeps host × port with bounded concurrency and reports each host once", async () => {
    const a = await listen(createServer((socket) => socket.destroy()));
    const b = await listen(createServer((socket) => socket.destroy()));
    const closed = await closedPort();
    const results = new Map<string, number[]>();
    let inFlight = 0;
    let peak = 0;
    const probe: TcpProbe = async (host, port, timeout) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      try {
        return await tcpProbe(host, port, timeout);
      } finally {
        inFlight -= 1;
      }
    };
    await sweep({
      hosts: ["127.0.0.1", "127.0.0.2"],
      ports: [a, b, closed],
      probe,
      timeoutMs: 1000,
      concurrency: 2,
      ratePerSecond: 1000,
      signal: new AbortController().signal,
      onHost: (host, result) => {
        expect(results.has(host)).toBe(false);
        results.set(host, result.openPorts);
      },
    });
    expect(results.get("127.0.0.1")).toEqual(
      [a, b, closed].filter((p) => p !== closed).sort((x, y) => x - y),
    );
    expect(results.has("127.0.0.2")).toBe(true);
    expect(peak).toBeLessThanOrEqual(2);
  });

  it("stops when aborted", async () => {
    const controller = new AbortController();
    let calls = 0;
    await sweep({
      hosts: Array.from({ length: 50 }, (_, i) => `10.0.0.${String(i + 1)}`),
      ports: [22],
      probe: () => {
        calls += 1;
        if (calls === 3) controller.abort();
        return Promise.resolve("silent");
      },
      timeoutMs: 10,
      concurrency: 1,
      ratePerSecond: 1000,
      signal: controller.signal,
      onHost: () => undefined,
    });
    expect(calls).toBe(3);
  });

  it("spaces out probe starts", async () => {
    let now = 0;
    const limiter = new RateLimiter(10, () => now);
    await limiter.take();
    const started = Date.now();
    await limiter.take();
    expect(Date.now() - started).toBeGreaterThanOrEqual(80);
    now = 10_000;
    const fast = Date.now();
    await limiter.take();
    expect(Date.now() - fast).toBeLessThan(50);
  });
});

describe("banner and title hints", () => {
  it("reads an SSH banner", async () => {
    const port = await listen(
      createServer((socket) => {
        socket.end("SSH-2.0-OpenSSH_9.6p1 Ubuntu-3ubuntu13\r\n");
      }),
    );
    expect(await sshBanner("127.0.0.1", port, 1000)).toBe("SSH-2.0-OpenSSH_9.6p1 Ubuntu-3ubuntu13");
  });

  it("reads the title and never follows a redirect", async () => {
    const requests: string[] = [];
    const port = await listen(
      createHttpServer((req, res) => {
        requests.push(req.url ?? "");
        if (req.url === "/") {
          res.writeHead(302, { location: "http://evil.example/login", server: "test-srv" });
          res.end();
          return;
        }
        res.end("<title>never</title>");
      }),
    );
    expect(await httpHint("127.0.0.1", port, "http", 1000)).toEqual({
      title: "Redirects to http://evil.example/login",
      server: "test-srv",
      status: 302,
    });
    expect(requests).toEqual(["/"]);
  });

  it("extracts and cleans titles", async () => {
    const port = await listen(
      createHttpServer((_req, res) => {
        res.end("<html><head><title>  Welcome &amp; hello\n</title></head></html>");
      }),
    );
    expect((await httpHint("127.0.0.1", port, "http", 1000))?.title).toBe("Welcome & hello");
    expect(extractTitle("<p>none</p>")).toBeNull();
  });
});

describe("DiscoveryManager", () => {
  function manager(probe: TcpProbe, audit: AuditEvent[] = [], hints = noHints): DiscoveryManager {
    return new DiscoveryManager({
      audit: (event) => audit.push(event),
      findDevices: (hosts) =>
        new Map(
          hosts.includes("192.168.50.5") ? [["192.168.50.5", [{ id: "d-1", name: "known" }]]] : [],
        ),
      maxHosts: 1024,
      concurrency: 16,
      timeoutMs: 50,
      ratePerSecond: 10_000,
      probe,
      hints,
    });
  }

  it("scans a range, adds hints, marks inventory hosts and audits start + finish", async () => {
    const audit: AuditEvent[] = [];
    const probe: TcpProbe = (host, port) =>
      Promise.resolve(
        host === "192.168.50.5" && (port === 22 || port === 443)
          ? "open"
          : host === "192.168.50.9" && port === 3389
            ? "open"
            : host === "192.168.50.7"
              ? "refused"
              : "silent",
      );
    const hints: HintProbes = {
      reverseDns: (ip) => Promise.resolve(ip === "192.168.50.5" ? "box.lan" : null),
      sshBanner: () => Promise.resolve("SSH-2.0-OpenSSH_9.6 Debian"),
      httpHint: () => Promise.resolve({ title: "Box admin", server: "nginx", status: 200 }),
    };
    const m = manager(probe, audit, hints);
    const started = m.begin(
      ACTOR,
      { target: "192.168.50.0/28", reverseDns: true, hints: true },
      false,
    );
    expect(started).toMatchObject({ state: "running", total: 14, target: "192.168.50.0/28" });
    const scan = await settle(m, ACTOR, started.id);
    expect(scan).toMatchObject({ state: "done", phase: "done", scanned: 14 });
    expect(scan.hosts.map((h) => h.ip)).toEqual(["192.168.50.5", "192.168.50.7", "192.168.50.9"]);
    expect(scan.hosts[0]).toMatchObject({
      hostname: "box.lan",
      openPorts: [22, 443],
      sshBanner: "SSH-2.0-OpenSSH_9.6 Debian",
      httpTitle: "Box admin",
      httpScheme: "https",
      httpPort: 443,
      osGuess: "linux",
      existingDevices: [{ id: "d-1", name: "known" }],
    });
    // Refused only: alive, no open ports, no hints asked for.
    expect(scan.hosts[1]).toMatchObject({ openPorts: [], alive: true, sshBanner: null });
    expect(scan.hosts[2]).toMatchObject({
      openPorts: [3389],
      osGuess: "windows",
      existingDevices: [],
    });
    expect(audit.map((a) => a.action)).toEqual(["discovery.scan", "discovery.scan.finish"]);
    expect(audit[1]?.detail).toMatchObject({
      state: "done",
      scanned: 14,
      found: 3,
      withOpenPorts: 2,
    });
  });

  it("enforces size, private-only, one scan per user and cancel", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const m = manager(async () => {
      await gate;
      return "silent";
    });
    expect(() =>
      m.begin(ACTOR, { target: "10.0.0.0/21", reverseDns: false, hints: false }, false),
    ).toThrow(/at most/);
    expect(() =>
      m.begin(ACTOR, { target: "8.8.8.0/24", reverseDns: false, hints: false }, false),
    ).toThrow(/private/);
    const scan = m.begin(ACTOR, { target: "10.0.0.0/24", reverseDns: false, hints: false }, false);
    expect(() =>
      m.begin(ACTOR, { target: "10.0.1.0/24", reverseDns: false, hints: false }, false),
    ).toThrow(/already have a scan/);
    const other: ScanActor = { ...ACTOR, userId: "u-2" };
    expect(() => m.get(other, scan.id)).toThrow(/No such scan/);
    expect(m.list(other)).toEqual([]);
    expect(m.list({ ...ACTOR, userId: "admin", role: "admin" })).toHaveLength(1);
    expect(m.cancel(ACTOR, scan.id).state).toBe("cancelled");
    release();
    const done = await settle(m, ACTOR, scan.id);
    expect(done.state).toBe("cancelled");
    expect(done.scanned).toBeLessThan(254);
    // Public ranges only with the admin setting.
    const allowed = m.begin(ACTOR, { target: "8.8.8.8", reverseDns: false, hints: false }, true);
    expect((await settle(m, ACTOR, allowed.id)).state).toBe("done");
    m.stop();
  });
});

describe("discovery routes", () => {
  async function app(probe: TcpProbe) {
    const clock = new FakeClock();
    const instance = await testApp({
      now: clock.now,
      discoveryProbe: probe,
      discoveryHints: noHints,
    });
    cleanup.push(() => instance.close());
    const { client: admin } = await setupAdmin(instance, clock);
    const user = async (username: string, role: "operator" | "viewer"): Promise<TestClient> => {
      const created = await admin.post("/api/v1/users", {
        username,
        password: "Strong-Password-For-Tests-42",
        role,
      });
      expect(created.statusCode, created.body).toBe(201);
      return login(instance, username, "Strong-Password-For-Tests-42", clock);
    };
    return { instance, clock, admin, user };
  }

  async function finish(client: TestClient, id: string): Promise<Scan> {
    const deadline = Date.now() + 5000;
    for (;;) {
      const scan = (await client.get(`/api/v1/discovery/scans/${id}`)).json<Scan>();
      if (scan.state !== "running") return scan;
      if (Date.now() > deadline) throw new Error("scan did not finish");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  it("lets operators scan, blocks viewers, honours the public-range setting and imports rows", async () => {
    const { admin, user } = await app((host, port) =>
      Promise.resolve(host === "192.168.60.10" && port === 22 ? "open" : "silent"),
    );
    const viewer = await user("viewer1", "viewer");
    const operator = await user("oper1", "operator");

    expect(
      (await viewer.post("/api/v1/discovery/scans", { target: "192.168.60.0/24" })).statusCode,
    ).toBe(403);
    expect((await viewer.get("/api/v1/discovery/scans")).statusCode).toBe(403);

    const bad = await operator.post("/api/v1/discovery/scans", { target: "8.8.8.0/24" });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toMatchObject({ error: { code: "scan_public" } });

    const started = await operator.post("/api/v1/discovery/scans", {
      target: "192.168.60.0/24",
      ports: [22, 80],
    });
    expect(started.statusCode, started.body).toBe(201);
    const scan = await finish(operator, started.json<Scan>().id);
    expect(scan.hosts).toEqual([expect.objectContaining({ ip: "192.168.60.10", openPorts: [22] })]);
    // Admins see every scan; another operator's id is not visible to the viewer route anyway.
    expect(
      (await admin.get("/api/v1/discovery/scans")).json<{ items: unknown[] }>().items,
    ).toHaveLength(1);

    // Import a discovered host as a device; the next scan marks it as known.
    const committed = await operator.post("/api/v1/import/commit", {
      source: "discovery",
      devices: [
        {
          name: "192.168.60.10",
          host: "192.168.60.10",
          group: "Discovered",
          connections: [{ protocol: "ssh", port: 22 }],
        },
      ],
    });
    expect(committed.statusCode, committed.body).toBe(200);
    expect(committed.json()).toMatchObject({
      created: [{ host: "192.168.60.10" }],
      groupsCreated: ["Discovered"],
    });
    const again = await operator.post("/api/v1/discovery/scans", { target: "192.168.60.10" });
    const rescan = await finish(operator, again.json<Scan>().id);
    expect(rescan.hosts[0]?.existingDevices).toHaveLength(1);

    // Public ranges: admin setting.
    expect(
      (await operator.put("/api/v1/settings", { discovery: { allowPublicRanges: true } }))
        .statusCode,
    ).toBe(403);
    expect(
      (await admin.put("/api/v1/settings", { discovery: { allowPublicRanges: true } })).statusCode,
    ).toBe(200);
    const pub = await operator.post("/api/v1/discovery/scans", { target: "8.8.8.8" });
    expect(pub.statusCode, pub.body).toBe(201);
    await finish(operator, pub.json<Scan>().id);

    const audit = (await admin.get("/api/v1/audit?limit=200")).json<{
      items: { action: string; username: string | null }[];
    }>().items;
    const actions = audit.map((a) => a.action);
    expect(actions).toEqual(
      expect.arrayContaining([
        "discovery.scan",
        "discovery.scan.finish",
        "inventory.import",
        "settings.update",
        "access.denied",
      ]),
    );
  });
});
