import { describe, expect, it } from "vitest";
import {
  DEFAULT_PREFERENCES,
  MAX_LAYOUT_BYTES,
  UpdatePreferencesRequestSchema,
  mergePreferences,
  normalizePreferences,
} from "./preferences.js";

describe("user preferences", () => {
  it("has safe defaults", () => {
    expect(DEFAULT_PREFERENCES).toEqual({
      theme: "system",
      accent: "sky",
      terminal: { theme: "follow-app", fontSize: 14 },
      restoreTabs: true,
      sidebarWidth: null,
      sidebarView: "devices",
      sidebarPinned: true,
      collapsedGroups: [],
      recent: [],
      layout: null,
    });
  });

  it("normalizes leniently: bad fields fall back, unknown keys are dropped", () => {
    const prefs = normalizePreferences({
      theme: "neon",
      accent: "pitika",
      terminal: { theme: "solarized-dark", fontSize: 99 },
      secret: "x",
    });
    expect(prefs.theme).toBe("system");
    expect(prefs.accent).toBe("pitika");
    expect(prefs.terminal).toEqual(DEFAULT_PREFERENCES.terminal);
    expect(prefs).not.toHaveProperty("secret");
    expect(normalizePreferences("nope")).toEqual(DEFAULT_PREFERENCES);
    expect(normalizePreferences(null)).toEqual(DEFAULT_PREFERENCES);
  });

  it("merges a partial update, terminal one level deep", () => {
    const current = normalizePreferences({ terminal: { theme: "pitika", fontSize: 16 } });
    const next = mergePreferences(current, { terminal: { fontSize: 18 }, theme: "light" });
    expect(next.terminal).toEqual({ theme: "pitika", fontSize: 18 });
    expect(next.theme).toBe("light");
  });

  it("rejects unknown keys, out-of-range values and oversized layouts", () => {
    expect(UpdatePreferencesRequestSchema.safeParse({ token: "x" }).success).toBe(false);
    expect(UpdatePreferencesRequestSchema.safeParse({ terminal: { fontSize: 6 } }).success).toBe(
      false,
    );
    expect(UpdatePreferencesRequestSchema.safeParse({ recent: Array(11).fill("a") }).success).toBe(
      false,
    );
    const big = {
      version: 1,
      savedAt: "2026-11-29T00:00:00.000Z",
      dockview: { blob: "x".repeat(MAX_LAYOUT_BYTES) },
    };
    expect(UpdatePreferencesRequestSchema.safeParse({ layout: big }).success).toBe(false);
    expect(
      UpdatePreferencesRequestSchema.safeParse({ layout: { ...big, dockview: {} } }).success,
    ).toBe(true);
    expect(UpdatePreferencesRequestSchema.safeParse({ layout: null }).success).toBe(true);
  });

  it("keeps the sidebar width in range; old documents without it get the default", () => {
    expect(normalizePreferences({ theme: "dark" }).sidebarWidth).toBeNull();
    expect(normalizePreferences({ sidebarWidth: 320 }).sidebarWidth).toBe(320);
    expect(normalizePreferences({ sidebarWidth: 5000 }).sidebarWidth).toBeNull();
    expect(UpdatePreferencesRequestSchema.safeParse({ sidebarWidth: 300 }).success).toBe(true);
    expect(UpdatePreferencesRequestSchema.safeParse({ sidebarWidth: null }).success).toBe(true);
    expect(UpdatePreferencesRequestSchema.safeParse({ sidebarWidth: 100 }).success).toBe(false);
    expect(UpdatePreferencesRequestSchema.safeParse({ sidebarWidth: 600 }).success).toBe(false);
    expect(mergePreferences(DEFAULT_PREFERENCES, { sidebarWidth: 300 }).sidebarWidth).toBe(300);
  });

  it("keeps the sidebar view, pin and collapsed groups (old documents get the defaults)", () => {
    const old = normalizePreferences({ theme: "dark", sidebarWidth: 300 });
    expect(old.sidebarView).toBe("devices");
    expect(old.sidebarPinned).toBe(true);
    expect(old.collapsedGroups).toEqual([]);
    const next = mergePreferences(old, {
      sidebarView: "rdp",
      sidebarPinned: false,
      collapsedGroups: ["g1", "g2"],
    });
    expect(next).toMatchObject({
      sidebarView: "rdp",
      sidebarPinned: false,
      collapsedGroups: ["g1", "g2"],
      sidebarWidth: 300,
    });
    expect(normalizePreferences({ sidebarView: "winrm" }).sidebarView).toBe("devices");
    expect(UpdatePreferencesRequestSchema.safeParse({ sidebarView: "docker" }).success).toBe(false);
    expect(
      UpdatePreferencesRequestSchema.safeParse({ collapsedGroups: Array(501).fill("x") }).success,
    ).toBe(false);
  });
});
