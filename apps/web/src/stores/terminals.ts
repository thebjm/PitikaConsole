import { create } from "zustand";
import type { TunnelPhase } from "../features/ssh/tunnel";

/** Live session sub-tabs in this browser tab, for the status bar and the Files buttons. */
export type SessionKind = "ssh" | "rdp" | "vnc" | "telnet" | "web";

export interface OpenTerminal {
  panelId: string;
  kind: SessionKind;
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

const KIND_LABEL: Record<SessionKind, string> = {
  ssh: "SSH",
  rdp: "RDP",
  vnc: "VNC",
  telnet: "Telnet",
  web: "web",
};

/** "No active sessions", "1 active web session", "3 active sessions (1 SSH, 2 web)". */
export function activeSessionsLabel(byPanel: Record<string, OpenTerminal>): string {
  const active = Object.values(byPanel).filter((t) => t.phase !== "closed" && t.phase !== "idle");
  if (active.length === 0) return "No active sessions";
  const counts = new Map<SessionKind, number>();
  for (const t of active) counts.set(t.kind, (counts.get(t.kind) ?? 0) + 1);
  if (counts.size === 1) {
    const [kind] = counts.keys();
    return `${String(active.length)} active ${KIND_LABEL[kind as SessionKind]} session${active.length === 1 ? "" : "s"}`;
  }
  const parts = [...counts.entries()].map(([kind, n]) => `${String(n)} ${KIND_LABEL[kind]}`);
  return `${String(active.length)} active sessions (${parts.join(", ")})`;
}
