import { create } from "zustand";

interface SessionViewState {
  /**
   * The session sub-tab shown in Focus mode, or null. While set, the app shell hides its
   * header, sidebar, banners, status bar and the dockview tab strip so the session fills the
   * browser window.
   */
  focusPanelId: string | null;
  setFocusPanel: (id: string | null) => void;
  /** Leave Focus mode only if `id` is the panel that holds it (safe from stale cleanups). */
  releaseFocus: (id: string) => void;
}

export const useSessionViewStore = create<SessionViewState>()((set, get) => ({
  focusPanelId: null,
  setFocusPanel: (id) => {
    set({ focusPanelId: id });
  },
  releaseFocus: (id) => {
    if (get().focusPanelId === id) set({ focusPanelId: null });
  },
}));
