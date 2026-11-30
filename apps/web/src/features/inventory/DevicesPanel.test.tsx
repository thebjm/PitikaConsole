import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { MeResponse } from "@pitikaconsole/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UserMenu } from "../../components/UserMenu";
import { SessionContext } from "../../lib/session";
import { useDeviceStatusStore } from "../../stores/deviceStatus";
import { useWorkspaceStore } from "../../stores/workspace";
import type { OpenPanelRequest } from "../../stores/workspace";
import { adminSession, mockApi } from "../../test/fakeApi";
import type { Routes } from "../../test/fakeApi";
import { DevicesPanel } from "./DevicesPanel";

const T = "2026-11-28T10:00:00.000Z";
const id = (n: number) => `0190a0a0-0000-7000-8000-${String(n).padStart(12, "0")}`;
const GROUP = { id: id(201), name: "Lab", parentId: null, createdAt: T, updatedAt: T };
const CRED = {
  id: id(401),
  label: "admin (admin)",
  username: "admin",
  secretType: "password",
  hasPassphrase: false,
  createdAt: T,
  updatedAt: T,
};
const conn = (n: number, deviceId: string, protocol: string, port: number, extra = {}) => ({
  id: id(n),
  deviceId,
  protocol,
  port,
  credentialId: CRED.id,
  options: {},
  createdAt: T,
  ...extra,
});
const mk = (n: number, name: string, host: string, extra: Record<string, unknown> = {}) => ({
  id: id(n),
  name,
  host,
  tags: [],
  groupId: null,
  osType: "linux",
  notes: null,
  favorite: false,
  createdAt: T,
  updatedAt: T,
  connections: [],
  ...extra,
});

const NMS = mk(301, "pitika-host", "192.168.1.129", {
  groupId: GROUP.id,
  tags: ["lab"],
  favorite: true,
  connections: [
    conn(501, id(301), "ssh", 22),
    conn(502, id(301), "rdp", 3389),
    conn(503, id(301), "web", 443, {
      credentialId: null,
      options: { url: "https://192.168.1.129/" },
    }),
  ],
});
const WIN = mk(302, "winbox", "10.0.0.5", {
  osType: "windows",
  notes: "accounts pc",
  connections: [conn(504, id(302), "rdp", 3389)],
});
const ALPHA = mk(303, "alpha-router", "10.0.0.1", { osType: "network" });

const viewerSession: MeResponse = {
  ...adminSession,
  user: { ...adminSession.user, username: "viewer", role: "viewer" },
};

type OpenPanel = (request: OpenPanelRequest) => void;
let openPanel: ReturnType<typeof vi.fn<OpenPanel>>;
let closePanel: ReturnType<typeof vi.fn<(id: string) => void>>;

