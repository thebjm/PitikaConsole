import { useCallback, useEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import { useSessionViewStore } from "../../stores/sessionView";

/** How a session sub-tab is shown: inside the app, filling the browser window, or the monitor. */
export type SessionViewMode = "normal" | "focus" | "fullscreen";

/** The dockview panel API bits we use (kept structural so tests can pass a stub). */
export interface SessionPanelApi {
  id: string;
  maximize?: () => void;
  isMaximized?: () => boolean;
  exitMaximized?: () => void;
}

/**
 * Ctrl+Alt+Enter toggles Focus mode (and leaves full screen). Chosen because neither Windows,
 * common Linux desktops nor shells bind it, so it is safe to keep from the remote computer.
 */
export function isViewShortcut(event: { ctrlKey: boolean; altKey: boolean; key: string }): boolean {
  return event.ctrlKey && event.altKey && event.key === "Enter";
}

export const VIEW_SHORTCUT_LABEL = "Ctrl+Alt+Enter";

export interface SessionView {
  mode: SessionViewMode;
  enterFocus: () => void;
  enterFullscreen: () => void;
  exit: () => void;
  toggleFocus: () => void;
  /** Set when the browser refused full screen (we fall back to Focus mode). */
  fullscreenError: string | null;
}

/**
 * Focus and Full screen for one session panel. Focus is a store flag the app shell reads to hide
 * its chrome; Full screen is the browser Fullscreen API on `rootRef` (Esc leaves it). Both are
 * released when the panel unmounts, and every effect is safe to run twice (StrictMode).
 */
export function useSessionView(
  api: SessionPanelApi,
  rootRef: RefObject<HTMLElement | null>,
): SessionView {
  const id = api.id;
  const focused = useSessionViewStore((s) => s.focusPanelId === id);
  const [fullscreen, setFullscreen] = useState(false);
  const [fullscreenError, setFullscreenError] = useState<string | null>(null);
  const apiRef = useRef(api);
  useEffect(() => {
    apiRef.current = api;
  }, [api]);

  useEffect(() => {
    const onChange = () => {
      const root = rootRef.current;
      setFullscreen(root !== null && document.fullscreenElement === root);
    };
    document.addEventListener("fullscreenchange", onChange);
    const mounted = rootRef.current;
    return () => {
      document.removeEventListener("fullscreenchange", onChange);
      if (mounted !== null && document.fullscreenElement === mounted) {
        void document.exitFullscreen().catch(() => undefined);
      }
    };
  }, [rootRef]);

  useEffect(
    () => () => {
      useSessionViewStore.getState().releaseFocus(id);
    },
    [id],
  );

  const unmaximize = useCallback(() => {
    const panel = apiRef.current;
    try {
      if (panel.isMaximized?.() === true) panel.exitMaximized?.();
    } catch {
      // The panel is gone already.
    }
  }, []);

  const exitFocus = useCallback(() => {
    useSessionViewStore.getState().releaseFocus(id);
    unmaximize();
  }, [id, unmaximize]);

  const enterFocus = useCallback(() => {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    useSessionViewStore.getState().setFocusPanel(id);
    const panel = apiRef.current;
    try {
      // With split groups, maximizing hides the others; with one group it changes nothing.
      if (panel.isMaximized?.() !== true) panel.maximize?.();
    } catch {
      // Not in a group yet.
    }
  }, [id]);

  const enterFullscreen = useCallback(() => {
    const root = rootRef.current;
    setFullscreenError(null);
    if (!root || typeof root.requestFullscreen !== "function") {
      setFullscreenError("This browser cannot go full screen here; using Focus mode instead.");
      enterFocus();
      return;
    }
    exitFocus();
    root.requestFullscreen().catch(() => {
      setFullscreenError("The browser refused full screen; using Focus mode instead.");
      enterFocus();
    });
  }, [enterFocus, exitFocus, rootRef]);

  const exit = useCallback(() => {
    const root = rootRef.current;
    if (root !== null && document.fullscreenElement === root) {
      void document.exitFullscreen().catch(() => undefined);
    }
    exitFocus();
  }, [exitFocus, rootRef]);

  const mode: SessionViewMode = fullscreen ? "fullscreen" : focused ? "focus" : "normal";

  const toggleFocus = useCallback(() => {
    if (mode === "normal") enterFocus();
    else exit();
  }, [enterFocus, exit, mode]);

  return { mode, enterFocus, enterFullscreen, exit, toggleFocus, fullscreenError };
}
