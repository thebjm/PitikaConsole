import { describe, expect, it } from "vitest";
import { MAX_LAYOUT_BYTES } from "@pitikaconsole/shared";
import { layoutForRestore, sanitizeLayout } from "./tabRestore";

const SAVED_AT = "2026-11-29T10:00:00.000Z";

/** A dockview toJSON() with two groups: pages + an SSH tab | an SFTP tab + a web tab. */
function serialized() {
  return {
    grid: {
      root: {
        type: "branch",
        size: 800,
        data: [
          {
            type: "leaf",
            size: 500,
            data: { id: "1", views: ["devices", "ssh:c1", "device:d1"], activeView: "ssh:c1" },
          },
          {
            type: "leaf",
            size: 300,
            data: { id: "2", views: ["sftp:s9", "web:c2"], activeView: "sftp:s9" },
          },
        ],
      },
      width: 800,
      height: 600,
      orientation: "HORIZONTAL",
    },
    panels: {
      devices: { id: "devices", contentComponent: "devices", title: "Devices" },
      "ssh:c1": {
        id: "ssh:c1",
        contentComponent: "terminal",
        title: "SSH · nas",
        params: {
          connectionId: "c1",
          label: "nas (10.0.0.2:22)",
          sessionId: "live-1",
          ticket: "t",
        },
      },
      "device:d1": {
        id: "device:d1",
        contentComponent: "device",
        title: "Edit · nas",
        params: { deviceId: "d1", draft: { password: "x" } },
      },
      "sftp:s9": {
        id: "sftp:s9",
        contentComponent: "sftp",
        title: "Files · nas",
        params: { sessionId: "live-1" },
      },
      "web:c2": {
        id: "web:c2",
        contentComponent: "web",
        title: "Web · router",
        params: { connectionId: "c2", label: "router" },
      },
    },
    activeGroup: "2",
  };
}

describe("sanitizeLayout", () => {
  it("keeps pages, turns connections into placeholders and drops live-session tabs", () => {
    const layout = sanitizeLayout(serialized(), SAVED_AT);
    expect(layout).not.toBeNull();
    const panels = layout?.dockview.panels as Record<string, Record<string, unknown>>;
    expect(Object.keys(panels).sort()).toEqual([
      "device:d1",
      "devices",
      "restore:ssh:c1",
      "restore:web:c2",
    ]);
    expect(panels.devices).toEqual({
      id: "devices",
      contentComponent: "devices",
      title: "Devices",
    });
    // Only whitelisted params survive: no session ids, tickets or form drafts.
    expect(panels["device:d1"]?.params).toEqual({ deviceId: "d1" });
    expect(panels["restore:ssh:c1"]).toEqual({
      id: "restore:ssh:c1",
      contentComponent: "restore",
      title: "SSH · nas",
      params: {
        original: {
          component: "terminal",
          title: "SSH · nas",
          params: { connectionId: "c1", label: "nas (10.0.0.2:22)" },
        },
      },
    });
    const text = JSON.stringify(layout);
    expect(text).not.toContain("live-1");
    expect(text).not.toContain("password");
    expect(text).not.toContain("sftp");
  });

  it("rewrites the grid: renamed views, removed SFTP tab and a valid active view", () => {
    const layout = sanitizeLayout(serialized(), SAVED_AT);
    const grid = layout?.dockview.grid as { root: { data: { data: unknown }[] } };
    expect(grid.root.data.map((leaf) => leaf.data)).toEqual([
      { id: "1", views: ["devices", "restore:ssh:c1", "device:d1"], activeView: "restore:ssh:c1" },
      { id: "2", views: ["restore:web:c2"], activeView: "restore:web:c2" },
    ]);
    expect(layout?.dockview.activeGroup).toBe("2");
  });

  it("removes a group that only had session-bound tabs", () => {
    const input = serialized();
    input.grid.root.data[1] = {
      type: "leaf",
      size: 300,
      data: { id: "2", views: ["sftp:s9"], activeView: "sftp:s9" },
    };
    const layout = sanitizeLayout(input, SAVED_AT);
    const grid = layout?.dockview.grid as { root: { data: unknown[] } };
    expect(grid.root.data).toHaveLength(1);
    expect(layout?.dockview.activeGroup).toBeUndefined();
  });

  it("is stable when run again on a saved layout (restore → save → restore)", () => {
    const once = sanitizeLayout(serialized(), SAVED_AT);
    const twice = sanitizeLayout(once?.dockview, SAVED_AT);
    expect(twice).toEqual(once);
  });

  it("returns null for junk, empty layouts and layouts that are too large", () => {
    expect(sanitizeLayout(null, SAVED_AT)).toBeNull();
    expect(sanitizeLayout({ grid: {}, panels: {} }, SAVED_AT)).toBeNull();
    const huge = serialized();
    huge.panels.devices.title = "x".repeat(150);
    for (let i = 0; i < 400; i++) {
      const id = `device:${String(i)}`;
      (huge.panels as Record<string, unknown>)[id] = {
        id,
        contentComponent: "device",
        title: "y".repeat(190),
        params: { deviceId: "z".repeat(200) },
      };
      huge.grid.root.data[0]?.data.views.push(id);
    }
    expect(JSON.stringify(huge).length).toBeGreaterThan(MAX_LAYOUT_BYTES);
    expect(sanitizeLayout(huge, SAVED_AT)).toBeNull();
  });

  it("drops placeholders without a connection id and unknown components", () => {
    const input = serialized();
    (input.panels["ssh:c1"] as { params: Record<string, unknown> }).params = {};
    (input.panels.devices as { contentComponent: string }).contentComponent = "evil";
    const panels = sanitizeLayout(input, SAVED_AT)?.dockview.panels as Record<string, unknown>;
    expect(Object.keys(panels).sort()).toEqual(["device:d1", "restore:web:c2"]);
  });
});

