import { StrictMode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Workspace } from "../workspace/Workspace";
import { useWorkspaceStore } from "../../stores/workspace";
import { useTerminalsStore } from "../../stores/terminals";
import { useSessionViewStore } from "../../stores/sessionView";
import { mockApi } from "../../test/fakeApi";
import { breadcrumbs } from "./paths";

const SESSION_ID = "11111111-1111-4111-8111-111111111111";
const createdSession = {
  session: {
    id: SESSION_ID,
    protocol: "ssh",
    connectionId: "22222222-2222-4222-8222-222222222222",
    deviceId: "33333333-3333-4333-8333-333333333333",
    deviceName: "pve-01",
    host: "192.168.77.10",
    port: 22,
    userId: "44444444-4444-4444-8444-444444444444",
    username: "admin",
    state: "pending",
    createdAt: "2026-11-28T15:00:00.000Z",
    readyAt: null,
    jumpHost: null,
    sftpOpen: false,
  },
  token: "t".repeat(43),
  expiresAt: "2026-11-28T15:00:30.000Z",
};

class FakeSocket extends EventTarget {
  static all: FakeSocket[] = [];
  static readonly OPEN = 1;
  readyState = 0;
  binaryType = "blob";
  readonly sent: unknown[] = [];
  constructor(readonly url: string) {
    super();
    FakeSocket.all.push(this);
  }
  send(data: unknown): void {
    this.sent.push(data);
  }
  close(): void {
    this.readyState = 3;
  }
  open(): void {
    this.readyState = 1;
    this.dispatchEvent(new Event("open"));
  }
  control(data: unknown): void {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(data) }));
  }
}

