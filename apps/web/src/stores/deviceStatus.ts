import { create } from "zustand";
import type { DeviceStatus } from "@pitikaconsole/shared";

interface DeviceStatusState {
  byId: Record<string, DeviceStatus>;
  /** Replace everything (initial load from GET /devices/status). */
  replaceAll: (statuses: DeviceStatus[]) => void;
  /** Apply one live update from the control channel. */
  update: (status: DeviceStatus) => void;
}

export const useDeviceStatusStore = create<DeviceStatusState>()((set) => ({
  byId: {},
  replaceAll: (statuses) => {
    set({ byId: Object.fromEntries(statuses.map((status) => [status.deviceId, status])) });
  },
  update: (status) => {
    set((state) => ({ byId: { ...state.byId, [status.deviceId]: status } }));
  },
}));
