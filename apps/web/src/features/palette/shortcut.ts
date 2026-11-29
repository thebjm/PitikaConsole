import { useEffect } from "react";

/**
 * Ctrl+K (Cmd+K on a Mac) opens the palette, except while typing in a terminal or a remote
 * screen, where Ctrl+K belongs to the remote shell (bash: cut to end of line).
 * Ctrl+Shift+K works everywhere.
 */
export function isPaletteShortcut(
  event: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">,
  inSession: boolean,
): boolean {
  if (event.altKey || event.key.toLowerCase() !== "k") return false;
  if (!(event.ctrlKey || event.metaKey)) return false;
  return event.shiftKey || !inSession;
}

/** True when keyboard focus is inside a terminal or remote display (keys go to the device). */
function focusInSession(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest("[data-session-keys]") !== null;
}

/** Opens the palette from anywhere; `open` + `setOpen` live in AppShell. */
export function usePaletteShortcut(setOpen: (open: boolean) => void): void {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!isPaletteShortcut(event, focusInSession(event.target))) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(true);
    };
    // Capture phase so xterm/guacamole don't see the key first.
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
    };
  }, [setOpen]);
}
