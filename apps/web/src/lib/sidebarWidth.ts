import { SIDEBAR_WIDTH } from "@pitikaconsole/shared";

/** Arrow keys move the edge by this many pixels. */
export const SIDEBAR_KEY_STEP = 16;

/** Largest width allowed for a window this wide: the fixed maximum or half the window. */
export function maxSidebarWidth(viewportWidth: number): number {
  return Math.max(SIDEBAR_WIDTH.min, Math.min(SIDEBAR_WIDTH.max, Math.floor(viewportWidth / 2)));
}

/** Keep a width between the minimum and the maximum for this window (whole pixels). */
export function clampSidebarWidth(width: number, viewportWidth: number): number {
  if (!Number.isFinite(width)) return SIDEBAR_WIDTH.default;
  return Math.min(maxSidebarWidth(viewportWidth), Math.max(SIDEBAR_WIDTH.min, Math.round(width)));
}