function renderWorkspace() {
  render(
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
  FakeSocket.all = [];
  vi.stubGlobal("WebSocket", FakeSocket);
  useTerminalsStore.setState({ byPanel: {} });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("TerminalPanel", () => {
  it("opens exactly one session under StrictMode, asks about the host key and shows Connected", async () => {
    mockApi({ "POST /api/v1/sessions": () => ({ status: 201, body: createdSession }) });
    renderWorkspace();
    await waitFor(() => {
      expect(useWorkspaceStore.getState().api).not.toBeNull();
    });
    act(() => {
      useWorkspaceStore.getState().openPanel({
        id: "terminal:test",
        component: "terminal",
        title: "SSH: pve-01",
        params: { connectionId: createdSession.session.connectionId, label: "pve-01" },
      });
    });
    await waitFor(() => {
      expect(FakeSocket.all).toHaveLength(1);
    });
    const fetches = vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "POST");
    expect(fetches).toHaveLength(1);

    const socket = FakeSocket.all[0];
    if (!socket) throw new Error("no socket");
    act(() => {
      socket.open();
      socket.control({
        type: "hostkey.prompt",
        role: "target",
        host: "192.168.77.10",
        port: 22,
        algorithm: "ssh-ed25519",
        fingerprint: "SHA256:fingerprint-to-check",
      });
    });
    expect(await screen.findByText("SHA256:fingerprint-to-check")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Trust and connect" }));
    expect(socket.sent).toContain(JSON.stringify({ type: "hostkey.answer", accept: true }));

    act(() => {
      socket.control({ type: "status", state: "ready" });
    });
    expect(await screen.findByTestId("terminal-status")).toHaveTextContent("Connected");
    expect(screen.getByRole("button", { name: "Files" })).toBeEnabled();
    expect(Object.values(useTerminalsStore.getState().byPanel)).toEqual([
      expect.objectContaining({ phase: "ready", sessionId: SESSION_ID }),
    ]);

    // Focus mode: the toolbar gives way to the floating bar; Exit brings it back.
    await userEvent.click(screen.getByRole("button", { name: "Focus" }));
    expect(screen.getByTestId("terminal-panel")).toHaveAttribute("data-view-mode", "focus");
    expect(useSessionViewStore.getState().focusPanelId).toBe("terminal:test");
    expect(screen.getByTestId("terminal-status")).not.toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Exit focus" }));
    expect(screen.getByTestId("terminal-panel")).toHaveAttribute("data-view-mode", "normal");
    expect(useSessionViewStore.getState().focusPanelId).toBeNull();
  });

  it("shows a clear error when the host key changed", async () => {
    mockApi({ "POST /api/v1/sessions": () => ({ status: 201, body: createdSession }) });
    renderWorkspace();
    await waitFor(() => {
      expect(useWorkspaceStore.getState().api).not.toBeNull();
    });
    act(() => {
      useWorkspaceStore.getState().openPanel({
        id: "terminal:mismatch",
        component: "terminal",
        title: "SSH",
        params: { connectionId: createdSession.session.connectionId },
      });
    });
    await waitFor(() => {
      expect(FakeSocket.all).toHaveLength(1);
    });
    const socket = FakeSocket.all[0];
    if (!socket) throw new Error("no socket");
    act(() => {
      socket.open();
      socket.control({
        type: "error",
        code: "hostkey_mismatch",
        message: "The host key of 192.168.77.10:22 CHANGED.",
        expected: "SHA256:old",
        received: "SHA256:new",
      });
      const event = new Event("close") as Event & { code: number };
      Object.defineProperty(event, "code", { value: 4500 });
      socket.dispatchEvent(event);
    });
    const alert = (await screen.findAllByRole("alert")).find((el) =>
      el.textContent.includes("Host key changed"),
    );
    if (!alert) throw new Error("no mismatch alert");
    expect(alert).toHaveTextContent("Host key changed");
    expect(alert).toHaveTextContent("SHA256:old");
    expect(alert).toHaveTextContent("SHA256:new");
    expect(screen.getByRole("button", { name: "Reconnect" })).toBeInTheDocument();
  });
});

describe("SftpPanel", () => {
  it("builds breadcrumbs for absolute paths", () => {
    expect(breadcrumbs("/")).toEqual([{ name: "/", path: "/" }]);
    expect(breadcrumbs("/home/alice")).toEqual([
      { name: "/", path: "/" },
      { name: "home", path: "/home" },
      { name: "alice", path: "/home/alice" },
    ]);
  });

  it("lists the remote home and asks before deleting", async () => {
    let deleted: unknown = null;
    mockApi({
      "GET /api/v1/sftp/limits": { maxUploadBytes: 1024, maxDownloadBytes: 2048 },
      [`GET /api/v1/sftp/${SESSION_ID}/list`]: {
        path: "/home/alice",
        parent: "/home",
        truncated: false,
        entries: [
          {
            name: "docs",
            path: "/home/alice/docs",
            type: "directory",
            size: 0,
            modifiedAt: null,
            permissions: "rwxr-xr-x",
          },
          {
            name: "notes.txt",
            path: "/home/alice/notes.txt",
            type: "file",
            size: 2048,
            modifiedAt: "2026-11-28T10:00:00.000Z",
            permissions: "rw-r--r--",
          },
        ],
      },
      [`POST /api/v1/sftp/${SESSION_ID}/delete`]: (body: unknown) => {
        deleted = body;
        return { body: { ok: true, path: "/home/alice/notes.txt" } };
      },
    });
    renderWorkspace();
    await waitFor(() => {
      expect(useWorkspaceStore.getState().api).not.toBeNull();
    });
    act(() => {
      useWorkspaceStore.getState().openPanel({
        id: `sftp:${SESSION_ID}`,
        component: "sftp",
        title: "Files",
        params: { sessionId: SESSION_ID },
      });
    });
    expect(await screen.findByText("notes.txt")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "docs" })).toBeInTheDocument();
    expect(screen.getByText("2.0 KiB")).toBeInTheDocument();

    const confirm = vi
      .spyOn(window, "confirm")
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true);
    const deleteButtons = screen.getAllByRole("button", { name: "Delete" });
    await userEvent.click(deleteButtons[1] as HTMLElement);
    expect(deleted).toBeNull();
    await userEvent.click(deleteButtons[1] as HTMLElement);
    await waitFor(() => {
      expect(deleted).toEqual({ path: "/home/alice/notes.txt", confirm: true });
    });
    expect(confirm).toHaveBeenCalledTimes(2);
  });
});
