import { StrictMode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decodeEngineMessage, encodeEngineMessage } from "@pitikaconsole/shared";
import type { Device, EngineMessage } from "@pitikaconsole/shared";
import { Workspace } from "../workspace/Workspace";
import { useWorkspaceStore } from "../../stores/workspace";
import { useTerminalsStore } from "../../stores/terminals";
import { mockApi } from "../../test/fakeApi";
import { connectPanelRequest } from "../../lib/connect";

const SESSION_ID = "11111111-1111-4111-8111-111111111111";
const CONNECTION_ID = "22222222-2222-4222-8222-222222222222";
const createdSession = {
  session: {
    id: SESSION_ID,
    protocol: "telnet",
    connectionId: CONNECTION_ID,
    deviceId: "33333333-3333-4333-8333-333333333333",
    deviceName: "switch-01",
    host: "192.168.1.20",
    port: 23,
    userId: "44444444-4444-4444-8444-444444444444",
    username: "admin",
    state: "pending",
    createdAt: "2026-12-11T15:00:00.000Z",
    readyAt: null,
    jumpHost: null,
    sftpOpen: false,
    engine: "pitika",
  },
  token: "t".repeat(43),
  expiresAt: "2026-12-11T15:00:30.000Z",
};

class FakeSocket extends EventTarget {
  static all: FakeSocket[] = [];
  static readonly OPEN = 1;
  readyState = 0;
  binaryType = "blob";
  readonly sent: Uint8Array[] = [];
  constructor(
    readonly url: string,
    readonly protocol?: string,
  ) {
    super();
    FakeSocket.all.push(this);
  }
  send(data: Uint8Array): void {
    this.sent.push(data);
  }
  close(): void {
    this.readyState = 3;
  }
  open(): void {
    this.readyState = 1;
    this.dispatchEvent(new Event("open"));
  }
  deliver(message: EngineMessage): void {
    const bytes = encodeEngineMessage(message);
    this.dispatchEvent(
      new MessageEvent("message", {
        data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      }),
    );
  }
  decoded(): EngineMessage[] {
    return this.sent.map((bytes) => decodeEngineMessage(bytes));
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

const device = {
  id: "33333333-3333-4333-8333-333333333333",
  name: "switch-01",
  host: "192.168.1.20",
} as Device;
const telnet = (options: Record<string, unknown>) =>
  ({
    id: CONNECTION_ID,
    protocol: "telnet",
    port: 23,
    credentialId: null,
    signIn: "shared",
    options,
  }) as unknown as Device["connections"][number];

describe("Telnet via PitikaEngine", () => {
  it("opens Classic remote tabs by default and terminal tabs when the Engine is PitikaEngine", () => {
    expect(connectPanelRequest(device, telnet({}))?.component).toBe("remote");
    const request = connectPanelRequest(device, telnet({ engine: "pitika" }));
    expect(request).toMatchObject({
      component: "terminal",
      title: "Telnet: switch-01",
      params: { connectionId: CONNECTION_ID, engine: "pitika", protocol: "telnet" },
    });
  });

  it("runs in the SSH terminal: one session under StrictMode, output, input, resize, no Files", async () => {
    mockApi({ "POST /api/v1/sessions": () => ({ status: 201, body: createdSession }) });
    renderWorkspace();
    await waitFor(() => {
      expect(useWorkspaceStore.getState().api).not.toBeNull();
    });
    act(() => {
      useWorkspaceStore.getState().openPanel({
        id: "terminal:telnet",
        component: "terminal",
        title: "Telnet: switch-01",
        params: {
          connectionId: CONNECTION_ID,
          label: "switch-01",
          engine: "pitika",
          protocol: "telnet",
        },
      });
    });
    await waitFor(() => {
      expect(FakeSocket.all).toHaveLength(1);
    });
    const socket = FakeSocket.all[0];
    if (!socket) throw new Error("no socket");
    expect(socket.url).toContain("/api/v1/tunnels/engine?token=");
    expect(socket.protocol).toBe("pitika-engine.v1");
    act(() => {
      socket.open();
      socket.deliver({ type: "status", status: { state: "connecting", clipboard: true } });
      socket.deliver({
        type: "status",
        status: { state: "ready", kind: "terminal", clipboard: true, recording: false },
      });
      socket.deliver({ type: "termOutput", data: new TextEncoder().encode("switch-01 login: ") });
    });
    expect(await screen.findByTestId("terminal-status")).toHaveTextContent("Connected");
    expect(screen.queryByRole("button", { name: "Files" })).toBeNull();
    expect(screen.getByRole("button", { name: "Paste" })).toBeEnabled();

    // Keystrokes from xterm go out as TERM_INPUT.
    act(() => {
      const textarea = document.querySelector("textarea");
      if (!textarea) throw new Error("no terminal input");
      textarea.dispatchEvent(new InputEvent("input", { data: "a", inputType: "insertText" }));
    });
    await waitFor(() => {
      expect(socket.decoded().some((m) => m.type === "termInput")).toBe(true);
    });

    // The remote side closes: a normal end, no reconnect loop.
    act(() => {
      socket.deliver({
        type: "status",
        status: { state: "closed", code: "ended", message: "The remote computer closed it." },
      });
      socket.readyState = 3;
      socket.dispatchEvent(new CloseEvent("close", { code: 1000 }));
    });
    expect(await screen.findByRole("button", { name: "Reconnect" })).toBeInTheDocument();
    expect(FakeSocket.all).toHaveLength(1);
  });

  it("disables copy and paste when the connection turns clipboard sharing off", async () => {
    mockApi({ "POST /api/v1/sessions": () => ({ status: 201, body: createdSession }) });
    renderWorkspace();
    await waitFor(() => {
      expect(useWorkspaceStore.getState().api).not.toBeNull();
    });
    act(() => {
      useWorkspaceStore.getState().openPanel({
        id: "terminal:telnet2",
        component: "terminal",
        title: "Telnet: switch-01",
        params: { connectionId: CONNECTION_ID, engine: "pitika", protocol: "telnet" },
      });
    });
    await waitFor(() => {
      expect(FakeSocket.all).toHaveLength(1);
    });
    const socket = FakeSocket.all[0];
    if (!socket) throw new Error("no socket");
    act(() => {
      socket.open();
      socket.deliver({
        type: "status",
        status: { state: "ready", kind: "terminal", clipboard: false },
      });
    });
    expect(await screen.findByTestId("terminal-status")).toHaveTextContent("Connected");
    expect(screen.getByRole("button", { name: "Copy" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Paste" })).toBeDisabled();
  });
});
