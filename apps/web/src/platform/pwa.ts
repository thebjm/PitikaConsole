import { create } from "zustand";

/**
 * Service worker registration (production builds only). The worker caches the app shell and
 * hashed static files so the installed app opens fast; it never touches /api, /proxy,
 * WebSockets or any signed-in data (see apps/web/sw/sw.js).
 *
 * When a new version is deployed, the new worker waits; the app shows "New version — Reload",
 * which tells it to take over and reloads the page once it does.
 */
interface PwaState {
  waiting: ServiceWorker | null;
  setWaiting: (worker: ServiceWorker | null) => void;
}

export const usePwaStore = create<PwaState>()((set) => ({
  waiting: null,
  setWaiting: (waiting) => {
    set({ waiting });
  },
}));

export const SW_URL = "/sw.js";

let updateRequested = false;
let reloading = false;

function watch(registration: ServiceWorkerRegistration): void {
  const offer = (worker: ServiceWorker | null) => {
    // Only an update: on the very first install there is no controller yet.
    if (worker && navigator.serviceWorker.controller) usePwaStore.getState().setWaiting(worker);
  };
  offer(registration.waiting);
  registration.addEventListener("updatefound", () => {
    const installing = registration.installing;
    if (!installing) return;
    installing.addEventListener("statechange", () => {
      if (installing.state === "installed") offer(installing);
    });
  });
}

export function registerServiceWorker(): void {
  if (!("serviceWorker" in navigator)) return;
  // Installable only over HTTPS or on localhost; elsewhere the browser refuses quietly.
  if (!window.isSecureContext) return;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    // Reload only when the user pressed Reload (not when a first install takes control).
    if (!updateRequested || reloading) return;
    reloading = true;
    window.location.reload();
  });
  window.addEventListener("load", () => {
    navigator.serviceWorker
      .register(SW_URL, { scope: "/" })
      .then((registration) => {
        watch(registration);
        // Check for a new version every hour while the app stays open.
        setInterval(
          () => {
            void registration.update().catch(() => undefined);
          },
          60 * 60 * 1000,
        );
      })
      .catch(() => {
        // No offline shell; the app works the same without it.
      });
  });
}

/** Tell the waiting worker to take over; the controllerchange listener reloads the page. */
export function applyUpdate(): void {
  const worker = usePwaStore.getState().waiting;
  if (!worker) return;
  updateRequested = true;
  worker.postMessage({ type: "SKIP_WAITING" });
}
