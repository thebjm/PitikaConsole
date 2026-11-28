import { create } from "zustand";
import { platform } from "../platform";

export type Theme = "dark" | "light";

const STORAGE_KEY = "pitika.theme";

function initialTheme(): Theme {
  const saved = platform.storage.get(STORAGE_KEY);
  if (saved === "dark" || saved === "light") return saved;
  return platform.prefersDarkScheme() ? "dark" : "light";
}

interface ThemeState {
  theme: Theme;
  setTheme: (theme: Theme) => void;
  toggle: () => void;
}

export const useThemeStore = create<ThemeState>()((set, get) => ({
  theme: initialTheme(),
  setTheme: (theme) => {
    platform.storage.set(STORAGE_KEY, theme);
    set({ theme });
  },
  toggle: () => {
    get().setTheme(get().theme === "dark" ? "light" : "dark");
  },
}));
