import { useSyncExternalStore } from "react";
import { platform } from "../platform";

/**
 * Responsive layout modes. Phone: the device list is a drawer and every sub-tab shares one tab
 * strip (no drag-to-split). Tablet and desktop: sidebar always visible, tabs can be split.
 * Tablet starts at Tailwind's `md` breakpoint so CSS and JS agree.
 */
export type LayoutMode = "phone" | "tablet" | "desktop";

export const BREAKPOINTS = { tablet: 768, desktop: 1024 } as const;

export function layoutModeFor(width: number): LayoutMode {
  if (width < BREAKPOINTS.tablet) return "phone";
  if (width < BREAKPOINTS.desktop) return "tablet";
  return "desktop";
}

const subscribe = (onChange: () => void) => platform.onViewportResize(onChange);
const snapshot = () => layoutModeFor(platform.viewportWidth());

export function useLayoutMode(): LayoutMode {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
