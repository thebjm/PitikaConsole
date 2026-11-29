import { z } from "zod";
import { IdSchema, OsTypeSchema, TimestampSchema } from "./domain.js";
import type { ConnectionInput, OsType } from "./domain.js";

// ───────────────────────────── Discovery scan (Phase 6) ─────────────────────────────
//
// The server scans with plain TCP connects (no ICMP, no raw sockets, no root). IPv4 only: an
// IPv6 /64 cannot be swept, and IPv6 neighbours are better found through the router.

/** Ports checked when the request does not choose its own. */
export const DISCOVERY_DEFAULT_PORTS = [
  22, 23, 80, 443, 445, 3389, 5900, 5985, 5986, 8080, 8443, 2375, 2376, 9090,
] as const;

/** Short labels for the results table. */
export const DISCOVERY_PORT_LABELS: Record<number, string> = {
  22: "SSH",
  23: "Telnet",
  80: "HTTP",
  443: "HTTPS",
  445: "SMB",
  3389: "RDP",
  5900: "VNC",
  5985: "WinRM",
  5986: "WinRM (TLS)",
  8080: "HTTP alt",
  8443: "HTTPS alt",
  2375: "Docker",
  2376: "Docker (TLS)",
  9090: "Web (Cockpit)",
};

/** Hard upper bound of addresses in one scan (a /22). The server may set a lower one. */
export const DISCOVERY_MAX_HOSTS = 1024;
export const DISCOVERY_MAX_PORTS = 32;

const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

export function ipv4ToInt(ip: string): number | null {
  if (!IPV4.test(ip)) return null;
  return ip.split(".").reduce((acc, part) => acc * 256 + Number(part), 0);
}

export function intToIpv4(value: number): string {
  return [24, 16, 8, 0].map((shift) => String(Math.floor(value / 2 ** shift) % 256)).join(".");
}

/** Private, link-local, CGNAT and loopback IPv4 blocks: the only ones scanned by default. */
export const PRIVATE_IPV4_BLOCKS: readonly (readonly [string, number, string])[] = [
  ["10.0.0.0", 8, "RFC 1918"],
  ["172.16.0.0", 12, "RFC 1918"],
  ["192.168.0.0", 16, "RFC 1918"],
  ["100.64.0.0", 10, "CGNAT (RFC 6598)"],
  ["169.254.0.0", 16, "link-local"],
  ["127.0.0.0", 8, "loopback"],
];

function inBlock(value: number, base: string, prefix: number): boolean {
  const start = ipv4ToInt(base) ?? 0;
  const size = 2 ** (32 - prefix);
  return value >= start && value < start + size;
}

export function isPrivateIpv4(value: number): boolean {
  return PRIVATE_IPV4_BLOCKS.some(([base, prefix]) => inBlock(value, base, prefix));
}

export interface ScanRange {
  /** First and last address (inclusive), as 32-bit integers. */
  start: number;
  end: number;
  count: number;
  /** Normalized text, e.g. "192.168.1.0/24" or "192.168.1.10-192.168.1.20". */
  label: string;
}

export type ParseRangeResult =
  | { ok: true; range: ScanRange }
  | { ok: false; error: string; code: "invalid" | "too_large" | "public" };

/**
 * Parse a scan target: a CIDR ("192.168.1.0/24"), a range ("192.168.1.10-192.168.1.40" or
 * "192.168.1.10-40") or one address. For CIDRs of /30 and wider the network and
 * broadcast addresses are skipped. Public addresses are refused unless `allowPublic`.
 */
export function parseScanTarget(
  input: string,
  options: { maxHosts?: number; allowPublic?: boolean } = {},
): ParseRangeResult {
  const maxHosts = Math.min(options.maxHosts ?? DISCOVERY_MAX_HOSTS, DISCOVERY_MAX_HOSTS);
  const text = input.trim();
  let start: number;
  let end: number;
  let label: string;
  const cidr = /^([\d.]+)\/(\d{1,2})$/.exec(text);
  const dash = /^([\d.]+)\s*-\s*([\d.]+)$/.exec(text);
  if (cidr) {
    const base = ipv4ToInt(cidr[1] ?? "");
    const prefix = Number(cidr[2]);
    if (base === null || prefix > 32) {
      return { ok: false, code: "invalid", error: "Enter a valid IPv4 CIDR, e.g. 192.168.1.0/24" };
    }
    const size = 2 ** (32 - prefix);
    const network = Math.floor(base / size) * size;
    start = network;
    end = network + size - 1;
    if (size >= 4) {
      start += 1;
      end -= 1;
    }
    label = `${intToIpv4(network)}/${String(prefix)}`;
  } else if (dash) {
    const first = ipv4ToInt(dash[1] ?? "");
    const lastText = dash[2] ?? "";
    let last: number | null;
    if (/^\d{1,3}$/.test(lastText) && first !== null) {
      const octet = Number(lastText);
      last = octet > 255 ? null : Math.floor(first / 256) * 256 + octet;
    } else {
      last = ipv4ToInt(lastText);
    }
    if (first === null || last === null || last < first) {
      return {
        ok: false,
        code: "invalid",
        error: "Enter a range like 192.168.1.10-192.168.1.40 (or 192.168.1.10-40)",
      };
    }
    start = first;
    end = last;
    label = `${intToIpv4(start)}-${intToIpv4(end)}`;
  } else {
    const single = ipv4ToInt(text);
    if (single === null) {
      return {
        ok: false,
        code: "invalid",
        error: "Enter an IPv4 CIDR (192.168.1.0/24), a range (192.168.1.10-40) or one address",
      };
    }
    start = single;
    end = single;
    label = text;
  }
  const count = end - start + 1;
  if (count > maxHosts) {
    return {
      ok: false,
      code: "too_large",
      error: `That is ${String(count)} addresses; one scan covers at most ${String(maxHosts)} (a /22). Split it up.`,
    };
  }
  if (
    !options.allowPublic &&
    (!isPrivateIpv4(start) || !isPrivateIpv4(end) || !sameBlock(start, end))
  ) {
    return {
      ok: false,
      code: "public",
      error:
        "Only private ranges can be scanned (10/8, 172.16/12, 192.168/16, 100.64/10, 169.254/16, 127/8). An admin can allow public ranges in Settings.",
    };
  }
  return { ok: true, range: { start, end, count, label } };
}

