import { isRemoteProtocol, serviceSources } from "@pitikaconsole/shared";
import type { Device, ThemeMode } from "@pitikaconsole/shared";
import {
  PROTOCOL_LABELS,
  connectPanelRequest,
  connectionBlockReason,
  editPanelRequest,
  servicesPanelRequest,
} from "../../lib/connect";
import { bestScore } from "../../lib/fuzzy";
import type { OpenPanelRequest } from "../../stores/workspace";

export type PaletteGroup = "Recent" | "Open tabs" | "Connect" | "Devices" | "Pages" | "Actions";

export type PaletteAction =
  | { kind: "open"; request: OpenPanelRequest }
  | { kind: "activate"; panelId: string }
  | { kind: "focus"; panelId: string }
  | { kind: "theme"; mode: ThemeMode }
  | { kind: "lock-vault" }
  | { kind: "about" }
  | { kind: "sign-out" };

export interface PaletteItem {
  /** Stable id (kept in the recent list). */
  id: string;
  group: PaletteGroup;
  label: string;
  hint?: string;
  keywords?: string[];
  /** Shown greyed out with this reason; can't be run. */
  disabledReason?: string | null;
  action: PaletteAction;
}

export interface OpenTab {
  id: string;
  title: string;
  component: string;
}

export interface PaletteContext {
  devices: Device[];
  isOperator: boolean;
  isAdmin: boolean;
  /** Shared vault access (given by the superuser): shows the Shared credentials page. */
  sharedVaultAccess?: boolean;
  vaultLocked: boolean | null;
  themeMode: ThemeMode;
  tabs: OpenTab[];
  activeTab: OpenTab | null;
}

/** Sub-tabs that support Focus mode. */
const SESSION_COMPONENTS = new Set(["terminal", "remote", "web"]);

function page(id: string, title: string, label = title, keywords: string[] = []): PaletteItem {
  return {
    id: `page:${id}`,
    group: "Pages",
    label,
    keywords,
    action: {
      kind: "open",
      request: { id, component: id as OpenPanelRequest["component"], title },
    },
  };
}

/**
 * Everything the palette can do for this user, following the same role rules as the menus and
 * the connect chooser (viewers see sessions greyed out with the reason).
 */
