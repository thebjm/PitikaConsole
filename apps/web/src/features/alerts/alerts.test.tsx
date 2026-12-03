import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ConnectionStatus, MeResponse, Notification } from "@pitikaconsole/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { adminSession, mockApi } from "../../test/fakeApi";
import { SessionContext } from "../../lib/session";
import { NotificationsBell } from "./NotificationsBell";
import { AlertsPanel } from "./AlertsPanel";
import { parseAddresses, STATUS_DOT } from "./alertHelpers";
import { ServiceChips } from "./statusDots";

const DEVICE = "0190a0a0-0000-7000-8000-000000000301";
const RDP = "0190a0a0-0000-7000-8000-000000000401";

const note = (id: string, extra: Partial<Notification> = {}): Notification => ({
  id: `0190a0a0-0000-7000-8000-00000000050${id}`,
  createdAt: new Date().toISOString(),
  kind: "down",
  deviceId: DEVICE,
  deviceName: "testPC",
  connectionId: RDP,
  serviceLabel: "RDP",
  message: "testPC · RDP is down",
  read: false,
  ignored: false,
  ...extra,
});

function withRole(role: "admin" | "operator" | "viewer", ui: ReactNode) {
  const me: MeResponse = { ...adminSession, user: { ...adminSession.user, role } };
  return (
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <SessionContext.Provider value={me}>{ui}</SessionContext.Provider>
    </QueryClientProvider>
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Notifications bell", () => {
  it("shows the unread count, marks all read and lets operators ignore", async () => {
    const marked: unknown[] = [];
    const ignored: unknown[] = [];
    mockApi({
      "GET /api/v1/notifications": {
        items: [note("1"), note("2", { kind: "up", message: "nas is back up", read: true })],
        unread: 1,
      },
      "POST /api/v1/notifications/read": (body: unknown) => {
        marked.push(body);
        return { body: { items: [], unread: 0 } };
      },
      "POST /api/v1/alerts/ignored": (body: unknown) => {
        ignored.push(body);
        return { status: 201, body: {} };
      },
    });
    render(withRole("operator", <NotificationsBell />));
    const bell = await screen.findByRole("button", { name: "Notifications, 1 unread" });
    await userEvent.click(bell);
    const dialog = screen.getByRole("dialog", { name: "Notifications" });
    expect(within(dialog).getByText("testPC · RDP is down")).toBeInTheDocument();
    expect(within(dialog).queryByText("Alert settings and ignored alerts")).toBeNull(); // admins only
    const [ignoreButton] = within(dialog).getAllByRole("button", { name: "Ignore" });
    if (ignoreButton === undefined) throw new Error("no Ignore button");
    await userEvent.click(ignoreButton);
    await waitFor(() => {
      expect(ignored).toEqual([{ deviceId: DEVICE, connectionId: RDP }]);
    });
    await userEvent.click(within(dialog).getByRole("button", { name: "Mark all read" }));
    await waitFor(() => {
      expect(marked).toEqual([{ all: true }]);
    });
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("has no Ignore button for viewers", async () => {
    mockApi({ "GET /api/v1/notifications": { items: [note("1")], unread: 1 } });
    render(withRole("viewer", <NotificationsBell />));
    await userEvent.click(await screen.findByRole("button", { name: "Notifications, 1 unread" }));
    expect(screen.getByText("testPC · RDP is down")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Ignore" })).toBeNull();
  });
});

describe("Alerts page", () => {
  const settings = {
    email: { enabled: false, userIds: [], addresses: [] },
    mailReady: false,
    candidates: [{ id: adminSession.user.id, username: "admin", email: "admin@example.test" }],
    recipients: [],
  };

  it("explains that e-mail is not set up, checks addresses and saves", async () => {
    const saves: unknown[] = [];
    mockApi({
      "GET /api/v1/settings/alerts": settings,
      "PUT /api/v1/settings/alerts": (body: unknown) => {
        saves.push(body);
        return { body: { ...settings, email: (body as { email: unknown }).email } };
      },
      "GET /api/v1/alerts/ignored": {
        items: [
          {
            id: "0190a0a0-0000-7000-8000-000000000601",
            deviceId: DEVICE,
            deviceName: "testPC",
            connectionId: RDP,
            serviceLabel: "RDP",
            ignoredBy: "noc.op",
            ignoredAt: "2026-12-03T07:00:00.000Z",
          },
        ],
      },
    });
    render(withRole("admin", <AlertsPanel />));
    expect(await screen.findByRole("note")).toHaveTextContent("E-mail is not set up");
    expect(await screen.findByText(/noc\.op/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Resume alerts" })).toBeInTheDocument();

    await userEvent.click(screen.getByLabelText("Send alerts by e-mail"));
    await userEvent.click(screen.getByRole("checkbox", { name: /admin/ }));
    const box = screen.getByLabelText(/Other addresses/);
    await userEvent.type(box, "noc@example.test{Enter}oops");
    expect(screen.getByRole("alert")).toHaveTextContent("oops");
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    await userEvent.type(box, "{Backspace}{Backspace}{Backspace}{Backspace}");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(saves).toEqual([
        {
          email: {
            enabled: true,
            userIds: [adminSession.user.id],
            addresses: ["noc@example.test"],
          },
        },
      ]);
    });
  });

  it("is for admins only", () => {
    mockApi({});
    render(withRole("operator", <AlertsPanel />));
    expect(screen.getByRole("status")).toHaveTextContent(/admin/i);
  });

  it("parses one address per line or comma-separated", () => {
    expect(parseAddresses("a@x.test, b@x.test\n\nbad\nA@x.test")).toEqual({
      addresses: ["a@x.test", "b@x.test"],
      invalid: ["bad"],
    });
  });
});

describe("service dots", () => {
  it("shows one chip per service, ignored ones struck through", () => {
    const services: ConnectionStatus[] = [
      {
        connectionId: "0190a0a0-0000-7000-8000-000000000402",
        protocol: "ssh",
        port: 22,
        label: "SSH",
        status: "online",
        latencyMs: 2,
        alertsIgnored: false,
      },
      {
        connectionId: RDP,
        protocol: "rdp",
        port: 3389,
        label: "RDP",
        status: "offline",
        latencyMs: null,
        alertsIgnored: true,
      },
    ];
    render(<ServiceChips services={services} />);
    expect(screen.getByText("SSH")).toBeInTheDocument();
    expect(screen.getByText("RDP").closest("[title]")?.getAttribute("title")).toMatch(
      /offline.*ignored/i,
    );
    expect(STATUS_DOT.degraded).toContain("amber");
  });
});
