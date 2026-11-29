import { useEffect } from "react";
import { platform } from "../platform";
import { useThemeStore } from "../stores/theme";
import type { Theme } from "../stores/theme";

/** Browser chrome colour per theme (Android address bar, installed-app title bar). */
export function themeColor(theme: Theme, accent: string): string {
  if (theme === "light") return "#ffffff";
  return accent === "pitika" ? "#050a14" : "#0f172a";
}

/**
 * Put the chosen theme on <html>: the `dark` class (Tailwind), `data-accent` (accent presets in
 * styles.css), `color-scheme`, and the theme-color meta tag. Follows the OS while the mode is
 * "system". Used once at the root so the sign-in screens get it too.
 */
export function useApplyTheme(): void {
  const theme = useThemeStore((s) => s.theme);
  const accent = useThemeStore((s) => s.accent);
  const setSystemDark = useThemeStore((s) => s.setSystemDark);

  useEffect(() => platform.onDarkSchemeChange(setSystemDark), [setSystemDark]);

  useEffect(() => {
    const root = document.documentElement;
    root.classList.toggle("dark", theme === "dark");
    root.style.colorScheme = theme;
    root.dataset.accent = accent;
    const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (meta) meta.content = themeColor(theme, accent);
  }, [theme, accent]);
}