/** Both ends inside the same private block, so a range cannot straddle into public space. */
function sameBlock(start: number, end: number): boolean {
  return PRIVATE_IPV4_BLOCKS.some(
    ([base, prefix]) => inBlock(start, base, prefix) && inBlock(end, base, prefix),
  );
}

export const StartScanRequestSchema = z.object({
  target: z.string().trim().min(1).max(64),
  ports: z
    .array(z.number().int().min(1).max(65535))
    .min(1)
    .max(DISCOVERY_MAX_PORTS)
    .transform((ports) => [...new Set(ports)].sort((a, b) => a - b))
    .optional(),
  reverseDns: z.boolean().default(true),
  /** SSH banner and HTTP(S) title / Server header of hosts that answered. */
  hints: z.boolean().default(true),
});
export type StartScanRequest = z.input<typeof StartScanRequestSchema>;

export const ScanHostSchema = z.object({
  ip: z.string(),
  hostname: z.string().nullable(),
  openPorts: z.array(z.number().int()),
  /** Answered on at least one port (open, or actively refused). */
  alive: z.boolean(),
  sshBanner: z.string().nullable(),
  httpTitle: z.string().nullable(),
  httpServer: z.string().nullable(),
  /** "https" when the HTTP hint came over TLS. */
  httpScheme: z.enum(["http", "https"]).nullable(),
  httpPort: z.number().int().nullable(),
  osGuess: OsTypeSchema.nullable(),
  /** Inventory devices whose host is this address or its reverse-DNS name. */
  existingDevices: z.array(z.object({ id: IdSchema, name: z.string() })),
});
export type ScanHost = z.infer<typeof ScanHostSchema>;

export const ScanStateSchema = z.enum(["running", "done", "cancelled", "failed"]);
export type ScanState = z.infer<typeof ScanStateSchema>;

export const ScanSchema = z.object({
  id: IdSchema,
  target: z.string(),
  ports: z.array(z.number().int()),
  state: ScanStateSchema,
  /** "ports": TCP checks; "details": reverse DNS and banners of hosts that answered. */
  phase: z.enum(["ports", "details", "done"]),
  total: z.number().int(),
  scanned: z.number().int(),
  userId: IdSchema,
  username: z.string(),
  startedAt: TimestampSchema,
  finishedAt: TimestampSchema.nullable(),
  error: z.string().nullable(),
  /** Hosts that answered, sorted by address. */
  hosts: z.array(ScanHostSchema),
});
export type Scan = z.infer<typeof ScanSchema>;

export const ScanListSchema = z.object({ items: z.array(ScanSchema.omit({ hosts: true })) });
export type ScanSummary = z.infer<typeof ScanListSchema>["items"][number];

/**
 * Connections to suggest for a discovered host, from its open ports. Web prefers HTTPS; plain
 * HTTP is offered only when no HTTPS port answered. The start page is always "/".
 */
export function suggestConnections(
  host: Pick<ScanHost, "openPorts" | "httpScheme" | "httpPort">,
): ConnectionInput[] {
  const open = new Set(host.openPorts);
  const result: ConnectionInput[] = [];
  if (open.has(22)) result.push({ protocol: "ssh", port: 22 });
  if (open.has(3389)) result.push({ protocol: "rdp", port: 3389 });
  if (open.has(5900)) result.push({ protocol: "vnc", port: 5900 });
  const https = [443, 8443].find((port) => open.has(port));
  const http = [80, 8080, 9090].find((port) => open.has(port));
  if (https !== undefined) {
    result.push({
      protocol: "web",
      port: https,
      options: { scheme: "https", startPage: "/", ignoreCert: true },
    });
  } else if (open.has(9090)) {
    // Cockpit serves HTTPS on 9090 by default.
    result.push({
      protocol: "web",
      port: 9090,
      options: { scheme: "https", startPage: "/", ignoreCert: true },
    });
  } else if (http !== undefined) {
    result.push({ protocol: "web", port: http, options: { scheme: "http", startPage: "/" } });
  }
  if (open.has(23)) result.push({ protocol: "telnet", port: 23 });
  return result;
}

/** A best guess from banners and ports; null when nothing points anywhere. */
export function guessOs(input: {
  openPorts: number[];
  sshBanner: string | null;
  httpServer: string | null;
}): OsType | null {
  const banner = `${input.sshBanner ?? ""} ${input.httpServer ?? ""}`.toLowerCase();
  if (/windows|microsoft/.test(banner)) return "windows";
  if (/ubuntu|debian|raspbian|fedora|centos|red ?hat|rocky|alma|suse|alpine|linux/.test(banner)) {
    return "linux";
  }
  if (/freebsd|openbsd|netbsd/.test(banner)) return "bsd";
  if (/cisco|mikrotik|routeros|juniper|dropbear|ubnt|edgeos/.test(banner)) return "network";
  const open = new Set(input.openPorts);
  if (open.has(3389) || open.has(5985) || open.has(5986) || open.has(445)) return "windows";
  if (open.has(22)) return "linux";
  if (open.has(23)) return "network";
  return null;
}
