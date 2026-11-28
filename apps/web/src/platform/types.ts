/** Minimal key/value persistence the UI may use. Never used for secrets. */
export interface KeyValueStorage {
  get: (key: string) => string | null;
  set: (key: string, value: string) => void;
  remove: (key: string) => void;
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
  storage: KeyValueStorage;
}
