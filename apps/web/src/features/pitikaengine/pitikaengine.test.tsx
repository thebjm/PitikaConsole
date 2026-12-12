import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode, useState } from "react";
import type { ReactNode } from "react";
import type { IDockviewPanelProps } from "dockview-react";
import { encodeEngineMessage } from "@pitikaconsole/shared";
import type { EngineInfo } from "@pitikaconsole/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { adminSession, mockApi } from "../../test/fakeApi";
import { SessionContext } from "../../lib/session";
import { ProtocolOptionsFields } from "../inventory/ProtocolOptionsFields";
import { DisplayPanel } from "./DisplayPanel";
import type { DisplayPanelParams } from "./DisplayPanel";
import { EngineSection } from "./EngineSection";

const info: EngineInfo = {
  available: true,
  version: "0.1.0",
  protocolVersion: 1,
  protocols: ["demo"],
  enabledProtocols: [],
  rdpBackend: null,
  path: "/opt/pitika-engine/pitika-engine",
  problem: null,
  running: 0,
};

function wrap(node: ReactNode) {
  return render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <SessionContext.Provider value={adminSession}>{node}</SessionContext.Provider>
    </QueryClientProvider>,
  );
}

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

describe("Settings → PitikaEngine (beta)", () => {
  it("shows the engine status and enables the test display", async () => {
    mockApi({ "GET /api/v1/engine": info });
    wrap(<EngineSection />);
    expect(await screen.findByTestId("engine-status")).toHaveTextContent(
      "Installed, version 0.1.0",
    );
    expect(screen.getByText("No connection types yet (test display only)")).toBeVisible();
    expect(screen.getByRole("button", { name: "Open test display" })).toBeEnabled();
  });

  it("explains why the engine is not available", async () => {
    mockApi({
      "GET /api/v1/engine": {
        ...info,
        available: false,
        version: null,
        protocolVersion: null,
        protocols: [],
        path: null,
        problem: "PitikaEngine is not installed on this server.",
      },
    });
    wrap(<EngineSection />);
    expect(await screen.findByText("PitikaEngine is not installed on this server.")).toBeVisible();
    expect(screen.getByRole("button", { name: "Open test display" })).toBeDisabled();
  });
});

function OptionsHarness({ initial, protocol }: { initial: string; protocol: "telnet" | "ssh" }) {
  const [json, setJson] = useState(initial);
  return (
    <>
      <ProtocolOptionsFields protocol={protocol} optionsJson={json} onChange={setJson} />
      <output data-testid="json">{json}</output>
    </>
  );
}

describe("Engine option", () => {
  it("is offered for Telnet, Classic by default, and stored in the options", async () => {
    render(<OptionsHarness protocol="telnet" initial="{}" />);
    const select = screen.getByLabelText("Engine");
    expect(select).toHaveValue("");
    expect(screen.getByRole("option", { name: "Classic (default)" })).toBeInTheDocument();
    expect(screen.queryByTestId("engine-hint")).toBeNull();
    await userEvent.selectOptions(select, "pitika");
    expect(JSON.parse(screen.getByTestId("json").textContent)).toMatchObject({ engine: "pitika" });
    expect(screen.getByTestId("engine-hint")).toHaveTextContent("same terminal as SSH");
    await userEvent.selectOptions(select, "");
    // Classic is the default, so the key is removed rather than stored.
    expect(screen.getByTestId("json").textContent).not.toContain("engine");
  });

  it("is hidden for protocols PitikaEngine cannot carry yet", () => {
    render(<OptionsHarness protocol="ssh" initial="{}" />);
    expect(screen.queryByLabelText("Engine")).toBeNull();
  });
});

describe("Test display tab", () => {
  it("connects once under StrictMode, draws, and sends input and clipboard", async () => {
    vi.stubGlobal("WebSocket", FakeSocket);
    const drawn: string[] = [];
    const context = {
      fillStyle: "",
      fillRect: () => drawn.push("fill"),
      putImageData: () => drawn.push("put"),
      getImageData: () => ({}),
    };
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
      () => context as unknown as CanvasRenderingContext2D,
    );
    let creates = 0;
    mockApi({
      "POST /api/v1/engine/demo": () => {
        creates++;
        return {
          status: 201,
          body: {
            sessionId: `s${String(creates)}`,
            token: "t".repeat(40),
            expiresAt: "2026-12-11T00:00:00Z",
          },
        };
      },
    });
    const api = { close: vi.fn() } as unknown as IDockviewPanelProps<DisplayPanelParams>["api"];
    const props = {
      params: { demo: true },
      api,
    } as unknown as IDockviewPanelProps<DisplayPanelParams>;
    wrap(
      <StrictMode>
        <DisplayPanel {...props} />
      </StrictMode>,
    );
    await waitFor(() => {
      expect(FakeSocket.all.filter((s) => s.readyState === 1)).toHaveLength(1);
    });
    const socket = FakeSocket.all.find((s) => s.readyState === 1) as FakeSocket;
    expect(socket.protocol).toBe("pitika-engine.v1");
    expect(socket.url).toContain("/api/v1/tunnels/engine?token=");
    act(() => {
      const deliver = (m: Parameters<typeof encodeEngineMessage>[0]) => {
        socket.onmessage?.({ data: encodeEngineMessage(m).buffer });
      };
      deliver({ type: "status", status: { state: "ready", kind: "display", clipboard: true } });
      deliver({ type: "size", width: 64, height: 64 });
      deliver({ type: "rectFill", x: 0, y: 0, width: 64, height: 64, rgba: [1, 2, 3, 255] });
      deliver({ type: "frameEnd", frame: 1 });
      deliver({ type: "clipboard", kind: 0, data: new TextEncoder().encode("from engine") });
    });
    expect(await screen.findByRole("status")).toHaveTextContent("Connected");
    expect(screen.getByTestId("engine-clipboard")).toHaveTextContent("from engine");
    expect(drawn).toContain("fill");
    // The frame was acknowledged.
    expect(socket.sent.some((bytes) => bytes[0] === 0x23)).toBe(true);
    await userEvent.type(screen.getByLabelText("Clipboard text to send"), "hello");
    await userEvent.click(screen.getByRole("button", { name: "Send clipboard" }));
    expect(socket.sent.some((bytes) => bytes[0] === 0x24)).toBe(true);
  });
});
