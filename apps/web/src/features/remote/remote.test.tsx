import { StrictMode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Workspace } from "../workspace/Workspace";
import { useWorkspaceStore } from "../../stores/workspace";
import { useTerminalsStore } from "../../stores/terminals";
import { mockApi } from "../../test/fakeApi";
import {
  KEYSYM,
  describeStatus,
  fitScale,
  isTransientStatus,
  keysymForChar,
  tunnelData,
} from "./remote";

// --- A small stand-in for guacamole-common-js (jsdom has no canvas). ---------------------------

interface FakeStatus {
  code: number;
  message: string;
}

const fake = vi.hoisted(() => {
  class FakeTunnel {
    constructor(readonly url: string) {
      fake.tunnels.push(this);
    }
  }
  class FakeDisplay {
    readonly element = document.createElement("div");
    scaled = 1;
    onresize: (() => void) | null = null;
    getElement() {
      return this.element;
    }
    getWidth() {
      return 1600;
    }
    getHeight() {
      return 900;
    }
    scale(value: number) {
      this.scaled = value;
    }
  }
  class FakeClient {
    readonly display = new FakeDisplay();
    readonly keys: [number, number][] = [];
    readonly sizes: [number, number][] = [];
    connectedWith: string | null = null;
    disconnected = false;
    onstatechange: ((state: number) => void) | null = null;
    onerror: ((status: FakeStatus) => void) | null = null;
    onname: ((name: string) => void) | null = null;
    onrequired: ((params: string[]) => void) | null = null;
    onclipboard: unknown = null;
    onfile: unknown = null;
    constructor(readonly tunnel: unknown) {
      fake.clients.push(this);
    }
    getDisplay() {
      return this.display;
    }
    connect(data: string) {
      this.connectedWith = data;
    }
    disconnect() {
      this.disconnected = true;
    }
    sendKeyEvent(pressed: number, keysym: number) {
      this.keys.push([pressed, keysym]);
    }
    sendMouseState() {}
    sendSize(w: number, h: number) {
      this.sizes.push([w, h]);
    }
  }
  class FakeInput {
    onkeydown: unknown = null;
    onkeyup: unknown = null;
    onEach() {}
    reset() {}
  }
  const Mouse = Object.assign(class extends FakeInput {}, {
    Touchscreen: class extends FakeInput {},
  });
  return {
    tunnels: [] as FakeTunnel[],
    clients: [] as FakeClient[],
    Guacamole: {
      WebSocketTunnel: FakeTunnel,
      Client: FakeClient,
      Mouse,
      Keyboard: class extends FakeInput {},
    },
  };
});

vi.mock("./loadGuacamole", () => ({
  loadGuacamole: () => Promise.resolve(fake.Guacamole),
}));

