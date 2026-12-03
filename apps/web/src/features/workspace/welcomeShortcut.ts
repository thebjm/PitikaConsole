import { useEffect } from "react";
import type { DockviewApi } from "dockview-react";
import { addWelcome } from "./restore";

/** Shown in the UI; keep in sync with isWelcomeShortcut. */
export const WELCOME_SHORTCUT = "Alt+Shift+H";
export const WELCOME_SHORTCUT_MAC = "Option+Shift+H";

/**
 * Alt+Shift+H (Option+Shift+H on a Mac) brings the Welcome tab back, from anywhere, including
 * inside a terminal or remote screen. Uses the physical key so a Mac's Option layer still matches.
 */
export function isWelcomeShortcut(
  event: Pick<KeyboardEvent, "code" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">,
): boolean {
  return (
    event.code === "KeyH" && event.altKey && event.shiftKey && !event.ctrlKey && !event.metaKey
  );
}

/** Open (or focus) the Welcome tab. */
export function showWelcome(api: DockviewApi): void {
  addWelcome(api);
  api.getPanel("welcome")?.api.setActive();
}

export function useWelcomeShortcut(api: DockviewApi | null): void {
  useEffect(() => {
    if (!api) return;
    const onKey = (event: KeyboardEvent) => {
      if (!isWelcomeShortcut(event)) return;
      event.preventDefault();
      event.stopPropagation();
      showWelcome(api);
    };
    // Capture phase so xterm/remote don't see the key first.
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
    };
  }, [api]);
}