function renderPanel(
  devices: unknown[],
  session: MeResponse = adminSession,
  routes: Routes = {},
  ui = <DevicesPanel />,
) {
  const fetchMock = mockApi({
    "GET /api/v1/groups": { items: [GROUP] },
    "GET /api/v1/devices": { items: devices },
    "GET /api/v1/credentials": { items: [CRED] },
    "GET /api/v1/vault": { initialized: true, locked: false },
    ...routes,
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <SessionContext.Provider value={session}>{ui}</SessionContext.Provider>
    </QueryClientProvider>,
  );
  return fetchMock;
}

const bodyRows = async () => {
  const table = await screen.findByRole("table", { name: "Devices" });
  return within(table)
    .getAllByRole("row")
    .slice(1)
    .map((r) => r.getAttribute("aria-label") ?? r.textContent);
};

beforeEach(() => {
  useDeviceStatusStore.setState({
    byId: {
      [id(301)]: { deviceId: id(301), status: "online", latencyMs: 1, checkedAt: T },
      [id(302)]: { deviceId: id(302), status: "offline", latencyMs: null, checkedAt: T },
    } as never,
  });
  openPanel = vi.fn<OpenPanel>();
  closePanel = vi.fn<(id: string) => void>();
  useWorkspaceStore.setState({ openPanel, closePanel });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Devices page", () => {
  it("lists every device with status, group, connection badges and credential labels", async () => {
    renderPanel([NMS, WIN, ALPHA]);
    expect(await bodyRows()).toEqual([
      "alpha-router 10.0.0.1",
      "pitika-host 192.168.1.129",
      "winbox 10.0.0.5",
    ]);
    const row = screen.getByRole("row", { name: "pitika-host 192.168.1.129" });
    expect(within(row).getByText("SSH:22")).toBeInTheDocument();
    expect(within(row).getByText("RDP:3389")).toBeInTheDocument();
    expect(within(row).getByText("Web")).toHaveAttribute("title", "https://192.168.1.129/");
    expect(within(row).getByText("Lab")).toBeInTheDocument();
    expect(within(row).getByRole("img", { name: "online" })).toBeInTheDocument();
    expect(await within(row).findByText("admin (admin)")).toBeInTheDocument();
    expect(within(row).getByLabelText("favorite")).toBeInTheDocument();
    expect(screen.getByText("3 of 3")).toBeInTheDocument();
  });

  it("searches and filters by group, protocol, OS and status", async () => {
    renderPanel([NMS, WIN, ALPHA]);
    await bodyRows();
    await userEvent.type(screen.getByLabelText("Search devices"), "accounts");
    expect(await bodyRows()).toEqual(["winbox 10.0.0.5"]);
    await userEvent.clear(screen.getByLabelText("Search devices"));

    await userEvent.selectOptions(screen.getByLabelText("Filter by protocol"), "rdp");
    expect(await bodyRows()).toEqual(["pitika-host 192.168.1.129", "winbox 10.0.0.5"]);
    await userEvent.selectOptions(screen.getByLabelText("Filter by OS"), "windows");
    expect(await bodyRows()).toEqual(["winbox 10.0.0.5"]);
    await userEvent.selectOptions(screen.getByLabelText("Filter by OS"), "");
    await userEvent.selectOptions(screen.getByLabelText("Filter by status"), "online");
    expect(await bodyRows()).toEqual(["pitika-host 192.168.1.129"]);
    await userEvent.selectOptions(screen.getByLabelText("Filter by status"), "");
    await userEvent.selectOptions(screen.getByLabelText("Filter by protocol"), "");
    await userEvent.selectOptions(screen.getByLabelText("Filter by group"), "none");
    expect(await bodyRows()).toEqual(["alpha-router 10.0.0.1", "winbox 10.0.0.5"]);
    await userEvent.selectOptions(screen.getByLabelText("Filter by group"), GROUP.id);
    await userEvent.type(screen.getByLabelText("Search devices"), "zzz");
    expect(screen.getByText("No devices match these filters.")).toBeInTheDocument();
  });

  it("sorts by column and toggles direction", async () => {
    renderPanel([NMS, WIN, ALPHA]);
    await bodyRows();
    await userEvent.click(screen.getByRole("button", { name: /^Name/ }));
    expect(await bodyRows()).toEqual([
      "winbox 10.0.0.5",
      "pitika-host 192.168.1.129",
      "alpha-router 10.0.0.1",
    ]);
    await userEvent.click(screen.getByRole("button", { name: /^Host/ }));
    expect(await bodyRows()).toEqual([
      "alpha-router 10.0.0.1",
      "winbox 10.0.0.5",
      "pitika-host 192.168.1.129",
    ]);
    await userEvent.click(screen.getByRole("button", { name: /^Status/ }));
    expect((await bodyRows())[0]).toBe("pitika-host 192.168.1.129");
    expect(screen.getByRole("columnheader", { name: /Status/ })).toHaveAttribute(
      "aria-sort",
      "ascending",
    );
  });

  it("opens the edit tab on row click, and SSH from Connect", async () => {
    renderPanel([NMS]);
    await userEvent.click(await screen.findByRole("row", { name: "pitika-host 192.168.1.129" }));
    expect(openPanel).toHaveBeenLastCalledWith({
      id: `device:${NMS.id}`,
      component: "device",
      title: "Edit · pitika-host",
      params: { deviceId: NMS.id },
    });
    await userEvent.click(screen.getByRole("button", { name: "Connect to pitika-host" }));
    expect(openPanel).toHaveBeenCalledTimes(1);
    const menu = screen.getByRole("menu", { name: "Connect to pitika-host" });
    const items = within(menu).getAllByRole("menuitem");
    expect(items[1]).not.toHaveAttribute("aria-disabled", "true");
    await userEvent.click(items[0] as HTMLElement);
    expect(openPanel).toHaveBeenLastCalledWith(
      expect.objectContaining({ component: "terminal", title: "SSH: pitika-host" }),
    );
  });

  it("deletes a device only after confirming in the dialog", async () => {
    const deleteSpy = vi.fn(() => ({ status: 204 }));
    renderPanel([NMS, WIN], adminSession, {
      [`DELETE /api/v1/devices/${WIN.id}`]: deleteSpy,
    });
    await bodyRows();
    await userEvent.click(screen.getByRole("button", { name: "Delete winbox" }));
    const dialog = screen.getByRole("dialog", { name: "Delete device" });
    expect(dialog).toHaveTextContent("winbox");
    expect(openPanel).not.toHaveBeenCalled();
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(deleteSpy).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole("button", { name: "Delete winbox" }));
    await userEvent.click(
      within(screen.getByRole("dialog", { name: "Delete device" })).getByRole("button", {
        name: "Delete device",
      }),
    );
    await vi.waitFor(() => {
      expect(deleteSpy).toHaveBeenCalledTimes(1);
    });
    await vi.waitFor(() => {
      expect(closePanel).toHaveBeenCalledWith(`device:${WIN.id}`);
    });
  });

  it("duplicates a device with its connections and opens the copy", async () => {
    const created = { ...WIN, id: id(399), name: "winbox (copy)" };
    const createSpy = vi.fn((body: unknown) => ({ status: 201, body: { ...created, sent: body } }));
    renderPanel([WIN], adminSession, { "POST /api/v1/devices": createSpy });
    await userEvent.click(await screen.findByRole("button", { name: "Duplicate winbox" }));
    await vi.waitFor(() => {
      expect(openPanel).toHaveBeenCalledWith(
        expect.objectContaining({ id: `device:${created.id}`, title: "Edit · winbox (copy)" }),
      );
    });
    expect(createSpy.mock.calls[0]?.[0]).toMatchObject({
      name: "winbox (copy)",
      host: "10.0.0.5",
      favorite: false,
      connections: [{ protocol: "rdp", port: 3389, credentialId: CRED.id }],
    });
  });

  it("manages groups with in-app dialogs", async () => {
    const createGroup = vi.fn((body: unknown) => ({
      status: 201,
      body: { ...GROUP, id: id(202), name: "Office", sent: body },
    }));
    renderPanel([NMS], adminSession, { "POST /api/v1/groups": createGroup });
    await userEvent.click(await screen.findByRole("button", { name: "+ Add group" }));
    const dialog = screen.getByRole("dialog", { name: "Add group" });
    await userEvent.type(within(dialog).getByLabelText("Group name"), "Office");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await vi.waitFor(() => {
      expect(createGroup).toHaveBeenCalledWith({ name: "Office", parentId: null });
    });
    await userEvent.click(screen.getByRole("button", { name: "Delete group Lab" }));
    expect(screen.getByRole("dialog", { name: "Delete group" })).toHaveTextContent(
      "It must be empty",
    );
  });

  it("is read-only for viewers", async () => {
    const fetchMock = renderPanel([NMS], viewerSession);
    await bodyRows();
    expect(screen.queryByRole("button", { name: "Add device" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "+ Add group" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Delete pitika-host" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Duplicate pitika-host" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "View pitika-host" })).toBeInTheDocument();
    expect(screen.getByText("1 saved")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Connect to pitika-host" }));
    const first = within(screen.getByRole("menu")).getAllByRole("menuitem")[0];
    expect(first).toHaveAttribute("aria-disabled", "true");
    const credentialCalls = fetchMock.mock.calls.filter(
      ([input]) => typeof input === "string" && input.includes("/credentials"),
    );
    expect(credentialCalls).toHaveLength(0);
  });

  it("shows an empty state with Add device", async () => {
    renderPanel([]);
    expect(await screen.findByText("No devices yet")).toBeInTheDocument();
    const buttons = screen.getAllByRole("button", { name: "Add device" });
    await userEvent.click(buttons[buttons.length - 1] as HTMLElement);
    expect(openPanel).toHaveBeenCalledWith(
      expect.objectContaining({ id: "device:new", component: "device" }),
    );
  });

  it("is opened from the user menu for every role", async () => {
    renderPanel([], viewerSession, {}, <UserMenu />);
    await userEvent.click(screen.getByRole("button", { name: /viewer/ }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Devices" }));
    expect(openPanel).toHaveBeenCalledWith({
      id: "devices",
      component: "devices",
      title: "Devices",
    });
  });
});
