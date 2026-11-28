import { StrictMode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { useWorkspaceStore } from "../../stores/workspace";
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
});
