import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PREFERENCES } from "@pitikaconsole/shared";
import type { UserPreferences } from "@pitikaconsole/shared";
import { SAVE_DELAY_MS, newestLayout, usePreferencesStore } from "./preferences";
import { resolveTheme, useThemeStore } from "./theme";
import { mockApi } from "../test/fakeApi";

const USER = "0190a0a0-0000-7000-8000-0000000000aa";

function putBodies(fetchMock: ReturnType<typeof mockApi>): unknown[] {
  return fetchMock.mock.calls
    .filter(([, init]) => init?.method === "PUT")
    .map(([, init]) => JSON.parse(init?.body as string) as unknown);
}

let server: UserPreferences;

beforeEach(() => {
  server = structuredClone(DEFAULT_PREFERENCES);
  localStorage.clear();
  usePreferencesStore.getState().reset();
  useThemeStore.getState().setMode("system");
  useThemeStore.getState().setAccent("sky");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function serverApi() {
  return mockApi({
    "GET /api/v1/me/preferences": () => ({ body: server }),
    "PUT /api/v1/me/preferences": (body: unknown) => {
      server = { ...server, ...(body as Partial<UserPreferences>) };
      return { body: server };
    },
  });
}

describe("theme store", () => {
  it("resolves system mode from the OS preference", () => {
    expect(resolveTheme("system", true)).toBe("dark");
    expect(resolveTheme("system", false)).toBe("light");
    expect(resolveTheme("light", true)).toBe("light");
  });

  it("follows the OS while in system mode and keeps a pinned choice", () => {
    const theme = useThemeStore.getState();
    theme.setSystemDark(true);
    expect(useThemeStore.getState().theme).toBe("dark");
    theme.setMode("light");
    theme.setSystemDark(true);
    expect(useThemeStore.getState().theme).toBe("light");
  });
});

describe("preferences store", () => {
  it("applies the user's saved theme, accent and terminal settings on sign-in", async () => {
    server = {
      ...server,
      theme: "dark",
      accent: "pitika",
      terminal: { theme: "solarized-dark", fontSize: 18 },
    };
    const fetchMock = serverApi();
    await usePreferencesStore.getState().load(USER);
    expect(usePreferencesStore.getState().status).toBe("ready");
    expect(useThemeStore.getState().mode).toBe("dark");
    expect(useThemeStore.getState().accent).toBe("pitika");
    expect(usePreferencesStore.getState().prefs.terminal.fontSize).toBe(18);
    // Copying the server values into the theme store must not echo a save back.
    await usePreferencesStore.getState().flush();
    expect(putBodies(fetchMock)).toEqual([]);
  });

  it("saves changes per user after a short delay, batched into one request", async () => {
    vi.useFakeTimers();
    const fetchMock = serverApi();
    await usePreferencesStore.getState().load(USER);
    usePreferencesStore.getState().update({ terminal: { fontSize: 16 } });
    usePreferencesStore.getState().update({ terminal: { theme: "classic-light" } });
    useThemeStore.getState().setAccent("violet");
    expect(putBodies(fetchMock)).toEqual([]);
    await vi.advanceTimersByTimeAsync(SAVE_DELAY_MS + 10);
    expect(putBodies(fetchMock)).toEqual([
      { terminal: { fontSize: 16, theme: "classic-light" }, accent: "violet" },
    ]);
  });

  it("keeps the look picked before the first sign-in when the server has defaults", async () => {
    const fetchMock = serverApi();
    useThemeStore.getState().setMode("light");
    await usePreferencesStore.getState().load(USER);
    await usePreferencesStore.getState().flush();
    expect(useThemeStore.getState().mode).toBe("light");
    expect(putBodies(fetchMock)).toEqual([{ theme: "light", accent: "sky" }]);
  });

  it("falls back to defaults when the server can't be reached", async () => {
    mockApi({});
    await usePreferencesStore.getState().load(USER);
    expect(usePreferencesStore.getState().status).toBe("error");
    expect(usePreferencesStore.getState().prefs.restoreTabs).toBe(true);
  });

  it("keeps a local copy of the layout per user and prefers the newer one", async () => {
    serverApi();
    await usePreferencesStore.getState().load(USER);
    const layout = { version: 1 as const, savedAt: "2026-11-29T10:00:00.000Z", dockview: {} };
    usePreferencesStore.getState().saveLayout(layout);
    expect(localStorage.getItem(`pitika.layout.${USER}`)).toContain("2026-11-29T10:00:00.000Z");
    const older = { ...layout, savedAt: "2026-11-28T10:00:00.000Z" };
    expect(newestLayout(older, layout)).toBe(layout);
    expect(newestLayout(layout, null)).toBe(layout);
    usePreferencesStore.getState().saveLayout(null);
    expect(localStorage.getItem(`pitika.layout.${USER}`)).toBeNull();
  });

  it("forgets everything in memory on sign-out", async () => {
    server = { ...server, recent: ["page:audit"] };
    serverApi();
    await usePreferencesStore.getState().load(USER);
    usePreferencesStore.getState().reset();
    expect(usePreferencesStore.getState().userId).toBeNull();
    expect(usePreferencesStore.getState().prefs.recent).toEqual([]);
  });
});
