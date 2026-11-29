import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import type { IDockviewPanelProps } from "dockview-react";
import type { MeResponse } from "@pitikaconsole/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionContext } from "../../lib/session";
import { adminSession, mockApi } from "../../test/fakeApi";
import { ServicesPanel } from "./ServicesPanel";
import type { ServicesPanelParams } from "./ServicesPanel";

const CONN = "0190a0a0-0000-7000-8000-000000000501";
const DEVICE = "0190a0a0-0000-7000-8000-000000000301";
const item = (
  name: string,
  status: string,
  state: string,
  extra: Record<string, unknown> = {},
) => ({
  id: name,
  name,
  description: `${name} description`,
  status,
  state,
  subState: status === "running" ? "running" : "dead",
  startup: "enabled",
  health: null,
  ...extra,
});
const LIST = {
  kind: "systemd",
  connectionId: CONN,
  deviceId: DEVICE,
  target: "nmsadmin@192.168.77.129:22",
  items: [
    item("nginx.service", "running", "active"),
    item("cron.service", "stopped", "inactive"),
    item("broken.service", "failed", "failed"),
  ],
  truncated: false,
  fetchedAt: "2026-11-29T05:00:00.000Z",
};

class FakeSocket extends EventTarget {
  static all: FakeSocket[] = [];
  static readonly OPEN = 1;
  readyState = 1;
  closedWith: number | null = null;
  constructor(readonly url: string) {
    super();
    FakeSocket.all.push(this);
  }
  close(code = 1000): void {
    this.readyState = 3;
    this.closedWith = code;
  }
  emit(data: unknown): void {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(data) }));
  }
}

const viewer: MeResponse = {
  ...adminSession,
  user: { ...adminSession.user, username: "viewer", role: "viewer" },
};

function renderPanel(session: MeResponse = adminSession) {
  const props = {
    params: { connectionId: CONN, kind: "systemd", label: "Services (systemd) · nmsserver" },
  } as unknown as IDockviewPanelProps<ServicesPanelParams>;
  const view = render(
    <StrictMode>
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <SessionContext.Provider value={session}>
          <ServicesPanel {...props} />
        </SessionContext.Provider>
      </QueryClientProvider>
    </StrictMode>,
  );
  return view;
}

let actions: unknown[];
let tickets: number;

