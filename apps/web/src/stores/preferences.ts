import { create } from "zustand";
import { DEFAULT_PREFERENCES, SavedLayoutSchema, mergePreferences } from "@pitikaconsole/shared";
import type { SavedLayout, UpdatePreferencesRequest, UserPreferences } from "@pitikaconsole/shared";
import { apiClient } from "../lib/api";
import { platform } from "../platform";
import { useThemeStore } from "./theme";

/** Changes are batched and written to the server this long after the last one. */
export const SAVE_DELAY_MS = 700;
const RECENT_LIMIT = 10;
const layoutKey = (userId: string) => `pitika.layout.${userId}`;

type Status = "idle" | "loading" | "ready" | "error";

interface PreferencesState {
  userId: string | null;
  status: Status;
  prefs: UserPreferences;
  /** Fetch the signed-in user's preferences (no-op if already loaded for this user). */
  load: (userId: string) => Promise<void>;
  /** Optimistic local change, saved to the server shortly after. */
  update: (update: UpdatePreferencesRequest) => void;
  /** Save the tab layout (also kept in this browser, in case the page closes before the save). */
  saveLayout: (layout: SavedLayout | null) => void;
  /** Put a command-palette item at the front of the recent list. */
  pushRecent: (id: string) => void;
  /** Write any pending change now. */
  flush: () => Promise<void>;
  /** Forget everything (sign-out). Pending changes are written first. */
  reset: () => void;
}

let pending: UpdatePreferencesRequest | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
/** True while server values are being copied into the theme store (no echo back). */
let applyingTheme = false;

function mergePending(update: UpdatePreferencesRequest): void {
  const terminal =
    update.terminal || pending?.terminal
      ? { ...(pending?.terminal ?? {}), ...(update.terminal ?? {}) }
      : undefined;
  pending = { ...(pending ?? {}), ...update, ...(terminal ? { terminal } : {}) };
}

/** The layout this browser saved for the user, if it is valid. */
function localLayout(userId: string): SavedLayout | null {
  const raw = platform.storage.get(layoutKey(userId));
  if (raw === null) return null;
  try {
    const parsed = SavedLayoutSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Newer of the server's and this browser's copy (a reload can beat the debounced save). */
export function newestLayout(a: SavedLayout | null, b: SavedLayout | null): SavedLayout | null {
  if (a === null) return b;
  if (b === null) return a;
  return Date.parse(b.savedAt) > Date.parse(a.savedAt) ? b : a;
}

export const usePreferencesStore = create<PreferencesState>()((set, get) => {
  const schedule = () => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      void get().flush();
    }, SAVE_DELAY_MS);
  };

  return {
    userId: null,
    status: "idle",
    prefs: DEFAULT_PREFERENCES,

    load: async (userId) => {
      const state = get();
      if (state.userId === userId && (state.status === "ready" || state.status === "loading")) {
        return;
      }
      set({ userId, status: "loading" });
      try {
        const server = await apiClient.getPreferences();
        if (get().userId !== userId) return; // signed out meanwhile
        const prefs = { ...server, layout: newestLayout(server.layout, localLayout(userId)) };
        set({ prefs, status: "ready" });
        const theme = useThemeStore.getState();
        const serverUntouched = server.theme === "system" && server.accent === "sky";
        if (serverUntouched && (theme.mode !== "system" || theme.accent !== "sky")) {
          // First sign-in on this server: keep the look chosen on the sign-in page.
          get().update({ theme: theme.mode, accent: theme.accent });
        } else {
          applyingTheme = true;
          theme.setMode(server.theme);
          theme.setAccent(server.accent);
          applyingTheme = false;
        }
      } catch {
        if (get().userId !== userId) return;
        // Work with defaults (and the local layout copy); changes stay local until next load.
        set({
          status: "error",
          prefs: { ...DEFAULT_PREFERENCES, layout: localLayout(userId) },
        });
      }
    },

    update: (update) => {
      set({ prefs: mergePreferences(get().prefs, update) });
      if (get().status !== "ready") return;
      mergePending(update);
      schedule();
    },

    saveLayout: (layout) => {
      const userId = get().userId;
      if (userId === null) return;
      if (layout === null) platform.storage.remove(layoutKey(userId));
      else platform.storage.set(layoutKey(userId), JSON.stringify(layout));
      get().update({ layout });
    },

    pushRecent: (id) => {
      const recent = [id, ...get().prefs.recent.filter((r) => r !== id)].slice(0, RECENT_LIMIT);
      get().update({ recent });
    },

    flush: async () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      const body = pending;
      pending = null;
      if (body === null || get().status !== "ready") return;
      try {
        await apiClient.updatePreferences(body);
      } catch {
        // UI state only: a failed save is retried with the next change (newer edits win).
        const newer = pending as UpdatePreferencesRequest | null;
        pending = null;
        mergePending(body);
        if (newer !== null) mergePending(newer);
      }
    },

    reset: () => {
      void get().flush();
      set({ userId: null, status: "idle", prefs: DEFAULT_PREFERENCES });
    },
  };
});

// Theme picked anywhere (header toggle, settings, palette) → saved for the user.
useThemeStore.subscribe((state, previous) => {
  if (applyingTheme) return;
  const update: UpdatePreferencesRequest = {};
  if (state.mode !== previous.mode) update.theme = state.mode;
  if (state.accent !== previous.accent) update.accent = state.accent;
  if (update.theme !== undefined || update.accent !== undefined) {
    usePreferencesStore.getState().update(update);
  }
});
