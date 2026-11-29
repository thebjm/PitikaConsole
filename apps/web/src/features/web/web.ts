/**
 * Pure helpers for web tabs: mapping between the address bar (the device URL) and the proxy path
 * the frame loads, and the tab's own back / forward history.
 */

/** Messages the proxied page (helper script or escape page) posts to its web tab. */
export interface WebFrameMessage {
  type: "pitika-web";
  kind: "location" | "escape" | "navigate";
  path: string;
  title?: string;
}

export function isWebFrameMessage(data: unknown): data is WebFrameMessage {
  if (typeof data !== "object" || data === null) return false;
  const message = data as Record<string, unknown>;
  return (
    message.type === "pitika-web" &&
    (message.kind === "location" || message.kind === "escape" || message.kind === "navigate") &&
    typeof message.path === "string" &&
    message.path.startsWith("/") &&
    message.path.length < 8192
  );
}

/** "/proxy/<id>/<token>/a/b?c" → "/a/b?c" (the path on the device). */
export function devicePath(proxyBase: string, proxiedPath: string): string {
  if (proxiedPath === proxyBase) return "/";
  if (proxiedPath.startsWith(`${proxyBase}/`)) return proxiedPath.slice(proxyBase.length);
  return proxiedPath;
}

/** Path on the device → path the frame loads. */
export function proxiedPath(proxyBase: string, path: string): string {
  return `${proxyBase}${path.startsWith("/") ? path : `/${path}`}`;
}

/**
 * What the user typed in the address bar → a path on the device, or an error when it points
 * anywhere else (a web tab only ever shows its saved device).
 */
export function addressToPath(
  input: string,
  targetOrigin: string,
): { path: string } | { error: string } {
  const value = input.trim();
  if (value === "") return { error: "Enter an address" };
  if (value.startsWith("/") && !value.startsWith("//")) return { path: value };
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    try {
      url = new URL(`${new URL(targetOrigin).protocol}//${value}`);
    } catch {
      return { error: "Not a valid address" };
    }
  }
  if (url.origin !== targetOrigin) {
    return {
      error: `This tab only opens ${targetOrigin}. Add another connection for other sites.`,
    };
  }
  return { path: `${url.pathname}${url.search}${url.hash}` };
}

export interface NavHistory {
  entries: string[];
  index: number;
}

export const EMPTY_HISTORY: NavHistory = { entries: [], index: -1 };

/**
 * A page reported its address. `expected` is the entry a back / forward / reload of ours was
 * heading to: arriving there just confirms it. Anything else is a new visit (forward entries are
 * dropped, like a browser does).
 */
export function recordVisit(
  history: NavHistory,
  path: string,
  expected: string | null,
): NavHistory {
  if (expected !== null && expected === path) return history;
  if (history.entries[history.index] === path) return history;
  const entries = [...history.entries.slice(0, history.index + 1), path].slice(-100);
  return { entries, index: entries.length - 1 };
}

export function step(history: NavHistory, delta: -1 | 1): NavHistory | null {
  const index = history.index + delta;
  if (index < 0 || index >= history.entries.length) return null;
  return { entries: history.entries, index };
}

/** Sandbox for the frame; must match the server's proxy CSP (never allow-same-origin). */
export const WEB_FRAME_SANDBOX =
  "allow-scripts allow-forms allow-popups allow-modals allow-downloads allow-pointer-lock allow-presentation";