const SESSION_ID = "11111111-1111-4111-8111-111111111111";
const CONNECTION_ID = "22222222-2222-4222-8222-222222222222";
const createdSession = {
  session: {
    id: SESSION_ID,
    protocol: "rdp",
    connectionId: CONNECTION_ID,
    deviceId: "33333333-3333-4333-8333-333333333333",
    deviceName: "win11",
    host: "192.168.77.50",
    port: 3389,
    userId: "44444444-4444-4444-8444-444444444444",
    username: "admin",
    state: "pending",
    createdAt: "2026-11-28T15:00:00.000Z",
    readyAt: null,
    jumpHost: null,
    sftpOpen: false,
  },
  token: "tunnel-token-0123456789abcdef0123456789",
  expiresAt: "2026-11-28T15:00:30.000Z",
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

function openRemote() {
  act(() => {
    useWorkspaceStore.getState().openPanel({
      id: "remote:test",
      component: "remote",
      title: "RDP: win11",
      params: { connectionId: CONNECTION_ID, protocol: "rdp", label: "win11" },
    });
  });
}

beforeEach(() => {
  fake.tunnels.length = 0;
  fake.clients.length = 0;
  useTerminalsStore.setState({ byPanel: {} });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("RemotePanel", () => {
  it("opens exactly one session under StrictMode, connects with the token and shows Connected", async () => {
    const closeSpy = vi.fn(() => ({ status: 204 }));
    mockApi({
      "POST /api/v1/sessions": () => ({ status: 201, body: createdSession }),
      [`DELETE /api/v1/sessions/${SESSION_ID}`]: closeSpy,
      "GET /api/v1/guac/info": {
        guacd: "127.0.0.1:4822",
        maxUploadBytes: 1024,
        maxDownloadBytes: 2048,
        driveAvailable: true,
      },
    });
    renderWorkspace();
    await waitFor(() => {
      expect(useWorkspaceStore.getState().api).not.toBeNull();
    });
    openRemote();
    await waitFor(() => {
      expect(fake.clients).toHaveLength(1);
    });
    const posts = vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "POST");
    expect(posts).toHaveLength(1);
    expect(fake.tunnels[0]?.url).toMatch(/^ws:\/\/[^/]+\/api\/v1\/tunnels\/guac$/);
    const client = fake.clients[0];
    if (!client) throw new Error("no client");
    const data = new URLSearchParams(client.connectedWith ?? "");
    expect(data.get("token")).toBe(createdSession.token);
    expect(Number(data.get("width"))).toBeGreaterThanOrEqual(64);
    // The URL only carries the token, never credentials.
    expect(client.connectedWith).not.toMatch(/password/i);

    act(() => {
      client.onstatechange?.(3);
    });
    expect(await screen.findByTestId("remote-status")).toHaveTextContent("Connected");
    expect(Object.values(useTerminalsStore.getState().byPanel)).toEqual([
      expect.objectContaining({ phase: "ready", sessionId: SESSION_ID }),
    ]);

    // Key toolbar: Ctrl+Alt+Del is pressed in order and released in reverse.
    await userEvent.click(screen.getByRole("button", { name: "Ctrl+Alt+Del" }));
    expect(client.keys).toEqual([
      [1, KEYSYM.ctrl],
      [1, KEYSYM.alt],
      [1, KEYSYM.delete],
      [0, KEYSYM.delete],
      [0, KEYSYM.alt],
      [0, KEYSYM.ctrl],
    ]);

    // Closing the tab disconnects the tunnel (the server then ends the session).
    act(() => {
      useWorkspaceStore.getState().api?.getPanel("remote:test")?.api.close();
    });
    await waitFor(() => {
      expect(client.disconnected).toBe(true);
    });
    expect(useTerminalsStore.getState().byPanel).toEqual({});
  });

  it("shows a readable error and offers Reconnect when guacd refuses", async () => {
    mockApi({ "POST /api/v1/sessions": () => ({ status: 201, body: createdSession }) });
    renderWorkspace();
    await waitFor(() => {
      expect(useWorkspaceStore.getState().api).not.toBeNull();
    });
    openRemote();
    await waitFor(() => {
      expect(fake.clients).toHaveLength(1);
    });
    act(() => {
      fake.clients[0]?.onerror?.({ code: 0x0208, message: "520" });
    });
    expect(await screen.findByText(/is guacd running/)).toHaveAttribute("role", "alert");
    await userEvent.click(screen.getByRole("button", { name: "Reconnect" }));
    await waitFor(() => {
      expect(fake.clients).toHaveLength(2);
    });
    expect(fake.clients[0]?.disconnected).toBe(true);
  });

  it("reports a failed session request without opening a tunnel", async () => {
    mockApi({
      "POST /api/v1/sessions": () => ({
        status: 423,
        body: { error: { code: "vault_locked", message: "Unlock the vault first" } },
      }),
    });
    renderWorkspace();
    await waitFor(() => {
      expect(useWorkspaceStore.getState().api).not.toBeNull();
    });
    openRemote();
    expect(await screen.findByText("Unlock the vault first")).toHaveAttribute("role", "alert");
    expect(fake.clients).toHaveLength(0);
  });
});

describe("remote helpers", () => {
  it("fits the remote screen inside the tab without upscaling", () => {
    expect(fitScale(800, 450, 1600, 900)).toBe(0.5);
    expect(fitScale(3200, 1800, 1600, 900)).toBe(1);
    expect(fitScale(3200, 1800, 1600, 900, true)).toBe(2);
    expect(fitScale(0, 0, 1600, 900)).toBe(1);
  });

  it("maps characters to X11 keysyms", () => {
    expect(keysymForChar("a")).toBe(0x61);
    expect(keysymForChar("é")).toBe(0xe9);
    expect(keysymForChar("€")).toBe(0x010020ac);
    expect(keysymForChar("\n")).toBe(KEYSYM.enter);
  });

  it("builds tunnel data with sane sizes and an optional timezone", () => {
    const data = new URLSearchParams(tunnelData("tok", 10.4, 700.6, "Asia/Kolkata"));
    expect(data.get("token")).toBe("tok");
    expect(data.get("width")).toBe("64");
    expect(data.get("height")).toBe("701");
    expect(data.get("timezone")).toBe("Asia/Kolkata");
    expect(new URLSearchParams(tunnelData("tok", 800, 600, null)).has("timezone")).toBe(false);
  });

  it("describes status codes and spots transient ones", () => {
    expect(describeStatus(0x0301, "769")).toMatch(/Sign-in failed/);
    expect(describeStatus(0x0201, "Custom message")).toBe("Custom message");
    expect(describeStatus(0x7777)).toMatch(/0x7777/);
    expect(isTransientStatus(0x0202)).toBe(true);
    expect(isTransientStatus(0x020b)).toBe(false);
  });
});
