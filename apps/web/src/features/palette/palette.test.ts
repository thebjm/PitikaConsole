import { describe, expect, it } from "vitest";
import type { Device } from "@pitikaconsole/shared";
import { fuzzyScore } from "../../lib/fuzzy";
import { buildPaletteItems, filterPaletteItems } from "./paletteItems";
import type { PaletteContext } from "./paletteItems";
import { isPaletteShortcut } from "./shortcut";

const conn = (id: string, protocol: string, extra: Record<string, unknown> = {}) => ({
  id,
  deviceId: "d1",
  protocol,
  port: protocol === "ssh" ? 22 : protocol === "rdp" ? 3389 : 80,
  credentialId: "cred-1",
  signIn: "shared",
  adUsernameFormat: null,
  adDomain: null,
  options: {},
  createdAt: "2026-11-28T10:00:00.000Z",
  updatedAt: "2026-11-28T10:00:00.000Z",
  ...extra,
});

const nas = {
  id: "d1",
  name: "nas",
  host: "192.168.1.10",
  tags: ["storage"],
  groupId: null,
  osType: "linux",
  notes: null,
  favorite: false,
  createdAt: "2026-11-28T10:00:00.000Z",
  updatedAt: "2026-11-28T10:00:00.000Z",
  connections: [conn("c-ssh", "ssh"), conn("c-rdp", "rdp"), conn("c-web", "web")],
} as unknown as Device;

function ctx(extra: Partial<PaletteContext> = {}): PaletteContext {
  return {
    devices: [nas],
    isOperator: true,
    isAdmin: true,
    vaultLocked: false,
    themeMode: "dark",
    tabs: [],
    activeTab: null,
    ...extra,
  };
}

const ids = (context: PaletteContext) => buildPaletteItems(context).map((item) => item.id);

describe("palette items follow the role rules", () => {
  it("admins get every page and Lock vault while it is unlocked", () => {
    const all = ids(ctx());
    expect(all).toEqual(
      expect.arrayContaining([
        "connect:c-ssh",
        "connect:c-rdp",
        "connect:c-web",
        "services:c-ssh",
        "edit:d1",
        "page:users",
        "page:audit",
        "page:credentials",
        "page:device:new",
        "page:settings",
        "page:directory",
        "page:certificate",
        "action:lock-vault",
        "action:sign-out",
        "theme:light",
        "theme:system",
      ]),
    );
    expect(all).not.toContain("theme:dark"); // already dark
    expect(ids(ctx({ vaultLocked: true }))).not.toContain("action:lock-vault");
  });

  it("operators don't get admin pages or Lock vault", () => {
    const all = ids(ctx({ isAdmin: false }));
    expect(all).not.toContain("page:users");
    expect(all).not.toContain("page:audit");
    expect(all).not.toContain("page:directory");
    expect(all).not.toContain("page:certificate");
    expect(all).not.toContain("action:lock-vault");
    expect(all).toContain("page:credentials");
  });

  it("viewers see sessions greyed out like the connect chooser; Docker stays open to them", () => {
    const items = buildPaletteItems(ctx({ isOperator: false, isAdmin: false }));
    const byId = new Map(items.map((item) => [item.id, item]));
    expect(byId.get("connect:c-ssh")?.disabledReason).toBe("Viewers can't open sessions");
    expect(byId.get("connect:c-rdp")?.disabledReason).toBe("Viewers can't open sessions");
    expect(byId.get("connect:c-web")?.disabledReason).toBe("Viewers can't open sessions");
    const docker = { ...nas, connections: [conn("c-dock", "docker")] } as unknown as Device;
    const dockerItem = buildPaletteItems(ctx({ devices: [docker], isOperator: false })).find(
      (item) => item.id === "connect:c-dock",
    );
    expect(dockerItem?.disabledReason).toBeNull();
    expect(byId.get("edit:d1")?.label).toBe("View device: nas");
    expect(byId.has("page:credentials")).toBe(false);
    expect(byId.has("page:device:new")).toBe(false);
  });

  it("a connection without a saved credential is blocked with the chooser's reason", () => {
    const device = {
      ...nas,
      connections: [conn("c-ssh", "ssh", { credentialId: null })],
    } as unknown as Device;
    const item = buildPaletteItems(ctx({ devices: [device] })).find(
      (i) => i.id === "connect:c-ssh",
    );
    expect(item?.disabledReason).toBe("No credential: pick one in Edit device");
  });

  it("offers Focus mode only for a session tab and lists open tabs", () => {
    const tab = { id: "ssh:c-ssh", title: "SSH · nas", component: "terminal" };
    const all = ids(ctx({ tabs: [tab], activeTab: tab }));
    expect(all).toContain("action:focus");
    expect(all).toContain("tab:ssh:c-ssh");
    const page = { id: "devices", title: "Devices", component: "devices" };
    expect(ids(ctx({ tabs: [page], activeTab: page }))).not.toContain("action:focus");
  });
});