beforeEach(() => {
  actions = [];
  tickets = 0;
  FakeSocket.all = [];
  vi.stubGlobal("WebSocket", FakeSocket);
  mockApi({
    [`GET /api/v1/services/${CONN}`]: LIST,
    [`GET /api/v1/services/${CONN}/items/nginx.service`]: {
      kind: "systemd",
      item: LIST.items[0],
      properties: { MainPID: "1234", FragmentPath: "/lib/systemd/system/nginx.service" },
      statusText: "● nginx.service - A high performance web server",
    },
    [`POST /api/v1/services/${CONN}/items/nginx.service/actions`]: (body: unknown) => {
      actions.push(body);
      return { body: { ok: true, action: "restart", item: LIST.items[0] } };
    },
    [`POST /api/v1/services/${CONN}/items/cron.service/actions`]: () => ({
      status: 502,
      body: {
        error: { code: "sudo_password_required", message: "sudo needs a password on this device" },
      },
    }),
    [`POST /api/v1/services/${CONN}/items/nginx.service/logs`]: () => {
      tickets += 1;
      return {
        status: 201,
        body: { token: "t".repeat(43), expiresAt: "2026-11-29T05:00:30.000Z" },
      };
    },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Services panel", () => {
  it("lists units with search and state filter", async () => {
    renderPanel();
    expect(await screen.findByText("nginx.service")).toBeInTheDocument();
    expect(screen.getByText(/3 units, 1 running, 1 failed/)).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("Search units"), "cron");
    expect(screen.queryByText("nginx.service")).not.toBeInTheDocument();
    expect(screen.getByText("cron.service")).toBeInTheDocument();
    await userEvent.clear(screen.getByLabelText("Search units"));
    await userEvent.selectOptions(screen.getByLabelText("Filter by state"), "failed");
    expect(screen.getByText("broken.service")).toBeInTheDocument();
    expect(screen.queryByText("cron.service")).not.toBeInTheDocument();
  });

  it("asks in an in-app dialog before acting, and sends confirm: true", async () => {
    const confirmSpy = vi.fn(() => true);
    vi.stubGlobal("confirm", confirmSpy);
    renderPanel();
    const row = (await screen.findByText("nginx.service")).closest("tr") as HTMLElement;
    await userEvent.click(within(row).getByRole("button", { name: "Restart" }));
    const dialog = screen.getByRole("dialog", { name: "Restart nginx.service?" });
    expect(actions).toHaveLength(0);
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(actions).toHaveLength(0);

    await userEvent.click(within(row).getByRole("button", { name: "Restart" }));
    await userEvent.click(
      within(screen.getByRole("dialog", { name: "Restart nginx.service?" })).getByRole("button", {
        name: "Restart",
      }),
    );
    await waitFor(() => {
      expect(actions).toEqual([{ action: "restart", confirm: true }]);
    });
    expect(await screen.findByRole("status")).toHaveTextContent("Restart nginx.service: done");
    expect(confirmSpy).not.toHaveBeenCalled();
  });

  it("shows server errors inside the dialog", async () => {
    renderPanel();
    const row = (await screen.findByText("cron.service")).closest("tr") as HTMLElement;
    await userEvent.click(within(row).getByRole("button", { name: "Start" }));
    const dialog = screen.getByRole("dialog", { name: "Start cron.service?" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Start" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("sudo needs a password");
  });

  it("opens the details drawer", async () => {
    renderPanel();
    await userEvent.click(await screen.findByRole("button", { name: "nginx.service" }));
    const drawer = screen.getByRole("complementary", { name: "Details of nginx.service" });
    expect(await within(drawer).findByText("1234")).toBeInTheDocument();
    expect(within(drawer).getByText(/A high performance web server/)).toBeInTheDocument();
  });

  it("streams logs over one ticket (StrictMode-safe), pauses, filters and closes", async () => {
    renderPanel();
    const row = (await screen.findByText("nginx.service")).closest("tr") as HTMLElement;
    await userEvent.click(within(row).getByRole("button", { name: "Logs" }));
    await waitFor(() => {
      expect(FakeSocket.all).toHaveLength(1);
    });
    expect(tickets).toBe(1);
    const socket = FakeSocket.all[0] as FakeSocket;
    expect(socket.url).toContain("/api/v1/tunnels/logs?token=");
    act(() => {
      socket.emit({ type: "status", state: "streaming" });
      socket.emit({ type: "lines", lines: ["first line", "second ERROR line"] });
    });
    const logs = screen.getByTestId("log-lines");
    expect(within(logs).getByText("second ERROR line")).toBeInTheDocument();
    expect(screen.getByTestId("log-status")).toHaveTextContent("Live");

    await userEvent.click(screen.getByRole("button", { name: "Pause" }));
    act(() => {
      socket.emit({ type: "lines", lines: ["held back"] });
    });
    expect(within(logs).queryByText("held back")).not.toBeInTheDocument();
    expect(screen.getByTestId("log-status")).toHaveTextContent("Paused (1 new)");
    await userEvent.click(screen.getByRole("button", { name: "Follow" }));
    expect(within(logs).getByText("held back")).toBeInTheDocument();

    await userEvent.type(screen.getByLabelText("Filter log lines"), "error");
    expect(within(logs).queryByText("first line")).not.toBeInTheDocument();
    expect(within(logs).getByText("second ERROR line")).toBeInTheDocument();

    act(() => {
      socket.emit({ type: "dropped", count: 12 });
    });
    expect(screen.getByText("12 lines skipped (rate limit)")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Close logs" }));
    expect(socket.closedWith).toBe(1000);
  });

  it("is read-only for viewers", async () => {
    renderPanel(viewer);
    const row = (await screen.findByText("nginx.service")).closest("tr") as HTMLElement;
    expect(within(row).queryByRole("button", { name: "Restart" })).not.toBeInTheDocument();
    expect(within(row).queryByRole("button", { name: "Logs" })).not.toBeInTheDocument();
    expect(within(row).getByRole("button", { name: "Details" })).toBeInTheDocument();
    expect(screen.getByText(/read-only \(viewer\)/)).toBeInTheDocument();
  });

  it("explains an unknown host key", async () => {
    mockApi({
      [`GET /api/v1/services/${CONN}`]: () => ({
        status: 409,
        body: {
          error: { code: "hostkey_unknown", message: "Host key not trusted yet (SHA256:abc)" },
        },
      }),
    });
    renderPanel();
    expect(await screen.findByRole("alert")).toHaveTextContent("SHA256:abc");
    expect(screen.getByText(/accept the host key/)).toBeInTheDocument();
  });
});
