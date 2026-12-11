/**
 * Browser key → X11 keysym. Keysyms are the public numbers from the X Window System protocol
 * (keysymdef), used here as a stable, platform-neutral way to name keys. Printable characters
 * map to Latin-1 keysyms when they fit and to Unicode keysyms (0x01000000 + code point) otherwise.
 */
const NAMED: Readonly<Record<string, number>> = {
  Backspace: 0xff08,
  Tab: 0xff09,
  Enter: 0xff0d,
  Pause: 0xff13,
  ScrollLock: 0xff14,
  Escape: 0xff1b,
  Delete: 0xffff,
  Home: 0xff50,
  ArrowLeft: 0xff51,
  ArrowUp: 0xff52,
  ArrowRight: 0xff53,
  ArrowDown: 0xff54,
  PageUp: 0xff55,
  PageDown: 0xff56,
  End: 0xff57,
  Insert: 0xff63,
  PrintScreen: 0xff61,
  ContextMenu: 0xff67,
  NumLock: 0xff7f,
  CapsLock: 0xffe5,
  F1: 0xffbe,
  F2: 0xffbf,
  F3: 0xffc0,
  F4: 0xffc1,
  F5: 0xffc2,
  F6: 0xffc3,
  F7: 0xffc4,
  F8: 0xffc5,
  F9: 0xffc6,
  F10: 0xffc7,
  F11: 0xffc8,
  F12: 0xffc9,
  AltGraph: 0xfe03,
};

/** Modifiers differ left/right, which only `code` tells apart. */
const BY_CODE: Readonly<Record<string, number>> = {
  ShiftLeft: 0xffe1,
  ShiftRight: 0xffe2,
  ControlLeft: 0xffe3,
  ControlRight: 0xffe4,
  MetaLeft: 0xffeb,
  MetaRight: 0xffec,
  AltLeft: 0xffe9,
  AltRight: 0xffea,
  NumpadEnter: 0xff8d,
};

export const KEYSYM = {
  shiftLeft: 0xffe1,
  controlLeft: 0xffe3,
  altLeft: 0xffe9,
  metaLeft: 0xffeb,
  delete: 0xffff,
  escape: 0xff1b,
  tab: 0xff09,
} as const;

/** Keysym for a printable character (one code point). */
export function keysymForChar(char: string): number | null {
  const code = char.codePointAt(0);
  if (code === undefined || char.length !== (code > 0xffff ? 2 : 1)) return null;
  if (code < 0x20 || (code >= 0x7f && code < 0xa0)) return null;
  if (code <= 0xff) return code;
  return 0x01000000 + code;
}

/** Keysym for a KeyboardEvent-like value, or null when the key has no keysym (e.g. "Dead"). */
export function keysymFor(event: { key: string; code: string }): number | null {
  const byCode = BY_CODE[event.code];
  if (byCode !== undefined) return byCode;
  const named = NAMED[event.key];
  if (named !== undefined) return named;
  if (event.key === "Shift") return 0xffe1;
  if (event.key === "Control") return 0xffe3;
  if (event.key === "Alt") return 0xffe9;
  if (event.key === "Meta") return 0xffeb;
  return keysymForChar(event.key);
}
