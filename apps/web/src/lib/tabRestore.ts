import { MAX_LAYOUT_BYTES } from "@pitikaconsole/shared";
import type { SavedLayout } from "@pitikaconsole/shared";
import type { PanelKind } from "../stores/workspace";

/**
 * Tab restore (Phase 6). The dockview layout is saved per user after every change and loaded
 * again after a reload or the next sign-in. Rules:
 *
 * - Pages (Devices, Audit log, Edit · device…) come back as they were.
 * - Tabs that open a connection to a device (SSH, RDP/VNC/Telnet, web, services) come back as
 *   "click to reconnect" placeholders: nothing connects to a device without a click.
 * - SFTP browsers belong to a live SSH session and are dropped.
 * - Only a few known, non-secret params are kept (ids, labels); never tokens or session ids.
 */

export const RESTORE_COMPONENT = "restore";
const RESTORE_PREFIX = "restore:";

/** Pages restored as they were. */
const PAGE_PANELS = new Set<string>([
  "welcome",
  "server",
  "devices",
  "credentials",
  "myCredentials",
  "users",
  "access",
  "audit",
  "security",
  "sessions",
  "settings",
  "directory",
  "certificate",
  "alerts",
  "device",
  "discovery",
  "vulnscan",
  // Scan results only read saved findings, so they come back as they were.
  "vulnscanResult",
  "import",
  "recordings",
  // A replay only reads a saved file (no connection to a device), so it comes back as it was.
  "recording",
]);

/** Panels that connect to a device; restored as placeholders. */
const SESSION_PANELS = new Set<string>(["terminal", "remote", "web", "services"]);

/** The only params kept per panel kind; anything else (live session ids...) is dropped. */
const PARAM_KEYS: Record<string, readonly string[]> = {
  device: ["deviceId"],
  recording: ["recordingId", "label"],
  vulnscanResult: ["scanId", "label"],
  terminal: ["connectionId", "label", "engine", "protocol"],
  remote: ["connectionId", "protocol", "label"],
  web: ["connectionId", "label"],
  services: ["connectionId", "kind", "label"],
};

export interface RestoreOriginal {
  component: PanelKind;
  title: string;
  params: Record<string, string>;
}

export interface RestorePanelParams {
  original: RestoreOriginal;
}

interface PanelState {
  id: string;
  contentComponent?: string;
  title?: string;
  params?: Record<string, unknown>;
  [key: string]: unknown;
}

interface GridNode {
  type: "branch" | "leaf";
  data: unknown;
  size?: number;
  [key: string]: unknown;
}

interface GroupState {
  views: string[];
  activeView?: string;
  id: string;
  [key: string]: unknown;
}

function pickParams(component: string, params: unknown): Record<string, string> {
  const keys = PARAM_KEYS[component] ?? [];
  const source = (params ?? {}) as Record<string, unknown>;
  const result: Record<string, string> = {};
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string" && value.length <= 300) result[key] = value;
  }
  return result;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** One saved panel → kept as is, turned into a placeholder, or dropped (null). */
function convertPanel(panel: PanelState): PanelState | null {
  const component = panel.contentComponent ?? "";
  const title = typeof panel.title === "string" ? panel.title.slice(0, 200) : "";
  if (component === RESTORE_COMPONENT) {
    const original = isRecord(panel.params) ? panel.params.original : undefined;
    if (!isRecord(original) || typeof original.component !== "string") return null;
    if (!SESSION_PANELS.has(original.component)) return null;
    const restored: RestoreOriginal = {
      component: original.component as PanelKind,
      title: typeof original.title === "string" ? original.title.slice(0, 200) : title,
      params: pickParams(original.component, original.params),
    };
    return {
      id: panel.id.startsWith(RESTORE_PREFIX) ? panel.id : `${RESTORE_PREFIX}${panel.id}`,
      contentComponent: RESTORE_COMPONENT,
      title,
      params: { original: restored },
    };
  }
  if (PAGE_PANELS.has(component)) {
    const params = pickParams(component, panel.params);
    return {
      id: panel.id,
      contentComponent: component,
      title,
      ...(Object.keys(params).length > 0 ? { params } : {}),
    };
  }
  if (SESSION_PANELS.has(component)) {
    const original: RestoreOriginal = {
      component: component as PanelKind,
      title,
      params: pickParams(component, panel.params),
    };
    if (original.params.connectionId === undefined) return null;
    return {
      id: `${RESTORE_PREFIX}${panel.id}`,
      contentComponent: RESTORE_COMPONENT,
      title,
      params: { original },
    };
  }
  return null; // sftp (live session only) and anything unknown
}

