import { create } from "zustand";

/** Help → About dialog (opened from the footer, the user menu and the command palette). */
export const useAboutStore = create<{ open: boolean; show: () => void; hide: () => void }>(
  (set) => ({
    open: false,
    show: () => {
      set({ open: true });
    },
    hide: () => {
      set({ open: false });
    },
  }),
);
