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

function settingsWith(defaultEngine: "pitika" | "classic") {
  return {
    settings: {
      recordings: {
        mode: "per-connection",
        retentionDays: 30,
        storage: { type: "staging" },
        maxRecordingMb: null,
        maxTotalMb: null,
      },
      discovery: { allowPublicRanges: false },
      security: {
        vaultIdleMinutes: null,
        loginPasswordPolicy: "moderate",
        masterPasswordPolicy: "moderate",
      },
      engine: { defaultEngine },
    },
    recording: {
      sshAvailable: true,
      remoteAvailable: false,
      hint: "",
      maxRecordingMb: 100,
      maxTotalMb: 10240,
      defaultMaxRecordingMb: 100,
      defaultMaxTotalMb: 10240,
      stagingDir: "/srv/pitika/data/recordings",
      remoteStagingDir: null,
      smbAvailable: false,
      smbHint: "",
      pendingTransfers: 0,
      failedTransfers: 0,
    },
    discovery: { maxHosts: 1024, defaultPorts: [22, 80, 3389] },
    security: { vaultIdleMinutes: 15, defaultVaultIdleMinutes: 15 },
  };
}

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

describe("Settings → PitikaEngine", () => {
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

  it("shows the default engine for new connections and saves a change to Classic", async () => {
    const saved: unknown[] = [];
    mockApi({
      "GET /api/v1/engine": info,
      "GET /api/v1/settings": settingsWith("pitika"),
      "PUT /api/v1/settings": (body: unknown) => {
        saved.push(body);
        return { body: settingsWith("classic") };
      },
    });
    wrap(<EngineSection />);
    expect(screen.getByRole("heading", { name: "PitikaEngine" })).toBeVisible();
    expect(screen.queryByText(/beta/)).toBeNull();
    const select = await screen.findByLabelText("Default engine for new connections");
    await waitFor(() => {
      expect(select).toHaveValue("pitika");
    });
    await userEvent.selectOptions(select, "classic");
    await waitFor(() => {
      expect(select).toHaveValue("classic");
    });
    expect(saved).toEqual([{ engine: { defaultEngine: "classic" } }]);
  });

  it("switches existing connections only after the count is confirmed", async () => {
    const calls: unknown[] = [];
    mockApi({
      "GET /api/v1/engine": info,
      "GET /api/v1/settings": settingsWith("pitika"),
      "POST /api/v1/engine/switch-existing": (body: unknown) => {
        calls.push(body);
        const apply = (body as { apply: boolean }).apply;
        return { body: { switched: 3, skipped: 1, applied: apply } };
      },
    });
    const confirm = vi
      .spyOn(window, "confirm")
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true);
    wrap(<EngineSection />);
    const button = screen.getByRole("button", {
      name: "Switch existing connections to PitikaEngine…",
    });
    // Cancelled: only the count was asked for, nothing changed.
    await userEvent.click(button);
    await waitFor(() => {
      expect(confirm).toHaveBeenCalledTimes(1);
    });
    expect(confirm.mock.calls[0]?.[0]).toContain("Switch 3 existing");
    expect(confirm.mock.calls[0]?.[0]).toContain("1 with Security mode “RDP” stay on Classic");
    expect(calls).toEqual([{ apply: false }]);
    // Confirmed: applied.
    await userEvent.click(button);
    expect(await screen.findByTestId("engine-switch-result")).toHaveTextContent(
      "Switched 3 connection(s) to PitikaEngine.",
    );
    expect(calls).toEqual([{ apply: false }, { apply: false }, { apply: true }]);
  });
});

function OptionsHarness({
  initial,
  protocol,
  isNew = false,
  defaultEngine,
}: {
  initial: string;
  protocol: "telnet" | "ssh" | "vnc" | "rdp";
  isNew?: boolean;
  defaultEngine?: "pitika" | "classic";
}) {
  const [json, setJson] = useState(initial);
  return (
    <>
      <ProtocolOptionsFields
        protocol={protocol}
        optionsJson={json}
        onChange={setJson}
        isNew={isNew}
        {...(defaultEngine ? { defaultEngine } : {})}
      />
      <output data-testid="json">{json}</output>
    </>
  );
}

describe("Engine option", () => {
  it("keeps a saved Telnet connection without the option on Classic, and stores a change", async () => {
    render(<OptionsHarness protocol="telnet" initial="{}" />);
    const select = screen.getByLabelText("Engine");
    expect(select).toHaveValue("classic");
    expect(screen.getByRole("option", { name: "PitikaEngine" })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: /beta/ })).toBeNull();
    expect(screen.getByTestId("engine-hint")).toHaveTextContent("fallback");
    await userEvent.selectOptions(select, "pitika");
    expect(JSON.parse(screen.getByTestId("json").textContent)).toMatchObject({ engine: "pitika" });
    expect(screen.getByTestId("engine-hint")).toHaveTextContent("same terminal as SSH");
    await userEvent.selectOptions(select, "classic");
    expect(JSON.parse(screen.getByTestId("json").textContent)).toMatchObject({ engine: "classic" });
  });

  it("shows PitikaEngine for a new connection by default, or Classic when that is the default", () => {
    const { unmount } = render(<OptionsHarness protocol="vnc" initial="{}" isNew />);
    expect(screen.getByLabelText("Engine")).toHaveValue("pitika");
    expect(screen.getByTestId("engine-hint")).toHaveTextContent("own VNC viewer");
    unmount();
    render(<OptionsHarness protocol="rdp" initial="{}" isNew defaultEngine="classic" />);
    expect(screen.getByLabelText("Engine")).toHaveValue("classic");
  });

  it("lets a new connection choose Classic explicitly, so the default cannot override it", async () => {
    render(<OptionsHarness protocol="rdp" initial="{}" isNew />);
    await userEvent.selectOptions(screen.getByLabelText("Engine"), "classic");
    expect(JSON.parse(screen.getByTestId("json").textContent)).toMatchObject({ engine: "classic" });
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
    // Multi-line text keeps its line breaks (a single-line input would collapse them).
    await userEvent.type(
      screen.getByLabelText("Clipboard text to send"),
      "ipconfig{enter}ping 10.10.9.1",
    );
    await userEvent.click(screen.getByRole("button", { name: "Send clipboard" }));
    expect(
      socket.sent.some((bytes) =>
        new TextDecoder().decode(bytes).includes("ipconfig\nping 10.10.9.1"),
      ),
    ).toBe(true);
  });
});
