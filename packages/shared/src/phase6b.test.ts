import { describe, expect, it } from "vitest";
import {
  DEFAULT_APP_SETTINGS,
  capIdle,
  guessOs,
  importIdentity,
  intToIpv4,
  ipv4ToInt,
  isPrivateIpv4,
  normalizeAppSettings,
  parseAsciicast,
  parseResize,
  parseScanTarget,
  portableOptions,
  StartScanRequestSchema,
  suggestConnections,
  UpdateAppSettingsRequestSchema,
} from "./index.js";

describe("parseScanTarget", () => {
  it("accepts a CIDR and skips the network and broadcast addresses", () => {
    const result = parseScanTarget("192.168.1.0/24");
    expect(result).toEqual({
      ok: true,
      range: {
        start: ipv4ToInt("192.168.1.1"),
        end: ipv4ToInt("192.168.1.254"),
        count: 254,
        label: "192.168.1.0/24",
      },
    });
  });

  it("normalizes a CIDR with host bits set", () => {
    const result = parseScanTarget("10.1.2.3/30");
    expect(result.ok && result.range.label).toBe("10.1.2.0/30");
    expect(result.ok && result.range.count).toBe(2);
  });

  it("accepts ranges, short ranges and single addresses", () => {
    const full = parseScanTarget("192.168.1.10-192.168.1.40");
    expect(full.ok && full.range.count).toBe(31);
    const short = parseScanTarget("192.168.1.10 - 40");
    expect(short.ok && short.range.label).toBe("192.168.1.10-192.168.1.40");
    const one = parseScanTarget("172.16.0.5");
    expect(one.ok && one.range.count).toBe(1);
  });

  it("rejects malformed input", () => {
    for (const bad of [
      "",
      "nope",
      "192.168.1.0/33",
      "192.168.1.300",
      "192.168.1.40-10",
      "1.2.3.4-999",
      "::1",
    ]) {
      const result = parseScanTarget(bad);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("invalid");
    }
  });

  it("caps the size at a /22 (1024) and honours a lower server limit", () => {
    expect(parseScanTarget("10.0.0.0/22").ok).toBe(true);
    const big = parseScanTarget("10.0.0.0/21");
    expect(big.ok).toBe(false);
    if (!big.ok) expect(big.code).toBe("too_large");
    expect(parseScanTarget("10.0.0.0/16", { allowPublic: true }).ok).toBe(false);
    const lowered = parseScanTarget("10.0.0.0/24", { maxHosts: 100 });
    expect(lowered.ok).toBe(false);
    // A server setting can never raise the hard cap.
    expect(parseScanTarget("10.0.0.0/21", { maxHosts: 99999 }).ok).toBe(false);
  });

  it("allows only private ranges unless public ranges are enabled", () => {
    for (const ok of [
      "10.9.0.0/24",
      "172.31.255.0/24",
      "192.168.0.1",
      "100.64.1.0/24",
      "169.254.1.0/24",
      "127.0.0.1",
    ]) {
      expect(parseScanTarget(ok).ok).toBe(true);
    }
    for (const bad of ["8.8.8.0/24", "172.32.0.0/24", "192.169.0.1", "100.128.0.1"]) {
      const result = parseScanTarget(bad);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("public");
      expect(parseScanTarget(bad, { allowPublic: true }).ok).toBe(true);
    }
  });

  it("rejects a range that straddles from private into public space", () => {
    const result = parseScanTarget("172.31.255.200-172.32.0.20");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("public");
  });

  it("round-trips addresses", () => {
    expect(intToIpv4(ipv4ToInt("192.168.1.129") ?? 0)).toBe("192.168.1.129");
    expect(isPrivateIpv4(ipv4ToInt("8.8.8.8") ?? 0)).toBe(false);
  });
});

describe("StartScanRequestSchema", () => {
  it("dedupes and sorts ports and defaults the options on", () => {
    expect(StartScanRequestSchema.parse({ target: "10.0.0.1", ports: [443, 22, 443] })).toEqual({
      target: "10.0.0.1",
      ports: [22, 443],
      reverseDns: true,
      hints: true,
    });
    expect(StartScanRequestSchema.safeParse({ target: "10.0.0.1", ports: [0] }).success).toBe(
      false,
    );
  });
});

describe("suggestConnections / guessOs", () => {
  it("suggests one connection per service, preferring HTTPS with start page /", () => {
    expect(
      suggestConnections({
        openPorts: [22, 80, 443, 3389, 5900, 23],
        httpScheme: null,
        httpPort: null,
      }),
    ).toEqual([
      { protocol: "ssh", port: 22 },
      { protocol: "rdp", port: 3389 },
      { protocol: "vnc", port: 5900 },
      {
        protocol: "web",
        port: 443,
        options: { scheme: "https", startPage: "/", ignoreCert: true },
      },
      { protocol: "telnet", port: 23 },
    ]);
    expect(suggestConnections({ openPorts: [8080], httpScheme: null, httpPort: null })).toEqual([
      { protocol: "web", port: 8080, options: { scheme: "http", startPage: "/" } },
    ]);
    expect(suggestConnections({ openPorts: [445], httpScheme: null, httpPort: null })).toEqual([]);
  });

  it("guesses the OS from banners first, then ports", () => {
    expect(
      guessOs({
        openPorts: [22],
        sshBanner: "SSH-2.0-OpenSSH_9.6p1 Ubuntu-3ubuntu13",
        httpServer: null,
      }),
    ).toBe("linux");
    expect(
      guessOs({ openPorts: [22], sshBanner: "SSH-2.0-OpenSSH_for_Windows_9.5", httpServer: null }),
    ).toBe("windows");
    expect(guessOs({ openPorts: [80], sshBanner: null, httpServer: "Microsoft-IIS/10.0" })).toBe(
      "windows",
    );
    expect(guessOs({ openPorts: [22], sshBanner: "SSH-2.0-ROSSSH", httpServer: "MikroTik" })).toBe(
      "network",
    );
    expect(guessOs({ openPorts: [3389], sshBanner: null, httpServer: null })).toBe("windows");
    expect(guessOs({ openPorts: [22], sshBanner: null, httpServer: null })).toBe("linux");
    expect(guessOs({ openPorts: [8080], sshBanner: null, httpServer: null })).toBeNull();
  });
});

