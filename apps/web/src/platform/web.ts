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
    onDarkSchemeChange: (listener) => {
      const query = window.matchMedia("(prefers-color-scheme: dark)");
      const onChange = (event: MediaQueryListEvent) => {
        listener(event.matches);
      };
      query.addEventListener("change", onChange);
      return () => {
        query.removeEventListener("change", onChange);
      };
    },
    onViewportResize: (listener) => {
      const onResize = () => {
        listener(window.innerWidth);
      };
      window.addEventListener("resize", onResize);
      return () => {
        window.removeEventListener("resize", onResize);
      };
    },
    viewportWidth: () => window.innerWidth,
    storage: browserStorage(),
    clipboard: {
      readText: async () => {
        if (!("clipboard" in navigator)) throw new Error("Clipboard is not available here.");
        return navigator.clipboard.readText();
      },
      writeText: async (text) => {
        if (!("clipboard" in navigator)) throw new Error("Clipboard is not available here.");
        await navigator.clipboard.writeText(text);
      },
    },
    download: (url) => {
      const link = document.createElement("a");
      link.href = url;
      link.rel = "noopener";
      link.download = "";
      document.body.appendChild(link);
      link.click();
      link.remove();
    },
  };
}
