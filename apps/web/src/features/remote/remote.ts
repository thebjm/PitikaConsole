import { REMOTE_STATUS } from "@pitikaconsole/shared";

// Pure helpers for the remote desktop tab (kept out of the component so they are easy to test).

/** X11 keysyms for the key toolbar. */
export const KEYSYM = {
  ctrl: 0xffe3,
  alt: 0xffe9,
  shift: 0xffe1,
  super: 0xffeb,
  delete: 0xffff,
  escape: 0xff1b,
  tab: 0xff09,
  enter: 0xff0d,
  backspace: 0xff08,
  left: 0xff51,
  up: 0xff52,
  right: 0xff53,
  down: 0xff54,
  f11: 0xffc8,
} as const;

export interface KeyAction {
  label: string;
  title: string;
  /** Pressed in order, released in reverse. */
  keys: number[];
}

export const KEY_ACTIONS: KeyAction[] = [
  {
    label: "Ctrl+Alt+Del",
    title: "Send Ctrl+Alt+Del",
    keys: [KEYSYM.ctrl, KEYSYM.alt, KEYSYM.delete],
  },
  { label: "Win", title: "Windows / Super key", keys: [KEYSYM.super] },
  { label: "Esc", title: "Escape", keys: [KEYSYM.escape] },
  { label: "Tab", title: "Tab", keys: [KEYSYM.tab] },
  { label: "Alt+Tab", title: "Switch windows", keys: [KEYSYM.alt, KEYSYM.tab] },
  { label: "←", title: "Left arrow", keys: [KEYSYM.left] },
  { label: "↑", title: "Up arrow", keys: [KEYSYM.up] },
  { label: "↓", title: "Down arrow", keys: [KEYSYM.down] },
  { label: "→", title: "Right arrow", keys: [KEYSYM.right] },
];

/** Keysym for a typed character (X11: Latin-1 as-is, everything else 0x01000000 + code point). */
export function keysymForChar(char: string): number {
  const code = char.codePointAt(0) ?? 0;
  if (code === 0x0a || code === 0x0d) return KEYSYM.enter;
  if (code === 0x09) return KEYSYM.tab;
  if (code >= 0x20 && code <= 0xff) return code;
  return 0x01000000 | code;
}

/** Scale that fits the remote screen inside the tab (never above 1 unless asked). */
export function fitScale(
  hostWidth: number,
  hostHeight: number,
  remoteWidth: number,
  remoteHeight: number,
  allowUpscale = false,
): number {
  if (hostWidth <= 0 || hostHeight <= 0 || remoteWidth <= 0 || remoteHeight <= 0) return 1;
  const scale = Math.min(hostWidth / remoteWidth, hostHeight / remoteHeight);
  return allowUpscale ? scale : Math.min(1, scale);
}

/** The browser's IANA timezone, so the remote session shows local time (RDP). */
export function browserTimezone(): string | null {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return typeof zone === "string" && zone !== "" ? zone : null;
  } catch {
    return null;
  }
}

/** The `data` part of the tunnel URL @pitikaconsole/remote-client appends after "?". */
export function tunnelData(
  token: string,
  width: number,
  height: number,
  timezone: string | null,
): string {
  const params = new URLSearchParams({
    token,
    width: String(Math.max(64, Math.round(width))),
    height: String(Math.max(64, Math.round(height))),
    dpi: "96",
  });
  if (timezone !== null) params.set("timezone", timezone);
  return params.toString();
}

/** Messages for RemoteClient status codes, for people rather than protocol logs. */
export function describeStatus(code: number, message?: string | null): string {
  const detail = message && !/^\d+$/.test(message) ? message : null;
  switch (code) {
    case REMOTE_STATUS.clientUnauthorized:
      return detail ?? "Sign-in failed. Check the username and password on the connection.";
    case REMOTE_STATUS.clientForbidden:
      return detail ?? "The remote computer refused this login.";
    case REMOTE_STATUS.upstreamTimeout:
      return detail ?? "The remote computer did not respond in time.";
    case REMOTE_STATUS.upstreamNotFound:
      return (
        detail ??
        "The remote computer could not be reached. Check the host, port and that it is on."
      );
    case REMOTE_STATUS.upstreamUnavailable:
      return detail ?? "The remote service is unavailable (is engine running?).";
    case REMOTE_STATUS.upstreamError:
      return detail ?? "The remote computer reported an error.";
    case REMOTE_STATUS.serverBusy:
      return detail ?? "The remote computer is busy.";
    case REMOTE_STATUS.sessionClosed:
      return detail ?? "The session was closed.";
    case REMOTE_STATUS.sessionConflict:
      return detail ?? "Someone else took over this remote session.";
    case REMOTE_STATUS.clientBadRequest:
      return detail ?? "The connection settings were rejected. Edit the connection.";
    default:
      return detail ?? `Connection error (code 0x${code.toString(16).padStart(4, "0")}).`;
  }
}

/** Worth an automatic reconnect: the link dropped, not a decision by someone. */
export function isTransientStatus(code: number): boolean {
  return (
    code === REMOTE_STATUS.upstreamTimeout ||
    code === REMOTE_STATUS.upstreamError ||
    code === REMOTE_STATUS.upstreamNotFound ||
    code === REMOTE_STATUS.serverError ||
    code === REMOTE_STATUS.clientTimeout
  );
}

export interface RemoteSize {
  width: number;
  height: number;
}

/** Changes smaller than this (in CSS pixels, both ways) are not worth a remote resize. */
export const RESIZE_MIN_DELTA = 8;

/**
 * The size to ask the remote desktop for, or null to leave it alone. RDP's display-update
 * channel wants an even width (engine rounds down) and 200..8192 px each way; every request
 * makes Windows re-layout the desktop (and has made engine 1.6.0 fall over), so repeats and
 * pixel-level jitter are dropped.
 */
export function nextRemoteSize(
  last: RemoteSize | null,
  width: number,
  height: number,
): RemoteSize | null {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return null;
  }
  const next = {
    width: Math.min(8192, Math.max(200, Math.floor(width / 2) * 2)),
    height: Math.min(8192, Math.max(200, Math.floor(height))),
  };
  if (
    last !== null &&
    Math.abs(next.width - last.width) < RESIZE_MIN_DELTA &&
    Math.abs(next.height - last.height) < RESIZE_MIN_DELTA
  ) {
    return null;
  }
  return next;
}
