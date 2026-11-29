import type { Accent, ThemeMode } from "@pitikaconsole/shared";

export const THEME_MODE_LABELS: Record<ThemeMode, string> = {
  system: "Follow system",
  dark: "Dark",
  light: "Light",
};

/** Accent names and swatch colours (the swatch is drawn with inline SVG fill, CSP-safe). */
export const ACCENT_LABELS: Record<Accent, { label: string; swatch: string; second?: string }> = {
  sky: { label: "Sky (default)", swatch: "#0ea5e9" },
  pitika: { label: "Pitika neon", swatch: "#22d3ee", second: "#facc15" },
  emerald: { label: "Emerald", swatch: "#10b981" },
  violet: { label: "Violet", swatch: "#8b5cf6" },
  amber: { label: "Amber", swatch: "#f59e0b" },
  teal: { label: "Teal", swatch: "#14b8a6" },
};
