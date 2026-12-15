// PitikaEngine RDP (E3) in the browser: routing to the display tab, the Engine option for RDP,
// and the display tab for a saved RDP connection (one session under StrictMode, keys, notice).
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
import { activeSessionsLabel, useTerminalsStore } from "../../stores/terminals";
import type { DisplayPanelParams } from "./DisplayPanel";

const CONNECTION_ID = "11111111-1111-4111-8111-111111111111";
const SESSION_ID = "22222222-2222-4222-8222-222222222222";

const createdSession = {
  session: {
    id: SESSION_ID,
    protocol: "rdp",
    connectionId: CONNECTION_ID,
    deviceId: "33333333-3333-4333-8333-333333333333",
    deviceName: "desk-01",
    host: "192.168.1.30",
    port: 3389,
    userId: "44444444-4444-4444-8444-444444444444",
    username: "admin",
    state: "pending",
    createdAt: "2026-12-11T15:00:00.000Z",
    readyAt: null,
    jumpHost: null,
    sftpOpen: false,
    recording: true,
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
const rdp = (options: Record<string, unknown>) =>
  ({
    id: CONNECTION_ID,
    protocol: "rdp",
    port: 3389,
    credentialId: null,
    signIn: "shared",
    options,
  }) as unknown as Device["connections"][number];

function OptionsHarness({ initial }: { initial: string }) {
  const [json, setJson] = useState(initial);
  return (
    <>
      <ProtocolOptionsFields protocol="rdp" optionsJson={json} onChange={setJson} />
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
    id: "display:rdp",
    close: vi.fn(),
  } as unknown as IDockviewPanelProps<DisplayPanelParams>["api"];
  const props = { params, api } as unknown as IDockviewPanelProps<DisplayPanelParams>;
  wrap(
    <StrictMode>
      <DisplayPanel {...props} />
    </StrictMode>,
  );
}

describe("RDP via PitikaEngine", () => {
  it("opens Classic remote tabs by default and display tabs when the Engine is PitikaEngine", () => {
    expect(connectPanelRequest(device, rdp({}))?.component).toBe("remote");
    expect(connectPanelRequest(device, rdp({ engine: "pitika" }))).toMatchObject({
      component: "display",
      title: "RDP: desk-01",
      params: { connectionId: CONNECTION_ID, engine: "pitika", protocol: "rdp", viewOnly: false },
    });
  });

  it("offers the Engine option for RDP and says what PitikaEngine leaves out", async () => {
    render(<OptionsHarness initial="{}" />);
    expect(screen.getByLabelText("Engine")).toHaveValue("classic");
    await userEvent.selectOptions(screen.getByLabelText("Engine"), "pitika");
    const hint = screen.getByTestId("engine-hint");
    expect(hint).toHaveTextContent("own RDP viewer");
    expect(hint).toHaveTextContent("File transfer drive, recording");
    expect(hint).toHaveTextContent("admin console session");
    expect(hint).toHaveTextContent("Not on PitikaEngine yet: several monitors and printing");
    expect(hint).not.toHaveTextContent("the console (admin) session");
    expect(JSON.parse(screen.getByTestId("json").textContent)).toMatchObject({ engine: "pitika" });
  });

  it("creates one session under StrictMode, shows the notice, and sends Ctrl+Alt+Del", async () => {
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
      protocol: "rdp",
      engine: "pitika",
    });
    await waitFor(() => {
      expect(FakeSocket.all.filter((s) => s.readyState === 1)).toHaveLength(1);
    });
    const socket = FakeSocket.all.find((s) => s.readyState === 1) as FakeSocket;
    expect(creates).toBeLessThanOrEqual(2);
    act(() => {
      const deliver = (m: Parameters<typeof encodeEngineMessage>[0]) => {
        socket.onmessage?.({ data: encodeEngineMessage(m).buffer });
      };
      deliver({
        type: "status",
        status: {
          state: "ready",
          kind: "display",
          clipboard: true,
          notice: "Not yet on PitikaEngine: an example option.",
          drive: true,
          maxUploadBytes: 1_000_000,
        },
      });
      deliver({ type: "size", width: 64, height: 48 });
      deliver({ type: "rectFill", x: 0, y: 0, width: 64, height: 48, rgba: [1, 2, 3, 255] });
      deliver({ type: "frameEnd", frame: 1 });
    });
    expect(await screen.findByText("Connected")).toBeVisible();
    // PitikaEngine tabs count in the status bar like Classic ones.
    expect(activeSessionsLabel(useTerminalsStore.getState().byPanel)).toBe("1 active RDP session");
    expect(screen.getByText("RDP · desk-01")).toBeVisible();
    expect(screen.getByTestId("engine-notice")).toHaveTextContent("an example option");
    await userEvent.click(screen.getByRole("button", { name: "Ctrl+Alt+Del" }));
    expect(socket.sent.filter((bytes) => bytes[0] === 0x20)).toHaveLength(6);

    // E4: recording badge, upload into the shared drive, a picture from the remote clipboard.
    expect(screen.getByText("REC")).toBeVisible();
    await userEvent.upload(
      screen.getByTestId("engine-upload-input"),
      new File([new Uint8Array([1, 2, 3])], "notes.txt"),
    );
    await waitFor(() => {
      expect(socket.sent.some((bytes) => bytes[0] === 0x42)).toBe(true);
    });
    expect(socket.sent.find((bytes) => bytes[0] === 0x40)).toBeDefined();
    act(() => {
      socket.onmessage?.({
        data: encodeEngineMessage({
          type: "fileStatus",
          id: 1,
          code: 0,
          message: "Saved as notes.txt",
        }).buffer,
      });
      socket.onmessage?.({
        data: encodeEngineMessage({ type: "clipboard", kind: 1, data: new Uint8Array(2048) })
          .buffer,
      });
    });
    expect(screen.getByTestId("engine-transfers")).toHaveTextContent("notes.txt");
    expect(screen.getByTestId("engine-transfers")).toHaveTextContent("done");
    expect(screen.getByTestId("engine-clipboard-image")).toHaveTextContent("picture (2 KiB)");
  });
});
