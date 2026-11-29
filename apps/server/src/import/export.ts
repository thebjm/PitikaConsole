import { CSV_COLUMNS, portableOptions } from "@pitikaconsole/shared";
import type { Credential, Device, Group } from "@pitikaconsole/shared";
import { toCsv } from "./csv.js";

/** Group name as the importer reads it back: nested groups are written "Parent / Child". */
function groupPaths(groups: Group[]): Map<string, string> {
  const byId = new Map(groups.map((g) => [g.id, g]));
  const paths = new Map<string, string>();
  for (const group of groups) {
    const names: string[] = [];
    let cursor: Group | undefined = group;
    for (let depth = 0; cursor !== undefined && depth < 16; depth += 1) {
      names.unshift(cursor.name);
      cursor = cursor.parentId === null ? undefined : byId.get(cursor.parentId);
    }
    paths.set(group.id, names.join(" / ").slice(0, 64));
  }
  return paths;
}

/**
 * The inventory as CSV in the importer's own columns (round-trips through Import → CSV). No
 * secrets: the username column is the credential's username (metadata), never a password; the
 * recording flag and references to other saved objects are dropped.
 */
export function inventoryCsv(
  groups: Group[],
  devices: Device[],
  credentials: Credential[],
): string {
  const paths = groupPaths(groups);
  const usernames = new Map(credentials.map((c) => [c.id, c.username]));
  const rows: (string | number | boolean | null)[][] = [[...CSV_COLUMNS]];
  for (const device of devices) {
    const base = [
      device.name,
      device.host,
      device.groupId === null ? "" : (paths.get(device.groupId) ?? ""),
      device.osType,
      device.tags.join(";"),
      device.favorite,
      device.notes ?? "",
    ];
    if (device.connections.length === 0) {
      rows.push([...base, "", "", "", ""]);
      continue;
    }
    for (const connection of device.connections) {
      const options = portableOptions(connection.protocol, connection.options);
      rows.push([
        ...base,
        connection.protocol,
        connection.port,
        connection.credentialId === null ? "" : (usernames.get(connection.credentialId) ?? ""),
        Object.keys(options).length === 0 ? "" : JSON.stringify(options),
      ]);
    }
  }
  return toCsv(rows);
}
