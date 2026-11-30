import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import type { MeResponse } from "@pitikaconsole/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Sidebar } from "../../components/Sidebar";
import { SessionContext } from "../../lib/session";
import { useDeviceStatusStore } from "../../stores/deviceStatus";
import { useWorkspaceStore } from "../../stores/workspace";
import type { OpenPanelRequest } from "../../stores/workspace";
import { adminSession, mockApi } from "../../test/fakeApi";

const DEVICE_ID = "0190a0a0-0000-7000-8000-000000000301";
const CRED_ID = "0190a0a0-0000-7000-8000-000000000401";
const conn = (id: string, protocol: string, port: number, extra: Record<string, unknown> = {}) => ({
  id: `0190a0a0-0000-7000-8000-00000000050${id}`,
  deviceId: DEVICE_ID,
  protocol,
  port,
  credentialId: CRED_ID,
  options: {},
  createdAt: "2026-11-28T10:00:00.000Z",
  ...extra,
});
const device = (connections: unknown[]) => ({
  id: DEVICE_ID,
  name: "pitika-host",
  host: "192.168.1.129",
  tags: [],
  groupId: null,
  osType: "linux",
  notes: null,
  favorite: false,
  createdAt: "2026-11-28T10:00:00.000Z",
  updatedAt: "2026-11-28T10:00:00.000Z",
  connections,
});

const FULL = [
  conn("1", "ssh", 22),
  conn("2", "rdp", 3389),
  conn("3", "web", 443, { credentialId: null, options: { url: "https://192.168.1.129/" } }),
];
const DOCKER = conn("4", "docker", 2375, { credentialId: null, options: {} });

const viewerSession: MeResponse = {
  ...adminSession,
  user: { ...adminSession.user, username: "viewer", role: "viewer" },
};

