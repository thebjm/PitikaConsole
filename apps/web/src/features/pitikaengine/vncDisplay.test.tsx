// PitikaEngine VNC (E2) in the browser: routing to the display tab, the Engine option for VNC,
// and the display tab for a saved connection (one session under StrictMode, keys, view-only).
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode, useState } from "react";
import type { ReactNode } from "react";
import type { IDockviewPanelProps } from "dockview-react";
import type { Device } from "@pitikaconsole/shared";
import { encodeEngineMessage } from "@pitikaconsole/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connectPanelRequest } from "../../lib/connect";
import { SessionContext } from "../../lib/session";
import { adminSession, mockApi } from "../../test/fakeApi";
import { ProtocolOptionsFields } from "../inventory/ProtocolOptionsFields";
import { DisplayPanel } from "./DisplayPanel";
import type { DisplayPanelParams } from "./DisplayPanel";

const CONNECTION_ID = "11111111-1111-4111-8111-111111111111";
const SESSION_ID = "22222222-2222-4222-8222-222222222222";

const createdSession = {
  session: {
    id: SESSION_ID,
    protocol: "vnc",
    connectionId: CONNECTION_ID,
    deviceId: "33333333-3333-4333-8333-333333333333",
    deviceName: "desk-01",
    host: "192.168.1.30",
    port: 5900,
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

class FakeSocket {
  static all: FakeSocket[] = [];
  binaryType = "blob";
  readyState = 1;
  sent: Uint8Array[] = [];
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  constructor(
    readonly url: string,
    readonly protocol: string,
  ) {
    FakeSocket.all.push(this);
  }
  send(data: Uint8Array): void {
    this.sent.push(data);
  }
  close(): void {
    this.readyState = 3;
  }
}

beforeEach(() => {
  FakeSocket.all = [];
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function wrap(node: ReactNode) {
  return render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <SessionContext.Provider value={adminSession}>{node}</SessionContext.Provider>
    </QueryClientProvider>,
  );
}

const device = { id: "33333333-3333-4333-8333-333333333333", name: "desk-01" } as Device;
const vnc = (options: Record<string, unknown>) =>
  ({
    id: CONNECTION_ID,
    protocol: "vnc",
    port: 5900,
    credentialId: null,
    signIn: "shared",
    options,
  }) as unknown as Device["connections"][number];

function OptionsHarness({ initial }: { initial: string }) {
  const [json, setJson] = useState(initial);
  return (
    <>
      <ProtocolOptionsFields protocol="vnc" optionsJson={json} onChange={setJson} />
      <output data-testid="json">{json}</output>
    </>
  );
}

function stubCanvas() {
  const context = {
    fillStyle: "",
    fillRect: () => undefined,
    putImageData: () => undefined,
    getImageData: () => ({}),
    createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
  };
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    () => context as unknown as CanvasRenderingContext2D,
  );
}

function renderPanel(params: DisplayPanelParams) {
  const api = {
    id: "display:vnc",
    close: vi.fn(),
  } as unknown as IDockviewPanelProps<DisplayPanelParams>["api"];
  const props = { params, api } as unknown as IDockviewPanelProps<DisplayPanelParams>;
  wrap(
    <StrictMode>
      <DisplayPanel {...props} />
    </StrictMode>,
  );
}

describe("VNC via PitikaEngine", () => {
  it("opens Classic remote tabs by default and display tabs when the Engine is PitikaEngine", () => {
    expect(connectPanelRequest(device, vnc({}))?.component).toBe("remote");
    expect(connectPanelRequest(device, vnc({ engine: "pitika", readOnly: true }))).toMatchObject({
      component: "display",
      title: "VNC: desk-01",
      params: { connectionId: CONNECTION_ID, engine: "pitika", protocol: "vnc", viewOnly: true },
    });
  });

  it("offers the Engine option for VNC with PitikaEngine-only settings", async () => {
    render(<OptionsHarness initial="{}" />);
    expect(screen.queryByLabelText("Picture quality")).toBeNull();
    await userEvent.selectOptions(screen.getByLabelText("Engine"), "pitika");
    expect(screen.getByTestId("engine-hint")).toHaveTextContent("own VNC viewer");
    await userEvent.selectOptions(screen.getByLabelText("Picture quality"), "5");
    await userEvent.click(screen.getByLabelText(/Resize the remote screen to fit the tab/));
    expect(JSON.parse(screen.getByTestId("json").textContent)).toMatchObject({
      engine: "pitika",
      jpegQuality: 5,
      remoteResize: true,
    });
  });

  it("creates one session under StrictMode, draws, and sends special keys", async () => {
    vi.stubGlobal("WebSocket", FakeSocket);
    stubCanvas();
    let creates = 0;
    mockApi({
      "POST /api/v1/sessions": () => {
        creates++;
        return { status: 201, body: createdSession };
      },
      "DELETE /api/v1/sessions/:id": () => ({ status: 204 }),
    });
    renderPanel({
      connectionId: CONNECTION_ID,
      label: "desk-01",
      protocol: "vnc",
      engine: "pitika",
    });
    await waitFor(() => {
      expect(FakeSocket.all.filter((s) => s.readyState === 1)).toHaveLength(1);
    });
    const socket = FakeSocket.all.find((s) => s.readyState === 1) as FakeSocket;
    expect(socket.url).toContain("width=");
    expect(socket.url).toContain("height=");
    expect(creates).toBeLessThanOrEqual(2);
    act(() => {
      const deliver = (m: Parameters<typeof encodeEngineMessage>[0]) => {
        socket.onmessage?.({ data: encodeEngineMessage(m).buffer });
      };
      deliver({ type: "status", status: { state: "ready", kind: "display", clipboard: true } });
      deliver({ type: "size", width: 64, height: 48 });
      deliver({ type: "rectFill", x: 0, y: 0, width: 64, height: 48, rgba: [1, 2, 3, 255] });
      deliver({ type: "frameEnd", frame: 1 });
    });
    expect(await screen.findByRole("status")).toHaveTextContent("Connected");
    expect(screen.getByText("VNC · desk-01")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Ctrl+Alt+Del" }));
    // Three key downs and three key ups.
    expect(socket.sent.filter((bytes) => bytes[0] === 0x20)).toHaveLength(6);
    expect(screen.getByRole("button", { name: "Full screen" })).toBeVisible();
  });

  it("view-only tabs show a badge and no keys or clipboard sending", async () => {
    vi.stubGlobal("WebSocket", FakeSocket);
    stubCanvas();
    mockApi({
      "POST /api/v1/sessions": () => ({ status: 201, body: createdSession }),
      "DELETE /api/v1/sessions/:id": () => ({ status: 204 }),
    });
    renderPanel({
      connectionId: CONNECTION_ID,
      label: "desk-01",
      protocol: "vnc",
      engine: "pitika",
      viewOnly: true,
    });
    expect(await screen.findByTestId("view-only-badge")).toHaveTextContent("View only");
    expect(screen.queryByRole("button", { name: "Ctrl+Alt+Del" })).toBeNull();
    expect(screen.queryByLabelText("Clipboard text to send")).toBeNull();
  });
});
