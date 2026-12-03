import { useEffect, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from "react";
import { SIDEBAR_WIDTH } from "@pitikaconsole/shared";
import { SIDEBAR_KEY_STEP, clampSidebarWidth, maxSidebarWidth } from "../lib/sidebarWidth";

interface Props {
  /** Current (clamped) width. */
  width: number;
  viewportWidth: number;
  /** Live change while dragging (not saved yet). */
  onPreview: (width: number | null) => void;
  /** Final width to save; null = back to the default. */
  onCommit: (width: number | null) => void;
}

/**
 * Drag handle on the sidebar's right edge. Mouse/touch drag, double-click to reset, and
 * Left/Right/Home/End from the keyboard. While dragging, a full-window layer sits above the tabs
 * so terminals, remote screens and web-UI iframes don't take the pointer.
 */
export function SidebarResizer({ width, viewportWidth, onPreview, onCommit }: Props) {
  const [dragging, setDragging] = useState(false);
  const drag = useRef<{ startX: number; startWidth: number; last: number } | null>(null);
  // Latest props for the window listeners, without re-subscribing on every move.
  const latest = useRef({ viewportWidth, onPreview, onCommit });
  useEffect(() => {
    latest.current = { viewportWidth, onPreview, onCommit };
  });

  useEffect(() => {
    if (!dragging) return;
    const onMove = (event: PointerEvent) => {
      const state = drag.current;
      if (!state) return;
      const next = clampSidebarWidth(
        state.startWidth + event.clientX - state.startX,
        latest.current.viewportWidth,
      );
      state.last = next;
      latest.current.onPreview(next);
    };
    const onEnd = () => {
      const state = drag.current;
      drag.current = null;
      setDragging(false);
      // A plain click (no movement) saves nothing.
      if (state && state.last !== state.startWidth) latest.current.onCommit(state.last);
      latest.current.onPreview(null);
    };
    const previousSelect = document.body.style.userSelect;
    document.body.style.userSelect = "none";
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onEnd);
    window.addEventListener("pointercancel", onEnd);
    return () => {
      document.body.style.userSelect = previousSelect;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onEnd);
      window.removeEventListener("pointercancel", onEnd);
    };
  }, [dragging]);

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    drag.current = { startX: event.clientX, startWidth: width, last: width };
    setDragging(true);
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    let next: number | null;
    switch (event.key) {
      case "ArrowLeft":
        next = width - SIDEBAR_KEY_STEP;
        break;
      case "ArrowRight":
        next = width + SIDEBAR_KEY_STEP;
        break;
      case "Home":
        next = SIDEBAR_WIDTH.min;
        break;
      case "End":
        next = maxSidebarWidth(viewportWidth);
        break;
      default:
        return;
    }
    event.preventDefault();
    onCommit(clampSidebarWidth(next, viewportWidth));
  };

  return (
    <>
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize device list"
        aria-valuenow={width}
        aria-valuemin={SIDEBAR_WIDTH.min}
        aria-valuemax={maxSidebarWidth(viewportWidth)}
        tabIndex={0}
        title="Drag to resize · double-click to reset"
        data-testid="sidebar-resizer"
        data-dragging={dragging ? "true" : undefined}
        onPointerDown={onPointerDown}
        onDoubleClick={() => {
          onCommit(null);
        }}
        onKeyDown={onKeyDown}
        className="group relative z-10 -mx-1 hidden w-2 shrink-0 cursor-col-resize touch-none outline-none md:block"
      >
        <span
          aria-hidden="true"
          className={`absolute inset-y-0 left-1/2 w-0.5 -translate-x-1/2 transition-colors group-hover:bg-sky-500/60 group-focus-visible:bg-sky-500 ${dragging ? "bg-sky-500" : "bg-transparent"}`}
        />
      </div>
      {dragging ? (
        <div
          aria-hidden="true"
          data-testid="sidebar-resize-overlay"
          className="fixed inset-0 z-50 cursor-col-resize select-none"
        />
      ) : null}
    </>
  );
}