function renderSidebar(devices: unknown[], session: MeResponse = adminSession) {
  mockApi({
    "GET /api/v1/groups": { items: [] },
    "GET /api/v1/devices": { items: devices },
    "GET /api/v1/credentials": {
      items: [
        {
          id: CRED_ID,
          label: "admin (admin)",
          username: "admin",
          secretType: "password",
          hasPassphrase: false,
          createdAt: "2026-11-28T10:00:00.000Z",
          updatedAt: "2026-11-28T10:00:00.000Z",
        },
      ],
    },
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const ui: ReactNode = (
    <QueryClientProvider client={client}>
      <SessionContext.Provider value={session}>
        <Sidebar open onClose={() => undefined} />
      </SessionContext.Provider>
    </QueryClientProvider>
  );
  render(ui);
}

type OpenPanel = (request: OpenPanelRequest) => void;
let openPanel: ReturnType<typeof vi.fn<OpenPanel>>;

beforeEach(() => {
  useDeviceStatusStore.setState({ byId: {} });
  openPanel = vi.fn<OpenPanel>();
  useWorkspaceStore.setState({ openPanel });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function openChooser() {
  await userEvent.click(await screen.findByRole("button", { name: /pitika-host\s*192\.168/ }));
  return screen.getByRole("menu", { name: "Connect to pitika-host" });
}

describe("Connect chooser", () => {
  it("lists every connection plus Services, and does not open the edit form", async () => {
    renderSidebar([device([...FULL, DOCKER])]);
    const menu = await openChooser();
    expect(openPanel).not.toHaveBeenCalled();
    const items = within(menu).getAllByRole("menuitem");
    expect(items.map((i) => i.textContent)).toEqual([
      expect.stringContaining("SSH"),
      expect.stringContaining("RDP"),
      expect.stringContaining("Web"),
      expect.stringContaining("Docker containers"),
      expect.stringContaining("Services (systemd)"),
      "Edit device…",
    ]);
    expect(await within(menu).findAllByText(/admin \(admin\)/)).toHaveLength(2);
    for (const item of items.slice(0, 5)) expect(item).not.toHaveAttribute("aria-disabled", "true");
    expect(items[1]).not.toHaveTextContent("Coming in Phase");
    expect(items[2]).toHaveTextContent("https://192.168.1.129/");
    expect(items[0]).toHaveFocus();

    await userEvent.click(items[3] as HTMLElement);
    expect(openPanel).toHaveBeenCalledWith(
      expect.objectContaining({
        id: `services:${DOCKER.id}`,
        component: "services",
        params: expect.objectContaining({ connectionId: DOCKER.id, kind: "docker" }) as unknown,
      }),
    );
  });

  it("opens the systemd Services panel from the SSH connection", async () => {
    renderSidebar([device(FULL)]);
    const menu = await openChooser();
    await userEvent.click(within(menu).getByRole("menuitem", { name: /Services \(systemd\)/ }));
    expect(openPanel).toHaveBeenCalledWith(
      expect.objectContaining({
        id: `services:${FULL[0]?.id ?? ""}`,
        title: "Services: pitika-host",
        params: expect.objectContaining({ kind: "systemd" }) as unknown,
      }),
    );
  });

  it("opens Windows services over WinRM (and still over SSH)", async () => {
    const win = { ...device([conn("1", "ssh", 22), conn("5", "winrm", 5986)]), osType: "windows" };
    renderSidebar([win]);
    const menu = await openChooser();
    const items = within(menu).getAllByRole("menuitem");
    expect(items[1]).toHaveTextContent("Windows services (WinRM)");
    expect(items[1]).not.toHaveAttribute("aria-disabled", "true");
    expect(items[2]).toHaveTextContent("Windows services");
    await userEvent.click(items[1] as HTMLElement);
    expect(openPanel).toHaveBeenCalledWith(
      expect.objectContaining({
        id: `services:${conn("5", "winrm", 5986).id}`,
        component: "services",
        params: expect.objectContaining({ kind: "windows" }) as unknown,
      }),
    );
  });

  it("lets viewers open WinRM services read-only and needs a credential", async () => {
    const win = {
      ...device([conn("5", "winrm", 5986), conn("6", "winrm", 5985, { credentialId: null })]),
      osType: "windows",
    };
    renderSidebar([win], viewerSession);
    const menu = await openChooser();
    const items = within(menu).getAllByRole("menuitem");
    expect(items[0]).not.toHaveAttribute("aria-disabled", "true");
    expect(items[1]).toHaveAttribute("aria-disabled", "true");
    expect(items[1]).toHaveTextContent("No credential");
  });

  it("lets viewers open Services read-only but not sessions", async () => {
    renderSidebar([device([...FULL, DOCKER])], viewerSession);
    const menu = await openChooser();
    const items = within(menu).getAllByRole("menuitem");
    expect(items[0]).toHaveAttribute("aria-disabled", "true");
    expect(items[3]).not.toHaveAttribute("aria-disabled", "true");
    expect(items[4]).toHaveTextContent("read-only list");
    await userEvent.click(items[4] as HTMLElement);
    expect(openPanel).toHaveBeenCalledWith(expect.objectContaining({ component: "services" }));
  });

  it("opens a web tab from the Web entry", async () => {
    renderSidebar([device(FULL)]);
    const menu = await openChooser();
    await userEvent.click(within(menu).getAllByRole("menuitem")[2] as HTMLElement);
    expect(openPanel).toHaveBeenCalledWith(
      expect.objectContaining({
        component: "web",
        title: "Web: pitika-host",
        params: expect.objectContaining({ connectionId: expect.any(String) as string }) as object,
      }),
    );
  });

  it("opens an RDP remote tab from the RDP entry", async () => {
    renderSidebar([device(FULL)]);
    const menu = await openChooser();
    await userEvent.click(within(menu).getAllByRole("menuitem")[1] as HTMLElement);
    expect(openPanel).toHaveBeenCalledWith(
      expect.objectContaining({
        component: "remote",
        title: "RDP: pitika-host",
        params: expect.objectContaining({
          connectionId: FULL[1]?.id,
          protocol: "rdp",
        }) as unknown,
      }),
    );
  });

  it("enables VNC and Telnet without a saved credential, but not SSH", async () => {
    renderSidebar([
      device([
        conn("1", "ssh", 22, { credentialId: null }),
        conn("2", "vnc", 5900, { credentialId: null }),
        conn("4", "telnet", 23, { credentialId: null }),
      ]),
    ]);
    const menu = await openChooser();
    const items = within(menu).getAllByRole("menuitem");
    expect(items[0]).toHaveAttribute("aria-disabled", "true");
    expect(items[1]).not.toHaveAttribute("aria-disabled", "true");
    expect(items[2]).not.toHaveAttribute("aria-disabled", "true");
    await userEvent.click(items[2] as HTMLElement);
    expect(openPanel).toHaveBeenCalledWith(
      expect.objectContaining({ component: "remote", title: "Telnet: pitika-host" }),
    );
  });

  it("opens an SSH terminal tab from the SSH entry", async () => {
    renderSidebar([device(FULL)]);
    const menu = await openChooser();
    await userEvent.click(within(menu).getAllByRole("menuitem")[0] as HTMLElement);
    expect(openPanel).toHaveBeenCalledWith(
      expect.objectContaining({
        component: "terminal",
        title: "SSH: pitika-host",
        params: expect.objectContaining({ connectionId: FULL[0]?.id }) as unknown,
      }),
    );
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("opens the separate edit tab from Edit device… and from the pencil", async () => {
    renderSidebar([device(FULL)]);
    const menu = await openChooser();
    await userEvent.click(within(menu).getByRole("menuitem", { name: "Edit device…" }));
    const editRequest = {
      id: `device:${DEVICE_ID}`,
      component: "device",
      title: "Edit · pitika-host",
      params: { deviceId: DEVICE_ID },
    };
    expect(openPanel).toHaveBeenLastCalledWith(editRequest);
    await userEvent.click(screen.getByRole("button", { name: "Edit pitika-host" }));
    expect(openPanel).toHaveBeenCalledTimes(2);
    expect(openPanel).toHaveBeenLastCalledWith(editRequest);
  });

  it("supports the keyboard: Enter opens, arrows move, Esc closes and returns focus", async () => {
    renderSidebar([device(FULL)]);
    const row = await screen.findByRole("button", { name: /pitika-host\s*192\.168/ });
    row.focus();
    await userEvent.keyboard("{Enter}");
    const items = within(screen.getByRole("menu")).getAllByRole("menuitem");
    expect(items[0]).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}");
    expect(items[1]).toHaveFocus();
    await userEvent.keyboard("{ArrowUp}{ArrowUp}");
    expect(items[4]).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(row).toHaveFocus();
  });

  it("closes on a click outside", async () => {
    renderSidebar([device(FULL)]);
    await openChooser();
    await userEvent.click(screen.getByLabelText("Search devices"));
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("shows an empty state with Add connection", async () => {
    renderSidebar([device([])]);
    const menu = await openChooser();
    expect(within(menu).getByText("No connections yet")).toBeInTheDocument();
    await userEvent.click(within(menu).getByRole("menuitem", { name: "Add connection…" }));
    expect(openPanel).toHaveBeenCalledWith(
      expect.objectContaining({ id: `device:${DEVICE_ID}`, component: "device" }),
    );
  });

  it("lets viewers see connections but not open sessions", async () => {
    renderSidebar([device(FULL)], viewerSession);
    const menu = await openChooser();
    const items = within(menu).getAllByRole("menuitem");
    expect(items[0]).toHaveAttribute("aria-disabled", "true");
    expect(items[0]).toHaveTextContent("Viewers can't open sessions");
    await userEvent.click(items[0] as HTMLElement);
    expect(openPanel).not.toHaveBeenCalled();
    expect(within(menu).getByRole("menuitem", { name: "View details…" })).toBeInTheDocument();
    const credentialCalls = vi
      .mocked(fetch)
      .mock.calls.filter(([input]) => typeof input === "string" && input.includes("/credentials"));
    expect(credentialCalls).toHaveLength(0);
  });
});
