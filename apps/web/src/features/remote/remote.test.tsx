import { StrictMode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Workspace } from "../workspace/Workspace";
import { useWorkspaceStore } from "../../stores/workspace";
import { useTerminalsStore } from "../../stores/terminals";
import { useSessionViewStore } from "../../stores/sessionView";
import { mockApi } from "../../test/fakeApi";
import {
  KEYSYM,
  describeStatus,
  fitScale,
  isTransientStatus,
  keysymForChar,
  nextRemoteSize,
  tunnelData,
} from "./remote";

// --- A small stand-in for @pitikaconsole/remote-client (jsdom has no canvas). ---------------------------

interface FakeStatus {
  code: number;
  message: string;
}

const fake = vi.hoisted(() => {
  class FakeTunnel {
    onerror: ((status: FakeStatus) => void) | null = null;
    onstatechange: ((state: number) => void) | null = null;
    constructor(readonly url: string) {
      fake.tunnels.push(this);
    }
  }
  class FakeOutputStream {
    onack: ((status: unknown) => void) | null = null;
    constructor(
      readonly kind: string,
      readonly mimetype: string,
      readonly name: string,
    ) {}
  }
  class FakeStringWriter {
    onack: unknown = null;
    readonly texts: string[] = [];
    ended = false;
    constructor(readonly stream: FakeOutputStream) {
      fake.stringWriters.push(this);
    }
    sendText(text: string) {
      this.texts.push(text);
    }
    sendEnd() {
      this.ended = true;
    }
  }
  class FakeArrayBufferWriter {
    blobLength = 6048;
    onack: ((status: unknown) => void) | null = null;
    readonly blobs: number[] = [];
    ends = 0;
    constructor(readonly stream: FakeOutputStream) {
      fake.bufferWriters.push(this);
    }
    sendData(data: ArrayBuffer) {
      this.blobs.push(data.byteLength);
    }
    sendEnd() {
      this.ends += 1;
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
    readonly streams: FakeOutputStream[] = [];
    createClipboardStream(mimetype: string) {
      const stream = new FakeOutputStream("clipboard", mimetype, "");
      this.streams.push(stream);
      return stream;
    }
    createFileStream(mimetype: string, name: string) {
      const stream = new FakeOutputStream("file", mimetype, name);
      this.streams.push(stream);
      return stream;
    }
  }
  class FakeInput {
    onkeydown: ((keysym: number) => boolean | undefined) | null = null;
    onkeyup: ((keysym: number) => void) | null = null;
    resets = 0;
    onEach() {}
    reset() {
      this.resets += 1;
    }
  }
  class FakeKeyboard extends FakeInput {
    modifiers = { ctrl: false, alt: false, shift: false, meta: false };
    constructor() {
      super();
      fake.keyboards.push(this);
    }
  }
  const Mouse = Object.assign(class extends FakeInput {}, {
    Touchscreen: class extends FakeInput {},
  });
  return {
    tunnels: [] as FakeTunnel[],
    clients: [] as FakeClient[],
    keyboards: [] as FakeKeyboard[],
    stringWriters: [] as FakeStringWriter[],
    bufferWriters: [] as FakeArrayBufferWriter[],
    RemoteClient: {
      WebSocketTunnel: FakeTunnel,
      Client: FakeClient,
      Mouse,
      Keyboard: FakeKeyboard,
      StringWriter: FakeStringWriter,
      ArrayBufferWriter: FakeArrayBufferWriter,
    },
  };
});

vi.mock("./loadRemoteClient", () => ({
  loadRemoteClient: () => Promise.resolve(fake.RemoteClient),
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
  fake.keyboards.length = 0;
  fake.stringWriters.length = 0;
  fake.bufferWriters.length = 0;
  useSessionViewStore.setState({ focusPanelId: null });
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
      "GET /api/v1/remote/info": {
        engine: "127.0.0.1:4822",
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
    expect(fake.tunnels[0]?.url).toMatch(/^ws:\/\/[^/]+\/api\/v1\/tunnels\/remote$/);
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

  it("shows a readable error and offers Reconnect when engine refuses", async () => {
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
    expect(await screen.findByText(/is engine running/)).toHaveAttribute("role", "alert");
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

const remoteInfo = {
  engine: "127.0.0.1:4822",
  maxUploadBytes: 10_000_000,
  maxDownloadBytes: 10_000_000,
  driveAvailable: true,
};

/** Open the RDP tab and bring it to Connected; returns the fake client, tunnel and keyboard. */
async function connected() {
  mockApi({
    "POST /api/v1/sessions": () => ({ status: 201, body: createdSession }),
    [`DELETE /api/v1/sessions/${SESSION_ID}`]: () => ({ status: 204 }),
    "GET /api/v1/remote/info": remoteInfo,
  });
  renderWorkspace();
  await waitFor(() => {
    expect(useWorkspaceStore.getState().api).not.toBeNull();
  });
  openRemote();
  await waitFor(() => {
    expect(fake.clients).toHaveLength(1);
  });
  const client = fake.clients[0];
  const tunnel = fake.tunnels[0];
  const keyboard = fake.keyboards.at(-1);
  if (!client || !tunnel || !keyboard) throw new Error("not started");
  act(() => {
    client.onstatechange?.(3);
  });
  await waitFor(() => {
    expect(screen.getByTestId("remote-status")).toHaveTextContent("Connected");
  });
  return { client, tunnel, keyboard };
}

describe("RemotePanel: freezes after clipboard / upload (Phase 3 follow-up)", () => {
  it("notices a dead tunnel instead of showing Connected over a frozen picture", async () => {
    const { tunnel } = await connected();
    // @pitikaconsole/remote-client closes the tunnel itself when a handler throws (the BlobWriter bug),
    // and RemoteClient.Client never reports it: the panel has to watch the tunnel.
    expect(tunnel.onerror).toBeTypeOf("function");
    act(() => {
      tunnel.onstatechange?.(3);
    });
    expect(screen.getByTestId("remote-status")).toHaveTextContent("Connection unstable");
    act(() => {
      tunnel.onstatechange?.(1);
      tunnel.onerror?.({ code: 0x0200, message: "The object is in an invalid state." });
      tunnel.onstatechange?.(2);
    });
    expect(screen.getByTestId("remote-status")).toHaveTextContent("Disconnected");
    expect(await screen.findByText(/Reconnecting in 1 s \(attempt 1 of 5\)/)).toBeVisible();
  });

  it("treats a quiet tunnel close as a disconnect too", async () => {
    const { tunnel } = await connected();
    act(() => {
      tunnel.onstatechange?.(2);
    });
    expect(screen.getByTestId("remote-status")).toHaveTextContent("Disconnected");
    expect(screen.getByText("The connection was closed.")).toBeVisible();
    expect(screen.getByRole("button", { name: "Reconnect" })).toBeEnabled();
  });

  it("sends the clipboard, keeps the screen size, and gives the keyboard back to the session", async () => {
    const { client } = await connected();
    await userEvent.click(screen.getByRole("button", { name: "Clipboard" }));
    await userEvent.type(screen.getByLabelText("Remote clipboard"), "héllo €");
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(fake.stringWriters.at(-1)?.texts).toEqual(["héllo €"]);
    expect(fake.stringWriters.at(-1)?.ended).toBe(true);
    // The clipboard box and the notice float over the screen instead of taking its space
    // (which used to resize the remote desktop on every click).
    const overlays = screen.getByTestId("remote-overlays");
    expect(overlays).toContainElement(screen.getByTestId("remote-clipboard"));
    expect(overlays).toContainElement(screen.getByText(/Clipboard sent to the remote computer/));
    expect(client.sizes).toEqual([]);
    await waitFor(() => {
      expect(screen.getByTestId("remote-viewport")).toHaveFocus();
    });
  });

  it("uploads one blob per engine ack, starting after engine opened the file", async () => {
    const { client } = await connected();
    const file = new File([new Uint8Array(7000)], "notes.bin");
    await userEvent.upload(screen.getByTestId("remote-upload"), file);
    await waitFor(() => {
      expect(fake.bufferWriters).toHaveLength(1);
    });
    const writer = fake.bufferWriters[0];
    if (!writer) throw new Error("no writer");
    expect(client.streams.at(-1)).toMatchObject({ kind: "file", name: "notes.bin" });
    expect(writer.blobs).toEqual([]);
    const ok = (message: string) => ({ code: 0, message, isError: () => false });
    act(() => {
      writer.onack?.(ok("OK (STREAM BEGIN)"));
    });
    await waitFor(() => {
      expect(writer.blobs).toEqual([6048]);
    });
    act(() => {
      writer.onack?.(ok("OK (DATA RECEIVED)"));
    });
    await waitFor(() => {
      expect(writer.blobs).toEqual([6048, 952]);
    });
    act(() => {
      writer.onack?.(ok("OK (DATA RECEIVED)"));
    });
    await waitFor(() => {
      expect(writer.ends).toBe(1);
    });
    expect(await screen.findByText("done")).toBeVisible();
    expect(screen.getByTestId("remote-overlays")).toContainElement(
      screen.getByTestId("remote-transfers"),
    );
  });

  it("only asks the remote desktop to resize for real size changes", async () => {
    let callback: (() => void) | null = null;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: () => void) {
          callback = cb;
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    const { client } = await connected();
    const viewport = screen.getByTestId("remote-viewport");
    const setSize = (w: number, h: number) => {
      Object.defineProperty(viewport, "clientWidth", { configurable: true, value: w });
      Object.defineProperty(viewport, "clientHeight", { configurable: true, value: h });
      act(() => {
        callback?.();
      });
    };
    setSize(1201, 700);
    await waitFor(() => {
      expect(client.sizes).toEqual([[1200, 700]]);
    });
    setSize(1203, 703); // jitter: ignored
    setSize(1200, 700);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(client.sizes).toEqual([[1200, 700]]);
    setSize(1600, 860);
    await waitFor(() => {
      expect(client.sizes).toEqual([
        [1200, 700],
        [1600, 860],
      ]);
    });
  });
});

describe("RemotePanel: Focus and Full screen", () => {
  it("Focus hides the app chrome and toolbars, keeps the keys reachable and exits cleanly", async () => {
    const { client } = await connected();
    await userEvent.click(screen.getByRole("button", { name: "Focus" }));
    expect(useSessionViewStore.getState().focusPanelId).toBe("remote:test");
    expect(screen.getByTestId("remote-panel")).toHaveAttribute("data-view-mode", "focus");
    expect(screen.queryByTestId("remote-status")).toBeNull();
    const bar = screen.getByTestId("session-floating-bar");
    await userEvent.click(within(bar).getByRole("button", { name: "Keys" }));
    await userEvent.click(
      within(screen.getByRole("toolbar", { name: "Special keys (floating)" })).getByRole("button", {
        name: "Ctrl+Alt+Del",
      }),
    );
    expect(client.keys.slice(0, 3)).toEqual([
      [1, KEYSYM.ctrl],
      [1, KEYSYM.alt],
      [1, KEYSYM.delete],
    ]);
    await userEvent.click(within(bar).getByRole("button", { name: "Exit focus" }));
    expect(useSessionViewStore.getState().focusPanelId).toBeNull();
    expect(screen.getByTestId("remote-status")).toHaveTextContent("Connected");
  });

  it("Ctrl+Alt+Enter toggles Focus without sending Enter, and lets go of Ctrl/Alt remotely", async () => {
    const { client, keyboard } = await connected();
    keyboard.modifiers = { ctrl: true, alt: true, shift: false, meta: false };
    const before = keyboard.resets;
    act(() => {
      keyboard.onkeydown?.(KEYSYM.enter);
    });
    expect(useSessionViewStore.getState().focusPanelId).toBe("remote:test");
    expect(client.keys.some(([, key]) => key === KEYSYM.enter)).toBe(false);
    expect(keyboard.resets).toBeGreaterThan(before);
    act(() => {
      keyboard.onkeydown?.(KEYSYM.enter);
    });
    expect(useSessionViewStore.getState().focusPanelId).toBeNull();
    keyboard.modifiers = { ctrl: false, alt: false, shift: false, meta: false };
    act(() => {
      keyboard.onkeydown?.(KEYSYM.enter);
    });
    expect(client.keys).toContainEqual([1, KEYSYM.enter]);
  });

  it("Full screen uses the Fullscreen API on the session and follows Esc", async () => {
    let fullscreenElement: Element | null = null;
    Object.defineProperty(document, "fullscreenElement", {
      configurable: true,
      get: () => fullscreenElement,
    });
    const request = vi.fn(function (this: Element) {
      // eslint-disable-next-line @typescript-eslint/no-this-alias -- the element is the point
      fullscreenElement = this;
      document.dispatchEvent(new Event("fullscreenchange"));
      return Promise.resolve();
    });
    const exit = vi.fn(() => {
      fullscreenElement = null;
      document.dispatchEvent(new Event("fullscreenchange"));
      return Promise.resolve();
    });
    HTMLElement.prototype.requestFullscreen = request;
    document.exitFullscreen = exit;
    try {
      await connected();
      await userEvent.click(screen.getByRole("button", { name: "Full screen" }));
      expect(request).toHaveBeenCalledOnce();
      expect(fullscreenElement).toBe(screen.getByTestId("remote-panel"));
      expect(screen.getByTestId("remote-panel")).toHaveAttribute("data-view-mode", "fullscreen");
      expect(
        within(screen.getByTestId("session-floating-bar")).getByRole("button", {
          name: "Exit full screen",
        }),
      ).toBeVisible();
      // Esc: the browser leaves full screen on its own and fires fullscreenchange.
      act(() => {
        fullscreenElement = null;
        document.dispatchEvent(new Event("fullscreenchange"));
      });
      expect(screen.getByTestId("remote-panel")).toHaveAttribute("data-view-mode", "normal");
      expect(screen.getByTestId("remote-status")).toHaveTextContent("Connected");
    } finally {
      delete (HTMLElement.prototype as Partial<HTMLElement>).requestFullscreen;
      delete (document as Partial<Document>).exitFullscreen;
      delete (document as { fullscreenElement?: unknown }).fullscreenElement;
    }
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

  it("rounds remote sizes for display-update and drops repeats and jitter", () => {
    expect(nextRemoteSize(null, 1593.4, 801.7)).toEqual({ width: 1592, height: 801 });
    expect(nextRemoteSize({ width: 1592, height: 801 }, 1597, 805)).toBeNull();
    expect(nextRemoteSize({ width: 1592, height: 801 }, 1345, 801)).toEqual({
      width: 1344,
      height: 801,
    });
    expect(nextRemoteSize(null, 50, 10_000)).toEqual({ width: 200, height: 8192 });
    expect(nextRemoteSize(null, 0, 600)).toBeNull();
  });

  it("describes status codes and spots transient ones", () => {
    expect(describeStatus(0x0301, "769")).toMatch(/Sign-in failed/);
    expect(describeStatus(0x0201, "Custom message")).toBe("Custom message");
    expect(describeStatus(0x7777)).toMatch(/0x7777/);
    expect(isTransientStatus(0x0202)).toBe(true);
    expect(isTransientStatus(0x020b)).toBe(false);
  });
});
