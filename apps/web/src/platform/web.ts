import type { KeyValueStorage, Platform } from "./types";

function browserStorage(): KeyValueStorage {
  const memory = new Map<string, string>();
  const local = (): Storage | null => {
    try {
      return window.localStorage;
    } catch {
      return null; // Private mode or storage disabled: fall back to memory.
    }
  };
  return {
    get: (key) => local()?.getItem(key) ?? memory.get(key) ?? null,
    set: (key, value) => {
      memory.set(key, value);
      try {
        local()?.setItem(key, value);
      } catch {
        // Quota or privacy errors: the in-memory copy still works for this session.
      }
    },
    remove: (key) => {
      memory.delete(key);
      local()?.removeItem(key);
    },
  };
}

function readServerUrlMeta(): string {
  const fromEnv: unknown = import.meta.env.VITE_PITIKA_SERVER_URL;
  if (typeof fromEnv === "string" && fromEnv.trim() !== "") return fromEnv.trim();
  const meta = document.querySelector<HTMLMetaElement>('meta[name="pitika-server-url"]');
  return meta?.content.trim() ?? "";
}

export function createWebPlatform(): Platform {
  return {
    kind: "web",
    getServerBaseUrl: readServerUrlMeta,
    getPageOrigin: () => window.location.origin,
    isStandalone: () => window.matchMedia("(display-mode: standalone)").matches,
    prefersDarkScheme: () => window.matchMedia("(prefers-color-scheme: dark)").matches,
    storage: browserStorage(),
  };
}
