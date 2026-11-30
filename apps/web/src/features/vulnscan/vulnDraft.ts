import { create } from "zustand";

export interface VulnDraftAddress {
  host: string;
  ports: number[];
}

interface VulnDraftState {
  /** Addresses handed over from a discovery scan, picked up by the Vulnerability scan tab. */
  addresses: VulnDraftAddress[];
  /** Bumped on every hand-over so an already-open tab picks up the new selection. */
  version: number;
  setAddresses: (addresses: VulnDraftAddress[]) => void;
}

export const useVulnDraftStore = create<VulnDraftState>((set) => ({
  addresses: [],
  version: 0,
  setAddresses: (addresses) => {
    set((state) => ({ addresses, version: state.version + 1 }));
  },
}));
