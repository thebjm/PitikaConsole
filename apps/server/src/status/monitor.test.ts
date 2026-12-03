import { describe, expect, it } from "vitest";
import type { DeviceStatus } from "@pitikaconsole/shared";
import { StatusMonitor, alertMessage } from "./monitor.js";
import type { AlertEvent, MonitorTarget, Probe } from "./monitor.js";

const DEV = "0190a0a0-0000-7000-8000-000000000001";
const SSH = "0190a0a0-0000-7000-8000-0000000000a1";
const RDP = "0190a0a0-0000-7000-8000-0000000000a2";
const WEB = "0190a0a0-0000-7000-8000-0000000000a3";

const msg = (event: AlertEvent | undefined): string =>
  event === undefined ? "(none)" : alertMessage(event);

function target(): MonitorTarget {
  return {
    deviceId: DEV,
    name: "testPC",
    services: [
      { connectionId: SSH, protocol: "ssh", host: "10.0.0.5", port: 22, label: "SSH" },
      { connectionId: RDP, protocol: "rdp", host: "10.0.0.5", port: 3389, label: "RDP" },
      // Same host:port as SSH on purpose: probed once.
      { connectionId: WEB, protocol: "web", host: "10.0.0.5", port: 22, label: "HTTPS" },
    ],
  };
}

function setup(confirmChecks = 2) {
  const up = new Map<string, boolean>([
    ["10.0.0.5:22", true],
    ["10.0.0.5:3389", true],
  ]);
  const probes: string[] = [];
  const probe: Probe = (host, port) => {
    probes.push(`${host}:${String(port)}`);
    return Promise.resolve({
      online: up.get(`${host}:${String(port)}`) ?? false,
      latencyMs: up.get(`${host}:${String(port)}`) ? 4 : null,
    });
  };
  const changes: DeviceStatus[] = [];
  const alerts: AlertEvent[][] = [];
  const ignored = new Set<string>();
  const monitor = new StatusMonitor({
    listTargets: () => [target()],
    onChange: (s) => changes.push(s),
    onAlerts: (e) => alerts.push(e),
    isIgnored: (deviceId, connectionId) => ignored.has(connectionId ?? deviceId),
    intervalMs: 0,
    confirmChecks,
    probe,
  });
  return { monitor, up, probes, changes, alerts, ignored };
}

describe("StatusMonitor per service", () => {
  it("checks every connection, probing each host:port once, and reports per-service dots", async () => {
    const { monitor, probes, changes } = setup();
    await monitor.checkAll();
    expect(probes.sort()).toEqual(["10.0.0.5:22", "10.0.0.5:3389"]);
    const status = monitor.get(DEV);
    expect(status.status).toBe("online");
    expect(status.services.map((s) => [s.label, s.status])).toEqual([
      ["SSH", "online"],
      ["RDP", "online"],
      ["HTTPS", "online"],
    ]);
    expect(changes).toHaveLength(1);
  });

  it("is degraded (amber) when only some services answer, offline when none do", async () => {
    const { monitor, up } = setup();
    up.set("10.0.0.5:3389", false);
    await monitor.checkAll();
    expect(monitor.get(DEV).status).toBe("degraded");
    up.set("10.0.0.5:22", false);
    await monitor.checkAll();
    expect(monitor.get(DEV).status).toBe("offline");
  });

  it("never alerts for the first result (start-up baseline), even when things are down", async () => {
    const { monitor, up, alerts } = setup();
    up.set("10.0.0.5:3389", false);
    await monitor.checkAll();
    await monitor.checkAll();
    await monitor.checkAll();
    expect(alerts).toEqual([]);
  });

  it("alerts a service only after two failed checks in a row (a blip raises nothing)", async () => {
    const { monitor, up, alerts } = setup();
    await monitor.checkAll(); // baseline: all up
    up.set("10.0.0.5:3389", false);
    await monitor.checkAll(); // first failure
    expect(alerts).toEqual([]);
    up.set("10.0.0.5:3389", true);
    await monitor.checkAll(); // blip over
    up.set("10.0.0.5:3389", false);
    await monitor.checkAll();
    expect(alerts).toEqual([]);
    await monitor.checkAll(); // second failure in a row
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toEqual([
      {
        kind: "down",
        deviceId: DEV,
        deviceName: "testPC",
        connectionId: RDP,
        serviceLabel: "RDP",
        services: [],
      },
    ]);
    expect(msg(alerts[0]?.[0])).toBe("testPC · RDP is down");
    up.set("10.0.0.5:3389", true);
    await monitor.checkAll();
    await monitor.checkAll();
    expect(alerts[1]?.[0]).toMatchObject({ kind: "up", connectionId: RDP });
    expect(msg(alerts[1]?.[0])).toBe("testPC · RDP is back up");
  });

  it("raises one whole-device alert when every service goes down together", async () => {
    const { monitor, up, alerts } = setup();
    await monitor.checkAll();
    up.set("10.0.0.5:22", false);
    up.set("10.0.0.5:3389", false);
    await monitor.checkAll();
    await monitor.checkAll();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toHaveLength(1);
    expect(alerts[0]?.[0]).toMatchObject({ kind: "down", connectionId: null });
    expect(msg(alerts[0]?.[0])).toBe("testPC is down");
    // Back, but RDP still down.
    up.set("10.0.0.5:22", true);
    await monitor.checkAll();
    await monitor.checkAll();
    expect(alerts[1]).toHaveLength(1);
    expect(msg(alerts[1]?.[0])).toBe("testPC is back up (RDP still down)");
  });

  it("sends dots on visible changes only and flags ignored services", async () => {
    const { monitor, up, changes, ignored } = setup();
    await monitor.checkAll();
    await monitor.checkAll();
    expect(changes).toHaveLength(1); // latency / time do not count
    up.set("10.0.0.5:3389", false);
    await monitor.checkAll();
    expect(changes).toHaveLength(2);
    expect(changes[1]?.status).toBe("degraded");
    ignored.add(RDP);
    monitor.refresh(DEV);
    expect(changes.at(-1)?.services.find((s) => s.connectionId === RDP)?.alertsIgnored).toBe(true);
    expect(changes.at(-1)?.alertsIgnored).toBe(false);
  });

  it("checkNow updates the dots without raising alerts", async () => {
    const { monitor, up, alerts } = setup(1);
    await monitor.checkAll();
    up.set("10.0.0.5:22", false);
    const now = await monitor.checkNow(DEV);
    expect(now.status).toBe("degraded");
    expect(alerts).toEqual([]);
  });
});