export function buildPaletteItems(ctx: PaletteContext): PaletteItem[] {
  const items: PaletteItem[] = [];

  for (const tab of ctx.tabs) {
    items.push({
      id: `tab:${tab.id}`,
      group: "Open tabs",
      label: tab.title,
      hint: tab.id === ctx.activeTab?.id ? "current tab" : "switch to tab",
      action: { kind: "activate", panelId: tab.id },
    });
  }

  for (const device of ctx.devices) {
    for (const connection of device.connections) {
      const request = connectPanelRequest(device, connection);
      const reason = connectionBlockReason(connection, ctx.isOperator);
      const protocol = PROTOCOL_LABELS[connection.protocol];
      items.push({
        id: `connect:${connection.id}`,
        group: "Connect",
        label: `${protocol}: ${device.name}`,
        hint: `${device.host}:${String(connection.port)}`,
        keywords: [
          device.host,
          connection.protocol,
          ...device.tags,
          ...(isRemoteProtocol(connection.protocol) ? ["remote desktop"] : []),
        ],
        disabledReason: reason ?? (request === null ? "Not available" : null),
        action: request
          ? { kind: "open", request }
          : { kind: "open", request: editPanelRequest(device) },
      });
    }
    for (const source of serviceSources(device)) {
      if (source.kind !== "systemd" && source.kind !== "windows") continue;
      items.push({
        id: `services:${source.connectionId}`,
        group: "Connect",
        label: `${source.label}: ${device.name}`,
        hint: device.host,
        keywords: [device.host, "services", ...device.tags],
        // Viewers may open the list read-only; a missing credential blocks everyone.
        disabledReason: source.disabledReason,
        action: {
          kind: "open",
          request: servicesPanelRequest(device, source.connectionId, source.kind),
        },
      });
    }
    items.push({
      id: `edit:${device.id}`,
      group: "Devices",
      label: `${ctx.isOperator ? "Edit" : "View"} device: ${device.name}`,
      hint: device.host,
      keywords: [device.host, ...device.tags],
      action: { kind: "open", request: editPanelRequest(device) },
    });
  }

  items.push(page("devices", "Devices", "Devices (all, table)", ["inventory", "list"]));
  items.push(
    page("myCredentials", "My credentials", "My credentials", [
      "personal vault",
      "my logins",
      "passwords",
    ]),
  );
  if (ctx.isOperator) {
    items.push({
      id: "page:device:new",
      group: "Pages",
      label: "New device",
      keywords: ["add"],
      action: {
        kind: "open",
        request: { id: "device:new", component: "device", title: "New device", params: {} },
      },
    });
    if (ctx.sharedVaultAccess !== false) {
      items.push(
        page("credentials", "Shared credentials", "Shared credentials", [
          "credentials",
          "logins",
          "passwords",
          "keys",
          "shared vault",
        ]),
      );
    }
    items.push(page("sessions", "Sessions", "Sessions & host keys", ["fingerprints"]));
    items.push(
      page("discovery", "Discovery", "Network discovery", ["scan", "find hosts", "ports"]),
    );
    items.push(
      page("vulnscan", "Vulnerability scan", "Vulnerability scan", [
        "nuclei",
        "cve",
        "vulnerability",
        "security scan",
      ]),
    );
    items.push(
      page("import", "Import", "Import devices", [
        "csv",
        "ssh config",
        "mremoteng",
        "remmina",
        "putty",
      ]),
    );
    items.push(page("recordings", "Recordings", "Recordings", ["replay", "playback", "asciicast"]));
  }
  if (ctx.isAdmin) {
    items.push(page("users", "Users", "Users", ["accounts", "roles"]));
    items.push(
      page("access", "Groups & access", "User groups & device access", [
        "allocation",
        "permissions",
        "teams",
      ]),
    );
    items.push(page("audit", "Audit log", "Audit log", ["history", "events"]));
    items.push(
      page("alerts", "Alerts", "Alerts", ["notifications", "e-mail", "email", "down", "ignored"]),
    );
    items.push(
      page("directory", "Directory", "Directory (AD / LDAP)", [
        "ad",
        "ldap",
        "active directory",
        "ldaps",
        "sign-in",
      ]),
    );
    items.push(
      page("certificate", "HTTPS certificate", "HTTPS certificate", [
        "tls",
        "ssl",
        "pfx",
        "pem",
        "https",
      ]),
    );
  }
  items.push(page("settings", "Settings", "Settings", ["appearance", "theme", "terminal", "font"]));
  items.push(page("security", "Security", "Account security", ["password", "2fa", "mfa"]));
  items.push(page("server", "Server", "Server", ["health", "version"]));
  items.push(page("welcome", "Welcome", "Welcome", ["help", "getting started"]));

  for (const mode of ["dark", "light", "system"] as const) {
    if (mode === ctx.themeMode) continue;
    items.push({
      id: `theme:${mode}`,
      group: "Actions",
      label: mode === "system" ? "Theme: follow system" : `Theme: ${mode}`,
      keywords: ["appearance", "mode"],
      action: { kind: "theme", mode },
    });
  }
  if (ctx.activeTab && SESSION_COMPONENTS.has(ctx.activeTab.component)) {
    items.push({
      id: "action:focus",
      group: "Actions",
      label: `Focus mode: ${ctx.activeTab.title}`,
      hint: "Ctrl+Alt+Enter",
      keywords: ["fullscreen", "hide menus"],
      action: { kind: "focus", panelId: ctx.activeTab.id },
    });
  }
  if (ctx.isAdmin && ctx.vaultLocked === false) {
    items.push({
      id: "action:lock-vault",
      group: "Actions",
      label: "Lock vault now",
      keywords: ["secure"],
      action: { kind: "lock-vault" },
    });
  }
  items.push({
    id: "action:about",
    group: "Actions",
    label: "Help & About",
    keywords: ["about", "version", "copyright", "licence", "license", "notices", "help"],
    action: { kind: "about" },
  });
  items.push({
    id: "action:sign-out",
    group: "Actions",
    label: "Sign out",
    keywords: ["logout", "log out"],
    action: { kind: "sign-out" },
  });

  return items;
}

const GROUP_ORDER: PaletteGroup[] = [
  "Recent",
  "Open tabs",
  "Connect",
  "Devices",
  "Pages",
  "Actions",
];

/**
 * Items for the current query. Empty query: recent items first, then open tabs, pages and
 * actions (connections only through search, to keep the list short). With a query: best fuzzy
 * matches first; usable items before greyed-out ones.
 */
export function filterPaletteItems(
  items: PaletteItem[],
  query: string,
  recent: readonly string[],
  limit = 50,
): PaletteItem[] {
  if (query.trim() === "") {
    const byId = new Map(items.map((item) => [item.id, item]));
    const recentItems = recent
      .map((id) => byId.get(id))
      .filter((item): item is PaletteItem => item !== undefined && !item.disabledReason)
      .map((item) => ({ ...item, group: "Recent" as const }));
    const recentIds = new Set(recentItems.map((item) => item.id));
    const rest = items.filter(
      (item) => !recentIds.has(item.id) && item.group !== "Connect" && item.group !== "Devices",
    );
    return [...recentItems, ...rest]
      .sort((a, b) => GROUP_ORDER.indexOf(a.group) - GROUP_ORDER.indexOf(b.group))
      .slice(0, limit);
  }
  return items
    .map((item) => ({
      item,
      score: bestScore(query, [item.label, item.hint ?? "", ...(item.keywords ?? [])]),
    }))
    .filter((entry): entry is { item: PaletteItem; score: number } => entry.score !== null)
    .sort((a, b) => {
      const usable =
        Number(Boolean(a.item.disabledReason)) - Number(Boolean(b.item.disabledReason));
      return usable !== 0 ? usable : b.score - a.score;
    })
    .slice(0, limit)
    .map((entry) => entry.item);
}
