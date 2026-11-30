import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { ipv4ToInt, isPrivateIpv4 } from "@pitikaconsole/shared";
import type { Device, VulnScanTarget, VulnTargetInput } from "@pitikaconsole/shared";
import { badRequest } from "../lib/errors.js";

export type HostResolver = (host: string) => Promise<string[]>;

/** IPv4 addresses of a host name (the engine is given addresses, never names). */
export const defaultResolver: HostResolver = async (host) => {
  const results = await lookup(host, { all: true, family: 4 });
  return [...new Set(results.map((r) => r.address))];
};

export interface ResolveTargetsDeps {
  /** The device, if it exists and the caller may access it (otherwise throws 404). */
  device: (deviceId: string) => Device;
  resolve: HostResolver;
  allowPublic: boolean;
}

const PUBLIC_REFUSED =
  "Only private addresses can be scanned (10/8, 172.16/12, 192.168/16, 100.64/10, 169.254/16, 127/8). An admin can allow public ranges in Settings.";

function checkAddress(address: string, label: string, allowPublic: boolean): void {
  const value = ipv4ToInt(address);
  if (value === null) throw badRequest(`${label}: not an IPv4 address`, "vuln_target_invalid");
  if (!allowPublic && !isPrivateIpv4(value)) {
    throw badRequest(`${label} (${address}): ${PUBLIC_REFUSED}`, "vuln_target_public");
  }
  if (value === 0 || value >= 0xe0000000) {
    throw badRequest(`${label}: ${address} cannot be scanned`, "vuln_target_invalid");
  }
}

/**
 * Turn the request's targets into validated IPv4 addresses with ports. A device's host name is
 * resolved here (IPv4 only); every address it resolves to must pass the private-range rule, and
 * the first one is scanned. Duplicates are merged.
 */
export async function resolveTargets(
  inputs: VulnTargetInput[],
  deps: ResolveTargetsDeps,
): Promise<VulnScanTarget[]> {
  const merged = new Map<string, VulnScanTarget>();
  for (const input of inputs) {
    let target: VulnScanTarget;
    if (input.kind === "device") {
      const device = deps.device(input.deviceId);
      const ports = device.connections
        .map((c) => c.port)
        .filter((p) => Number.isInteger(p) && p >= 1 && p <= 65535);
      let addresses: string[];
      if (isIP(device.host) === 4) {
        addresses = [device.host];
      } else if (isIP(device.host) === 6) {
        throw badRequest(
          `${device.name}: IPv6 addresses are not supported for vulnerability scans`,
          "vuln_target_invalid",
        );
      } else {
        try {
          addresses = await deps.resolve(device.host);
        } catch {
          addresses = [];
        }
        if (addresses.length === 0) {
          throw badRequest(
            `${device.name}: ${device.host} does not resolve to an IPv4 address`,
            "vuln_target_unresolved",
          );
        }
      }
      for (const address of addresses) checkAddress(address, device.name, deps.allowPublic);
      target = {
        label: device.name,
        deviceId: device.id,
        address: addresses[0] ?? "",
        ports: [...new Set(ports)].sort((a, b) => a - b),
      };
    } else {
      checkAddress(input.host, input.host, deps.allowPublic);
      target = {
        label: input.host,
        deviceId: null,
        address: input.host,
        ports: [...new Set(input.ports ?? [])].sort((a, b) => a - b),
      };
    }
    const existing = merged.get(target.address);
    if (existing === undefined) {
      merged.set(target.address, target);
    } else {
      existing.ports = [...new Set([...existing.ports, ...target.ports])].sort((a, b) => a - b);
      if (existing.deviceId === null && target.deviceId !== null) {
        existing.deviceId = target.deviceId;
        existing.label = target.label;
      }
    }
  }
  return [...merged.values()];
}

/**
 * Lines of the engine's target file: the bare address (network checks use their own default
 * ports, and the engine probes it for HTTP/HTTPS) plus address:port for every known port.
 */
export function targetLines(targets: VulnScanTarget[]): string[] {
  const lines: string[] = [];
  for (const target of targets) {
    lines.push(target.address);
    for (const port of target.ports) lines.push(`${target.address}:${String(port)}`);
  }
  return [...new Set(lines)];
}
