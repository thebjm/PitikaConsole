import { useCallback, useEffect, useRef, useState } from "react";
import type { FocusEvent, KeyboardEvent, PointerEvent, RefObject } from "react";

/** The unpinned device panel hides this long after the pointer leaves the strip and panel. */
export const AUTO_HIDE_DELAY_MS = 500;

/**
 * Something inside the panel still needs it: typing in the search box (or any field), an open
 * connect menu or the "New group" form.
 */
export function panelIsBusy(panel: HTMLElement | null): boolean {
  if (panel === null) return false;
  const active = document.activeElement;
  if (active instanceof HTMLElement && panel.contains(active)) {
    if (active.matches("input, textarea, select")) return true;
  }
  return panel.querySelector('[role="menu"], form, [role="dialog"]') !== null;
}

interface AutoHide {
  /** Panel shown (only meaningful while auto-hide is on). */
  open: boolean;
  show: () => void;
  hide: () => void;
  /** Spread on the strip and on the panel. */
  handlers: {
    onPointerEnter: () => void;
    onPointerLeave: (event: PointerEvent<HTMLElement>) => void;
    onFocus: () => void;
    onBlur: (event: FocusEvent<HTMLElement>) => void;
    onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
  };
}

/**
 * Auto-hide for the unpinned device panel: opens while the pointer is over the strip or the
 * panel (or keyboard focus is inside them), and hides AUTO_HIDE_DELAY_MS after both are left,
 * unless the panel is busy, in which case it checks again a moment later. Esc hides it.
 */
export function useAutoHidePanel(
  enabled: boolean,
  panelRef: RefObject<HTMLElement | null>,
  railRef: RefObject<HTMLElement | null>,
  onEscape?: () => void,
): AutoHide {
  const [open, setOpen] = useState(false);
  const hovering = useRef(false);
  /** Set while Esc moves focus back to the strip, so that focus does not reopen the panel. */
  const ignoreFocus = useRef(false);
  /** A mouse button is held (selecting text, dragging): wait for it to be released. */
  const dragging = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clear = useCallback(() => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  }, []);

  const inside = useCallback(
    (node: EventTarget | null) =>
      node instanceof Node &&
      ((panelRef.current?.contains(node) ?? false) || (railRef.current?.contains(node) ?? false)),
    [panelRef, railRef],
  );

  const scheduleHide = useCallback(() => {
    clear();
    const tick = () => {
      timer.current = null;
      if (hovering.current) return;
      if (dragging.current || panelIsBusy(panelRef.current)) {
        timer.current = setTimeout(tick, AUTO_HIDE_DELAY_MS);
        return;
      }
      setOpen(false);
    };
    timer.current = setTimeout(tick, AUTO_HIDE_DELAY_MS);
  }, [clear, panelRef]);

  const show = useCallback(() => {
    clear();
    setOpen(true);
  }, [clear]);

  const hide = useCallback(() => {
    clear();
    setOpen(false);
  }, [clear]);

  // Switching to auto-hide (the user just clicked Unpin): start open, and hide once the
  // pointer is elsewhere. (State adjusted while rendering, as React recommends over an effect.)
  const [wasEnabled, setWasEnabled] = useState(enabled);
  if (wasEnabled !== enabled) {
    setWasEnabled(enabled);
    setOpen(enabled);
  }
  useEffect(() => {
    if (!enabled) {
      clear();
      return;
    }
    if (!hovering.current) scheduleHide();
  }, [enabled, clear, scheduleHide]);

  useEffect(() => clear, [clear]);

  const handlers = {
    // Pointer tracking runs even while pinned, so Unpin knows the pointer is over the panel.
    onPointerEnter: () => {
      hovering.current = true;
      if (enabled) show();
    },
    onPointerLeave: (event: PointerEvent<HTMLElement>) => {
      hovering.current = false;
      if (event.buttons !== 0 && !dragging.current) {
        dragging.current = true;
        window.addEventListener(
          "pointerup",
          () => {
            dragging.current = false;
          },
          { once: true },
        );
      }
      if (enabled) scheduleHide();
    },
    onFocus: () => {
      if (enabled && !ignoreFocus.current) show();
    },
    onBlur: (event: FocusEvent<HTMLElement>) => {
      if (!enabled || hovering.current) return;
      if (inside(event.relatedTarget)) return;
      scheduleHide();
    },
    onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
      if (!enabled || event.key !== "Escape" || event.defaultPrevented) return;
      // An open connect menu or form handles Esc itself first.
      if (panelRef.current?.querySelector('[role="menu"], form') != null) return;
      hide();
      ignoreFocus.current = true;
      try {
        onEscape?.();
      } finally {
        ignoreFocus.current = false;
      }
    },
  };

  return { open, show, hide, handlers };
}
