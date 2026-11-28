import { create } from "zustand";

export type ControlChannelStatus = "connecting" | "open" | "reconnecting" | "closed";

interface ControlChannelState {
  status: ControlChannelStatus;
  /** Round-trip time of the last ping, in milliseconds. */
  latencyMs: number | null;
  setStatus: (status: ControlChannelStatus) => void;
  setLatency: (latencyMs: number) => void;
}

export const useControlChannelStore = create<ControlChannelState>()((set) => ({
  status: "connecting",
  latencyMs: null,
  setStatus: (status) => {
    set(status === "open" ? { status } : { status, latencyMs: null });
  },
  setLatency: (latencyMs) => {
    set({ latencyMs });
  },
}));