describe("importIdentity / portableOptions", () => {
  it("matches host + name case-insensitively", () => {
    expect(importIdentity(" Web-01 ", "192.168.1.10")).toBe(
      importIdentity("web-01", "192.168.1.10 "),
    );
    expect(importIdentity("a", "h")).not.toBe(importIdentity("ah", ""));
  });

  it("drops the recording flag and references to saved objects", () => {
    expect(
      portableOptions("ssh", {
        record: true,
        keepaliveSeconds: 30,
        jumpHost: { connectionId: "x" },
      }),
    ).toEqual({
      keepaliveSeconds: 30,
    });
    expect(
      portableOptions("ssh", {
        jumpHost: { host: "bastion", port: 22, username: "u", credentialId: "c" },
      }),
    ).toEqual({ jumpHost: { host: "bastion", port: 22, username: "u" } });
    expect(portableOptions("rdp", { record: true, security: "nla", sshConnectionId: "y" })).toEqual(
      {
        security: "nla",
      },
    );
  });
});

describe("app settings", () => {
  it("fills missing or invalid stored fields with defaults", () => {
    expect(normalizeAppSettings(null)).toEqual(DEFAULT_APP_SETTINGS);
    expect(
      normalizeAppSettings({
        recordings: { mode: "all", retentionDays: -5 },
        discovery: { allowPublicRanges: "yes" },
      }),
    ).toEqual({
      recordings: {
        mode: "all",
        retentionDays: 30,
        storage: { type: "staging" },
        maxRecordingMb: null,
        maxTotalMb: null,
      },
      discovery: { allowPublicRanges: false },
      security: {
        vaultIdleMinutes: null,
        loginPasswordPolicy: "moderate",
        masterPasswordPolicy: "moderate",
      },
      engine: { defaultEngine: "pitika" },
    });
    // Vault auto-lock: whole minutes 0 (never) … 10080, anything else = server default.
    expect(normalizeAppSettings({ security: { vaultIdleMinutes: 0 } }).security).toEqual({
      vaultIdleMinutes: 0,
      loginPasswordPolicy: "moderate",
      masterPasswordPolicy: "moderate",
    });
    expect(normalizeAppSettings({ security: { vaultIdleMinutes: 99999 } }).security).toEqual({
      vaultIdleMinutes: null,
      loginPasswordPolicy: "moderate",
      masterPasswordPolicy: "moderate",
    });
    // A broken stored location falls back to the built-in folder; a valid one is kept.
    expect(
      normalizeAppSettings({
        recordings: { storage: { type: "local", path: "../etc" }, maxRecordingMb: 50 },
      }).recordings,
    ).toMatchObject({ storage: { type: "staging" }, maxRecordingMb: 50 });
    expect(
      normalizeAppSettings({ recordings: { storage: { type: "local", path: "/srv/rec" } } })
        .recordings.storage,
    ).toEqual({ type: "local", path: "/srv/rec" });
    expect(DEFAULT_APP_SETTINGS.recordings.mode).toBe("per-connection");
    expect(DEFAULT_APP_SETTINGS.discovery.allowPublicRanges).toBe(false);
  });

  it("rejects an empty update", () => {
    expect(UpdateAppSettingsRequestSchema.safeParse({}).success).toBe(false);
    expect(
      UpdateAppSettingsRequestSchema.safeParse({ recordings: { retentionDays: 7 } }).success,
    ).toBe(true);
  });
});

describe("asciicast", () => {
  const file = [
    JSON.stringify({ version: 2, width: 80, height: 24, timestamp: 1 }),
    JSON.stringify([0.5, "o", "hello "]),
    JSON.stringify([0.4, "o", "world"]),
    JSON.stringify([1.0, "r", "100x30"]),
    "",
    '[2.0, "o", "trunc',
  ].join("\n");

  it("reads the header and events, keeps time monotonic and skips broken lines", () => {
    const parsed = parseAsciicast(file);
    expect(parsed.header).toMatchObject({ version: 2, width: 80, height: 24 });
    expect(parsed.events.map((e) => e.time)).toEqual([0.5, 0.5, 1.0]);
    expect(parsed.duration).toBe(1);
    expect(parsed.skippedLines).toBe(1);
  });

  it("rejects files without a v2 header", () => {
    expect(() => parseAsciicast("garbage")).toThrow();
    expect(() => parseAsciicast(JSON.stringify({ version: 1, width: 80, height: 24 }))).toThrow();
  });

  it("caps idle gaps and parses resizes", () => {
    const events = capIdle(
      [
        { time: 1, type: "o", data: "a" },
        { time: 61, type: "o", data: "b" },
        { time: 62, type: "o", data: "c" },
      ],
      2,
    );
    expect(events.map((e) => e.time)).toEqual([1, 3, 4]);
    expect(parseResize("120x40")).toEqual({ cols: 120, rows: 40 });
    expect(parseResize("big")).toBeNull();
  });
});