/** Rewrite the grid for renamed/removed panels; returns null when a node ends up empty. */
function rewriteNode(node: GridNode, ids: Map<string, string | null>): GridNode | null {
  if (node.type === "leaf") {
    if (!isRecord(node.data)) return null;
    const group = node.data as unknown as GroupState;
    if (!Array.isArray(group.views)) return null;
    const views = group.views
      .map((id) => (ids.has(id) ? ids.get(id) : null))
      .filter((id): id is string => typeof id === "string");
    if (views.length === 0) return null;
    const active =
      group.activeView !== undefined ? (ids.get(group.activeView) ?? undefined) : undefined;
    const data: GroupState = { ...group, views };
    delete data.tabGroups; // tab-group chips refer to panel ids; not worth remapping
    const fallback = views[0];
    if (active !== undefined && views.includes(active)) data.activeView = active;
    else if (fallback !== undefined) data.activeView = fallback;
    return { ...node, data };
  }
  if (!Array.isArray(node.data)) return null;
  const children = (node.data as GridNode[])
    .map((child) => rewriteNode(child, ids))
    .filter((child): child is GridNode => child !== null);
  if (children.length === 0) return null;
  return { ...node, data: children };
}

/**
 * Turn dockview's toJSON() into a layout that is safe to store: placeholders for connections,
 * no session-bound tabs, no floating/popout windows, known params only. Null when nothing is
 * left to restore or the result is too large.
 */
export function sanitizeLayout(serialized: unknown, savedAt: string): SavedLayout | null {
  if (!isRecord(serialized) || !isRecord(serialized.panels) || !isRecord(serialized.grid)) {
    return null;
  }
  const ids = new Map<string, string | null>();
  const panels: Record<string, PanelState> = {};
  for (const [id, raw] of Object.entries(serialized.panels)) {
    if (!isRecord(raw)) continue;
    const converted = convertPanel({ ...(raw as PanelState), id });
    ids.set(id, converted?.id ?? null);
    if (converted) panels[converted.id] = converted;
  }
  if (Object.keys(panels).length === 0) return null;
  const grid = serialized.grid;
  if (!isRecord(grid.root)) return null;
  const root = rewriteNode(grid.root as unknown as GridNode, ids);
  if (root === null) return null;
  const dockview: Record<string, unknown> = {
    grid: { ...grid, root },
    panels,
  };
  // Keep the active group only if it still exists.
  if (
    typeof serialized.activeGroup === "string" &&
    JSON.stringify(root).includes(serialized.activeGroup)
  ) {
    dockview.activeGroup = serialized.activeGroup;
  }
  const layout: SavedLayout = { version: 1, savedAt, dockview };
  if (JSON.stringify(layout).length > MAX_LAYOUT_BYTES) return null;
  return layout;
}

function collectLeaves(node: GridNode, out: GroupState[]): void {
  if (node.type === "leaf") out.push(node.data as GroupState);
  else for (const child of node.data as GridNode[]) collectLeaves(child, out);
}

/** All tabs in one group (phone layout: no splits on a narrow screen). */
function singleGroup(dockview: Record<string, unknown>): Record<string, unknown> {
  const grid = dockview.grid as { root: GridNode; [key: string]: unknown };
  const leaves: GroupState[] = [];
  collectLeaves(grid.root, leaves);
  const first = leaves[0];
  if (leaves.length <= 1 || first === undefined) return dockview;
  const active = leaves.find((leaf) => leaf.id === dockview.activeGroup) ?? first;
  const group: GroupState = {
    ...first,
    views: leaves.flatMap((leaf) => leaf.views),
    ...(active.activeView !== undefined ? { activeView: active.activeView } : {}),
  };
  return {
    ...dockview,
    grid: {
      ...grid,
      root: { type: "branch", data: [{ type: "leaf", data: group, size: 1000 }], size: 1000 },
    },
    activeGroup: group.id,
  };
}

/**
 * Layout ready for dockview's fromJSON(); runs the same rules again (old or edited copies).
 * `phone` merges every split into one tab strip.
 */
export function layoutForRestore(
  saved: SavedLayout | null,
  options: { phone?: boolean } = {},
): Record<string, unknown> | null {
  if (saved === null) return null;
  const dockview = sanitizeLayout(saved.dockview, saved.savedAt)?.dockview ?? null;
  if (dockview === null) return null;
  return options.phone ? singleGroup(dockview) : dockview;
}
