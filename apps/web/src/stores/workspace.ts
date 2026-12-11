import { create } from "zustand";
import type { DockviewApi } from "dockview-react";

export type PanelKind =
  | "welcome"
  | "server"
  | "device"
  | "devices"
  | "credentials"
  | "myCredentials"
  | "users"
  | "access"
  | "audit"
  | "security"
  | "terminal"
  | "remote"
  | "display"
  | "web"
  | "sftp"
  | "sessions"
  | "services"
  | "settings"
  | "directory"
  | "certificate"
  | "discovery"
  | "vulnscan"
  | "vulnscanResult"
  | "import"
  | "recordings"
  | "recording"
  | "alerts";

export interface OpenPanelRequest {
  id: string;
  component: PanelKind;
  title: string;
  params?: Record<string, unknown>;
}

interface WorkspaceState {
  api: DockviewApi | null;
  setApi: (api: DockviewApi | null) => void;
  /** Focus the panel if it is open, otherwise add it as a new sub-tab. */
  openPanel: (request: OpenPanelRequest) => void;
  closePanel: (id: string) => void;
}

export const useWorkspaceStore = create<WorkspaceState>()((set, get) => ({
  api: null,
  setApi: (api) => {
    set({ api });
  },
  openPanel: ({ id, component, title, params }) => {
    const api = get().api;
    if (!api) return;
    const existing = api.getPanel(id);
    if (existing) {
      if (params) existing.api.updateParameters(params);
      existing.api.setTitle(title);
      existing.api.setActive();
      return;
    }
    api.addPanel({ id, component, title, ...(params ? { params } : {}) });
  },
  closePanel: (id) => {
    get().api?.getPanel(id)?.api.close();
  },
}));
