/** Minimal key/value persistence the UI may use. Never used for secrets. */
export interface KeyValueStorage {
  get: (key: string) => string | null;
  set: (key: string, value: string) => void;
  remove: (key: string) => void;
}

/** Clipboard access; browsers only allow it from a user gesture on a secure origin. */
export interface ClipboardAccess {
  readText: () => Promise<string>;
  writeText: (text: string) => Promise<void>;
}

/**
 * Everything the UI needs from its host environment. The web build implements it with browser
 * APIs; a future Tauri or Capacitor wrapper supplies its own implementation, and nothing outside
 * src/platform/ touches window, document or browser storage directly for these concerns.
 */
export interface Platform {
  readonly kind: "web";
  /** Base URL of the PitikaConsole server; "" means the page's own origin. */
  getServerBaseUrl: () => string;
  /** Origin of the running UI, used to build same-origin WebSocket URLs. */
  getPageOrigin: () => string;
  /** True when launched as an installed PWA (or, later, inside a native shell). */
  isStandalone: () => boolean;
  prefersDarkScheme: () => boolean;
  /** Call `listener` when the OS switches between light and dark; returns an unsubscribe. */
  onDarkSchemeChange: (listener: (dark: boolean) => void) => () => void;
  /** Call `listener` when the viewport width changes; returns an unsubscribe. */
  onViewportResize: (listener: (width: number) => void) => () => void;
  viewportWidth: () => number;
  storage: KeyValueStorage;
  clipboard: ClipboardAccess;
  /** Start a browser download of a same-origin URL (the session cookie goes with it). */
  download: (url: string) => void;
}