describe("filterPaletteItems", () => {
  const items = buildPaletteItems(ctx());

  it("matches fuzzily and ranks the closest first", () => {
    const results = filterPaletteItems(items, "ssh nas", []);
    expect(results[0]?.id).toBe("connect:c-ssh");
    expect(filterPaletteItems(items, "aud", [])[0]?.id).toBe("page:audit");
    expect(filterPaletteItems(items, "zzzz", [])).toEqual([]);
  });

  it("finds devices by host and tag", () => {
    expect(filterPaletteItems(items, "192.168.1.10", []).length).toBeGreaterThan(0);
    expect(filterPaletteItems(items, "storage", []).map((i) => i.id)).toContain("edit:d1");
  });

  it("puts usable items before blocked ones", () => {
    const viewerItems = buildPaletteItems(ctx({ isOperator: false, isAdmin: false }));
    const results = filterPaletteItems(viewerItems, "nas", []);
    const firstBlocked = results.findIndex((item) => item.disabledReason);
    const lastUsable = results.map((item) => !item.disabledReason).lastIndexOf(true);
    expect(firstBlocked).toBeGreaterThan(lastUsable);
  });

  it("shows recent items first when the query is empty, skipping ones that are gone", () => {
    const results = filterPaletteItems(items, "", [
      "connect:c-rdp",
      "connect:deleted",
      "page:audit",
    ]);
    expect(results.slice(0, 2).map((i) => [i.group, i.id])).toEqual([
      ["Recent", "connect:c-rdp"],
      ["Recent", "page:audit"],
    ]);
    // Without a query, connections appear only as recent items.
    expect(results.filter((i) => i.group === "Connect")).toEqual([]);
  });
});

describe("fuzzyScore", () => {
  it("prefers prefixes, then substrings, then scattered letters", () => {
    const prefix = fuzzyScore("dev", "Devices") ?? 0;
    const inner = fuzzyScore("vic", "Devices") ?? 0;
    const scattered = fuzzyScore("dvs", "Devices") ?? 0;
    expect(prefix).toBeGreaterThan(inner);
    expect(inner).toBeGreaterThan(scattered);
    expect(fuzzyScore("xd", "Devices")).toBeNull();
    expect(fuzzyScore("", "anything")).toBe(0);
  });
});

describe("isPaletteShortcut", () => {
  const key = (extra: Partial<KeyboardEvent>) => ({
    key: "k",
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    ...extra,
  });

  it("Ctrl+K and Cmd+K open it outside sessions", () => {
    expect(isPaletteShortcut(key({ ctrlKey: true }), false)).toBe(true);
    expect(isPaletteShortcut(key({ metaKey: true }), false)).toBe(true);
    expect(isPaletteShortcut(key({}), false)).toBe(false);
    expect(isPaletteShortcut(key({ ctrlKey: true, altKey: true }), false)).toBe(false);
  });

  it("inside a terminal Ctrl+K goes to the shell; Ctrl+Shift+K still opens the palette", () => {
    expect(isPaletteShortcut(key({ ctrlKey: true }), true)).toBe(false);
    expect(isPaletteShortcut(key({ ctrlKey: true, shiftKey: true, key: "K" }), true)).toBe(true);
  });
});
