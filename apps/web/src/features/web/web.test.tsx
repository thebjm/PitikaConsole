import { StrictMode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Workspace } from "../workspace/Workspace";
import { useWorkspaceStore } from "../../stores/workspace";
import { useTerminalsStore } from "../../stores/terminals";
import { useSessionViewStore } from "../../stores/sessionView";
import { mockApi } from "../../test/fakeApi";
import {
  EMPTY_HISTORY,
  WEB_FRAME_SANDBOX,
  addressToPath,
  devicePath,
  isWebFrameMessage,
  recordVisit,
  step,
} from "./web";

const CONNECTION_ID = "0190a0a0-0000-7000-8000-000000000601";
const SESSION_ID = "0190a0a0-0000-7000-8000-000000000701";
const BASE = `/proxy/${CONNECTION_ID}/tok_abcdefghijklmnopqrstuvwxyz0123456789ABCD`;

describe("web tab helpers", () => {
  it("maps proxy paths and address bar input", () => {
    expect(devicePath(BASE, `${BASE}/a?b=1`)).toBe("/a?b=1");
    expect(devicePath(BASE, BASE)).toBe("/");
    expect(addressToPath("/status", "https://192.168.1.1")).toEqual({ path: "/status" });
    expect(addressToPath("https://192.168.1.1/x?y#z", "https://192.168.1.1")).toEqual({
      path: "/x?y#z",
    });
    expect(addressToPath("192.168.1.1/x", "https://192.168.1.1")).toEqual({ path: "/x" });
    expect(addressToPath("https://evil.example/", "https://192.168.1.1")).toHaveProperty("error");
    expect(addressToPath("//evil.example/", "https://192.168.1.1")).toHaveProperty("error");
    expect(addressToPath("http://192.168.1.1/", "https://192.168.1.1")).toHaveProperty("error");
    expect(addressToPath("", "https://192.168.1.1")).toHaveProperty("error");
  });

  it("keeps its own back / forward history", () => {
    let h = recordVisit(EMPTY_HISTORY, "/", null);
    h = recordVisit(h, "/a", null);
    h = recordVisit(h, "/b", null);
    expect(h).toEqual({ entries: ["/", "/a", "/b"], index: 2 });
    const back = step(h, -1);
    expect(back?.index).toBe(1);
    // Arriving where we were heading does not add an entry.
    expect(recordVisit(back ?? h, "/a", "/a")).toEqual(back);
    // A new visit after going back drops the forward entries.
    expect(recordVisit(back ?? h, "/c", null)).toEqual({ entries: ["/", "/a", "/c"], index: 2 });
    expect(step(h, 1)).toBeNull();
    expect(step(EMPTY_HISTORY, -1)).toBeNull();
  });

  it("accepts only well-formed frame messages", () => {
    expect(isWebFrameMessage({ type: "pitika-web", kind: "location", path: "/x" })).toBe(true);
    expect(isWebFrameMessage({ type: "pitika-web", kind: "location", path: "x" })).toBe(false);
    expect(isWebFrameMessage({ type: "pitika-web", kind: "eval", path: "/x" })).toBe(false);
    expect(isWebFrameMessage("pitika-web")).toBe(false);
  });

  it("never gives the frame the same origin", () => {
    expect(WEB_FRAME_SANDBOX).not.toContain("allow-same-origin");
    expect(WEB_FRAME_SANDBOX).not.toContain("allow-top-navigation");
  });
});

const created = {
  session: {
    id: SESSION_ID,
    protocol: "web",
    connectionId: CONNECTION_ID,
    deviceId: "0190a0a0-0000-7000-8000-000000000301",
    deviceName: "router",
    host: "192.168.1.1",
    port: 443,
    userId: "0190a0a0-0000-7000-8000-0000000000aa",
    username: "admin",
    state: "ready",
    createdAt: "2026-11-28T15:00:00.000Z",
    readyAt: "2026-11-28T15:00:00.000Z",
    jumpHost: null,
    sftpOpen: false,
  },
  token: "tok_abcdefghijklmnopqrstuvwxyz0123456789ABCD",
  expiresAt: "2026-11-28T17:00:00.000Z",
  web: { proxyBase: BASE, startPath: "/admin/", targetOrigin: "https://192.168.1.1" },
};

