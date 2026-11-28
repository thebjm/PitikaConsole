import type { Device, Group } from "@pitikaconsole/shared";

/** "Lab / Rack 1" style labels for nested groups, sorted by path. */
export function groupPaths(groups: Group[]): { id: string; path: string }[] {
  const byId = new Map(groups.map((group) => [group.id, group]));
  const pathOf = (group: Group, seen = new Set<string>()): string => {
    const parent = group.parentId ? byId.get(group.parentId) : undefined;
    if (!parent || seen.has(parent.id)) return group.name;
    seen.add(group.id);
    return `${pathOf(parent, seen)} / ${group.name}`;
  };
  return groups
    .map((group) => ({ id: group.id, path: pathOf(group) }))
    .sort((a, b) => a.path.localeCompare(b.path));
}

/** Label used for an SSH connection in tab titles and the jump host picker. */
export function connectionLabel(device: Device, connection: Device["connections"][number]): string {
  return `${device.name} (${device.host}:${String(connection.port)})`;
}
