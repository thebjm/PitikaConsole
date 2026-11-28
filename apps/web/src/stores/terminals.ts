import { create } from "zustand";
import type { TunnelPhase } from "../features/ssh/tunnel";

/** Live SSH sub-tabs in this browser tab, for the status bar and the Files buttons. */
export interface OpenTerminal {
  panelId: string;
  title: string;
  phase: TunnelPhase;
  sessionId: string | null;
}

interface TerminalsState {
  byPanel: Record<string, OpenTerminal>;
  upsert: (terminal: OpenTerminal) => void;
  remove: (panelId: string) => void;
}

export const useTerminalsStore = create<TerminalsState>()((set) => ({
  byPanel: {},
  upsert: (terminal) => {
    set((state) => ({ byPanel: { ...state.byPanel, [terminal.panelId]: terminal } }));
  },
  remove: (panelId) => {
    set((state) => ({
      byPanel: Object.fromEntries(Object.entries(state.byPanel).filter(([id]) => id !== panelId)),
    }));
  },
}));

export function countActive(byPanel: Record<string, OpenTerminal>): number {
  return Object.values(byPanel).filter((t) => t.phase !== "closed" && t.phase !== "idle").length;
}