function renderWorkspace() {
  return render(
    <StrictMode>
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <div style={{ width: 900, height: 600 }}>
          <Workspace />
        </div>
      </QueryClientProvider>
    </StrictMode>,
  );
}

beforeEach(() => {
  useSessionViewStore.setState({ focusPanelId: null });
  useTerminalsStore.setState({ byPanel: {} });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("WebPanel", () => {
  it("opens one web session under StrictMode, frames it sandboxed, and closes it with the tab", async () => {
    const closeSpy = vi.fn(() => ({ status: 204 }));
    mockApi({
      "POST /api/v1/sessions": () => ({ status: 201, body: created }),
      [`DELETE /api/v1/sessions/${SESSION_ID}`]: closeSpy,
    });
    renderWorkspace();
    await waitFor(() => {
      expect(useWorkspaceStore.getState().api).not.toBeNull();
    });
    act(() => {
      useWorkspaceStore.getState().openPanel({
        id: "web:test",
        component: "web",
        title: "Web: router",
        params: { connectionId: CONNECTION_ID, label: "router" },
      });
    });
    const frame = await screen.findByTitle("router web page");
    expect(frame).toHaveAttribute("src", `${BASE}/admin/`);
    expect(frame).toHaveAttribute("sandbox", WEB_FRAME_SANDBOX);
    expect(frame).toHaveAttribute("referrerpolicy", "no-referrer");
    // Dark-mode pages must not render white-on-white: the frame backdrop follows the theme.
    expect(frame).toHaveClass("bg-[Canvas]");
    expect(frame).not.toHaveClass("bg-white");
    const posts = vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "POST");
    expect(posts).toHaveLength(1);
    const address = screen.getByLabelText("Address");
    expect(address).toHaveValue("https://192.168.1.1/admin/");

    // The page reports where it is; the address bar follows. Messages from elsewhere are ignored.
    const source = (frame as HTMLIFrameElement).contentWindow;
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { type: "pitika-web", kind: "location", path: `${BASE}/status?x=1`, title: "S" },
          source,
          origin: "null",
        }),
      );
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { type: "pitika-web", kind: "location", path: `${BASE}/spoofed` },
          source: window,
        }),
      );
    });
    expect(address).toHaveValue("https://192.168.1.1/status?x=1");

    // Other origins are refused in the address bar.
    await userEvent.clear(address);
    await userEvent.type(address, "https://evil.example/");
    fireEvent.keyDown(address, { key: "Enter" });
    expect(await screen.findByText(/only opens https:\/\/192\.168\.1\.1/)).toHaveAttribute(
      "role",
      "alert",
    );

    expect(Object.values(useTerminalsStore.getState().byPanel)).toEqual([
      expect.objectContaining({ phase: "ready", sessionId: SESSION_ID }),
    ]);
    act(() => {
      useWorkspaceStore.getState().api?.getPanel("web:test")?.api.close();
    });
    await waitFor(() => {
      expect(closeSpy).toHaveBeenCalledTimes(1);
    });
    expect(useTerminalsStore.getState().byPanel).toEqual({});
  });

  it("shows the server's error when the tab cannot open", async () => {
    mockApi({
      "POST /api/v1/sessions": () => ({
        status: 423,
        body: { error: { code: "vault_locked", message: "The vault is locked." } },
      }),
    });
    renderWorkspace();
    await waitFor(() => {
      expect(useWorkspaceStore.getState().api).not.toBeNull();
    });
    act(() => {
      useWorkspaceStore.getState().openPanel({
        id: "web:err",
        component: "web",
        title: "Web: router",
        params: { connectionId: CONNECTION_ID, label: "router" },
      });
    });
    expect(await screen.findByText("The vault is locked.")).toHaveAttribute("role", "alert");
    expect(screen.getByRole("button", { name: "Reopen" })).toBeInTheDocument();
  });
});