describe("sanitizeLayout: scan results tabs", () => {
  it("keeps a vulnerability scan results tab with only its scan id and label", () => {
    const input = {
      grid: {
        root: {
          type: "branch",
          size: 800,
          data: [
            {
              type: "leaf",
              size: 800,
              data: { id: "1", views: ["vulnscan-result:v1"], activeView: "vulnscan-result:v1" },
            },
          ],
        },
        width: 800,
        height: 600,
        orientation: "HORIZONTAL",
      },
      panels: {
        "vulnscan-result:v1": {
          id: "vulnscan-result:v1",
          contentComponent: "vulnscanResult",
          title: "Scan results · 192.168.77.1",
          params: { scanId: "v1", label: "192.168.77.1", secret: "drop-me" },
        },
      },
    };
    const panels = sanitizeLayout(input, SAVED_AT)?.dockview.panels as Record<
      string,
      { contentComponent: string; params: Record<string, string> }
    >;
    expect(panels["vulnscan-result:v1"]?.contentComponent).toBe("vulnscanResult");
    expect(panels["vulnscan-result:v1"]?.params).toEqual({ scanId: "v1", label: "192.168.77.1" });
  });
});

describe("layoutForRestore", () => {
  it("is null when nothing was saved", () => {
    expect(layoutForRestore(null)).toBeNull();
  });

  it("puts every tab into one group on a phone", () => {
    const saved = sanitizeLayout(serialized(), SAVED_AT);
    const layout = layoutForRestore(saved, { phone: true });
    const grid = layout?.grid as { root: { data: { data: { id: string; views: string[] } }[] } };
    expect(grid.root.data).toHaveLength(1);
    expect(grid.root.data[0]?.data.views).toEqual([
      "devices",
      "restore:ssh:c1",
      "device:d1",
      "restore:web:c2",
    ]);
    expect(layout?.activeGroup).toBe("1");
  });
});
