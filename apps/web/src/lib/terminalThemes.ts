import type { ITheme } from "@xterm/xterm";
import type { TerminalTheme } from "@pitikaconsole/shared";
import type { Theme } from "../stores/theme";

/** Terminal colour schemes for xterm.js. "follow-app" picks classic dark/light with the app. */
export const TERMINAL_THEME_LABELS: Record<TerminalTheme, string> = {
  "follow-app": "Follow app theme",
  pitika: "Pitika (navy, cyan, yellow)",
  "classic-dark": "Classic dark",
  "classic-light": "Classic light",
  "solarized-dark": "Solarized dark",
  "solarized-light": "Solarized light",
};

const CLASSIC_DARK: ITheme = { background: "#020617", foreground: "#e2e8f0", cursor: "#38bdf8" };
const CLASSIC_LIGHT: ITheme = {
  background: "#ffffff",
  foreground: "#0f172a",
  cursor: "#0284c7",
  selectionBackground: "#bae6fd",
};

const PITIKA: ITheme = {
  background: "#0b1220",
  foreground: "#e6f1ff",
  cursor: "#facc15",
  cursorAccent: "#0b1220",
  selectionBackground: "#155e75",
  black: "#0b1220",
  red: "#f87171",
  green: "#4ade80",
  yellow: "#facc15",
  blue: "#38bdf8",
  magenta: "#c084fc",
  cyan: "#22d3ee",
  white: "#e2e8f0",
  brightBlack: "#475569",
  brightRed: "#fca5a5",
  brightGreen: "#86efac",
  brightYellow: "#fde047",
  brightBlue: "#7dd3fc",
  brightMagenta: "#d8b4fe",
  brightCyan: "#67e8f9",
  brightWhite: "#ffffff",
};

const SOLARIZED_BASE = {
  black: "#073642",
  red: "#dc322f",
  green: "#859900",
  yellow: "#b58900",
  blue: "#268bd2",
  magenta: "#d33682",
  cyan: "#2aa198",
  white: "#eee8d5",
  brightBlack: "#002b36",
  brightRed: "#cb4b16",
  brightGreen: "#586e75",
  brightYellow: "#657b83",
  brightBlue: "#839496",
  brightMagenta: "#6c71c4",
  brightCyan: "#93a1a1",
  brightWhite: "#fdf6e3",
};

const SOLARIZED_DARK: ITheme = {
  ...SOLARIZED_BASE,
  background: "#002b36",
  foreground: "#839496",
  cursor: "#93a1a1",
  selectionBackground: "#073642",
};

const SOLARIZED_LIGHT: ITheme = {
  ...SOLARIZED_BASE,
  background: "#fdf6e3",
  foreground: "#657b83",
  cursor: "#586e75",
  selectionBackground: "#eee8d5",
};

export function terminalTheme(choice: TerminalTheme, appTheme: Theme): ITheme {
  switch (choice) {
    case "follow-app":
      return appTheme === "dark" ? CLASSIC_DARK : CLASSIC_LIGHT;
    case "pitika":
      return PITIKA;
    case "classic-dark":
      return CLASSIC_DARK;
    case "classic-light":
      return CLASSIC_LIGHT;
    case "solarized-dark":
      return SOLARIZED_DARK;
    case "solarized-light":
      return SOLARIZED_LIGHT;
  }
}
