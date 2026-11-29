import { StrictMode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PREFERENCES } from "@pitikaconsole/shared";
import { sanitizeLayout } from "../../lib/tabRestore";
import { usePreferencesStore } from "../../stores/preferences";
import { useWorkspaceStore } from "../../stores/workspace";
import { SessionContext } from "../../lib/session";
import { adminSession, mockApi } from "../../test/fakeApi";
import { Workspace } from "./Workspace";

describe("Workspace", () => {
  it("keeps the dockview API available after a StrictMode remount", async () => {
    render(
      <StrictMode>
        <QueryClientProvider client={new QueryClient()}>
          <div style={{ width: 800, height: 600 }}>
            <Workspace />
          </div>
        </QueryClientProvider>
      </StrictMode>,
    );

    await waitFor(() => {
      expect(useWorkspaceStore.getState().api).not.toBeNull();
    });

    const api = useWorkspaceStore.getState().api;
    act(() => {
      useWorkspaceStore
        .getState()
        .openPanel({ id: "server", component: "server", title: "Server" });
    });
    expect(api?.getPanel("server")).toBeDefined();
  });

  describe("tab restore", () => {
    afterEach(() => {
      usePreferencesStore.getState().reset();
      vi.unstubAllGlobals();
    });

    function mount() {
      render(
        <StrictMode>
          <QueryClientProvider client={new QueryClient()}>
            <SessionContext.Provider value={adminSession}>
              <div style={{ width: 800, height: 600 }}>
                <Workspace />
              </div>
            </SessionContext.Provider>
          </QueryClientProvider>
        </StrictMode>,
      );
    }

    function seed(restoreTabs: boolean) {
      const layout = sanitizeLayout(
        {
          grid: {
            root: {
              type: "branch",
              size: 800,
              data: [
                {
                  type: "leaf",
                  size: 800,
                  data: { id: "1", views: ["audit", "ssh:c1"], activeView: "audit" },
                },
              ],
            },
            width: 800,
            height: 600,
            orientation: "HORIZONTAL",
          },
          panels: {
            audit: { id: "audit", contentComponent: "audit", title: "Audit log" },
            "ssh:c1": {
              id: "ssh:c1",
              contentComponent: "terminal",
              title: "SSH · nas",
              params: { connectionId: "c1" },
            },
          },
        },
        "2026-11-29T10:00:00.000Z",
      );
      usePreferencesStore.setState({
        userId: "u1",
        status: "ready",
        prefs: { ...DEFAULT_PREFERENCES, restoreTabs, layout },
      });
    }

    it("brings saved tabs back, connections as placeholders, without connecting", async () => {
      const fetchMock = mockApi({ "GET /api/v1/audit": { items: [], nextCursor: null } });
      seed(true);
      mount();
      await waitFor(() => {
        expect(
          useWorkspaceStore
            .getState()
            .api?.panels.map((p) => p.id)
            .sort(),
        ).toEqual(["audit", "restore:ssh:c1"]);
      });
      const api = useWorkspaceStore.getState().api;
      expect(api?.getPanel("restore:ssh:c1")?.api.component).toBe("restore");
      expect(api?.getPanel("welcome")).toBeUndefined();
      // Nothing asked the server for a session ticket.
      expect(fetchMock.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
    });

    it("starts with Welcome when restoring is turned off", async () => {
      mockApi({});
      seed(false);
      mount();
      await waitFor(() => {
        expect(useWorkspaceStore.getState().api?.panels.map((p) => p.id)).toEqual(["welcome"]);
      });
    });
  });
});
