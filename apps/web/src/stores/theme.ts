import { create } from "zustand";
import { ACCENTS, THEME_MODES } from "@pitikaconsole/shared";
import type { Accent, ThemeMode } from "@pitikaconsole/shared";
import { platform } from "../platform";

/** The theme actually shown. */
export type Theme = "dark" | "light";

/** Local copies so the sign-in page already has the user's look; the server copy wins later. */
const MODE_KEY = "pitika.theme";
const ACCENT_KEY = "pitika.accent";

function savedMode(): ThemeMode {
  const saved = platform.storage.get(MODE_KEY);
  return (THEME_MODES as readonly string[]).includes(saved ?? "") ? (saved as ThemeMode) : "system";
}

function savedAccent(): Accent {
  const saved = platform.storage.get(ACCENT_KEY);
  return (ACCENTS as readonly string[]).includes(saved ?? "") ? (saved as Accent) : "sky";
}

export function resolveTheme(mode: ThemeMode, systemDark: boolean): Theme {
  if (mode === "system") return systemDark ? "dark" : "light";
  return mode;
}

interface ThemeState {
  /** What the user picked: system, dark or light. */
  mode: ThemeMode;
  accent: Accent;
  /** Whether the operating system currently prefers dark. */
  systemDark: boolean;
  /** Resolved from mode + systemDark. */
  theme: Theme;
  setMode: (mode: ThemeMode) => void;
  setAccent: (accent: Accent) => void;
  /** Pin dark or light (the header toggle). */
  setTheme: (theme: Theme) => void;
  toggle: () => void;
  setSystemDark: (dark: boolean) => void;
}

const initialMode = savedMode();
const initialSystemDark = platform.prefersDarkScheme();

export const useThemeStore = create<ThemeState>()((set, get) => ({
  mode: initialMode,
  accent: savedAccent(),
  systemDark: initialSystemDark,
  theme: resolveTheme(initialMode, initialSystemDark),
  setMode: (mode) => {
    platform.storage.set(MODE_KEY, mode);
    set({ mode, theme: resolveTheme(mode, get().systemDark) });
  },
  setAccent: (accent) => {
    platform.storage.set(ACCENT_KEY, accent);
    set({ accent });
  },
  setTheme: (theme) => {
    get().setMode(theme);
  },
  toggle: () => {
    get().setMode(get().theme === "dark" ? "light" : "dark");
  },
  setSystemDark: (systemDark) => {
    set({ systemDark, theme: resolveTheme(get().mode, systemDark) });
  },
}));
