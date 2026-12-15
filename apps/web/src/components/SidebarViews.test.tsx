import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import type { ReactNode } from "react";
import { DEFAULT_PREFERENCES } from "@pitikaconsole/shared";
import type { UserPreferences } from "@pitikaconsole/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppShell } from "./AppShell";
import { Sidebar } from "./Sidebar";
import { AUTO_HIDE_DELAY_MS } from "../lib/autoHidePanel";
import { toggleCollapsed, visibleSidebarViews } from "../lib/sidebarViews";
import type { Device } from "@pitikaconsole/shared";
import { SessionContext } from "../lib/session";
import { useDeviceStatusStore } from "../stores/deviceStatus";
import { usePreferencesStore } from "../stores/preferences";
import { useWorkspaceStore } from "../stores/workspace";
import type { OpenPanelRequest } from "../stores/workspace";
import { adminSession, mockApi } from "../test/fakeApi";

// CI runners are slower than a dev box: these tests render the whole AppShell, so give the
// async queries and each test more headroom than the defaults (1 s / 5 s).
configure({ asyncUtilTimeout: 5000 });
vi.setConfig({ testTimeout: 20_000 });

const T = "2026-12-04T08:00:00.000Z";
const id = (n: number) => `0190a0a0-0000-7000-8000-${String(n).padStart(12, "0")}`;
const LAB = { id: id(1), name: "Lab", parentId: null, createdAt: T, updatedAt: T };
const VMS = { id: id(2), name: "VMs", parentId: null, createdAt: T, updatedAt: T };
const conn = (n: number, deviceId: string, protocol: string, port: number) => ({
  id: id(n),
  deviceId,
  protocol,
  port,
  credentialId: id(900),
  signIn: "shared",
  adUsernameFormat: null,
  adDomain: null,
  options: {},
  createdAt: T,
});
const device = (n: number, name: string, groupId: string, connections: unknown[]) => ({
  id: id(n),
  name,
  host: `10.0.0.${String(n)}`,
  tags: [],
  groupId,
  osType: "linux",
  notes: null,
  favorite: false,
  createdAt: T,
  updatedAt: T,
  connections,
});
const SWITCH = device(11, "core-switch", LAB.id, [
  conn(101, id(11), "ssh", 22),
  conn(102, id(11), "telnet", 23),
]);
const APEX = device(12, "apex-one", VMS.id, [
  conn(103, id(12), "rdp", 3389),
  conn(104, id(12), "rdp", 3390),
]);

function routes(prefs: Partial<UserPreferences> = {}) {
  return {
    "GET /api/v1/groups": { items: [LAB, VMS] },
    "GET /api/v1/devices": { items: [SWITCH, APEX] },
    "GET /api/v1/devices/status": { items: [] },
    "GET /api/v1/me/preferences": { ...DEFAULT_PREFERENCES, ...prefs },
    "PUT /api/v1/me/preferences": DEFAULT_PREFERENCES,
    "POST /api/v1/ws/ticket": () => ({
      status: 401,
      body: { error: { code: "unauthorized", message: "no" } },
    }),
  };
}

function withSession(ui: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return (
    <QueryClientProvider client={client}>
      <SessionContext.Provider value={adminSession}>{ui}</SessionContext.Provider>
    </QueryClientProvider>
  );
}

async function loadPrefs(prefs: Partial<UserPreferences> = {}) {
  mockApi(routes(prefs));
  await act(async () => {
    await usePreferencesStore.getState().load(adminSession.user.id);
  });
}

function savedBodies(): Record<string, unknown>[] {
  return vi
    .mocked(fetch)
    .mock.calls.filter(([url, init]) => url === "/api/v1/me/preferences" && init?.method === "PUT")
    .map(([, init]) => JSON.parse(init?.body as string) as Record<string, unknown>);
}

let openPanel: ReturnType<typeof vi.fn<(request: OpenPanelRequest) => void>>;

beforeEach(() => {
  usePreferencesStore.getState().reset();
  useDeviceStatusStore.setState({ byId: {} });
  openPanel = vi.fn<(request: OpenPanelRequest) => void>();
  useWorkspaceStore.setState({ openPanel });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("toggleCollapsed", () => {
  it("adds and removes ids and drops groups that no longer exist", () => {
    const known = new Set(["a", "b"]);
    expect(toggleCollapsed([], "a", known)).toEqual(["a"]);
    expect(toggleCollapsed(["a"], "a", known)).toEqual([]);
    expect(toggleCollapsed(["gone", "a"], "b", known)).toEqual(["a", "b"]);
  });
});

describe("Sidebar groups", () => {
  it("remembers collapsed groups for the user (kept after a reload)", async () => {
    await loadPrefs();
    const { unmount } = render(withSession(<Sidebar open onClose={() => undefined} />));
    const tree = await screen.findByRole("tree", { name: "Device tree" });
    await waitFor(() => {
      expect(tree).toHaveTextContent("core-switch");
    });
    await userEvent.click(screen.getByRole("button", { name: "Collapse Lab" }));
    expect(tree).not.toHaveTextContent("core-switch");
    expect(usePreferencesStore.getState().prefs.collapsedGroups).toEqual([LAB.id]);
    await act(async () => {
      await usePreferencesStore.getState().flush();
    });
    expect(savedBodies()).toContainEqual({ collapsedGroups: [LAB.id] });
    unmount();

    // "Reload": the server sends the saved list back and Lab starts collapsed.
    usePreferencesStore.getState().reset();
    await loadPrefs({ collapsedGroups: [LAB.id] });
    render(withSession(<Sidebar open onClose={() => undefined} />));
    const again = await screen.findByRole("tree", { name: "Device tree" });
    await waitFor(() => {
      expect(again).toHaveTextContent("apex-one");
    });
    expect(again).not.toHaveTextContent("core-switch");
    expect(screen.getByRole("button", { name: "Expand Lab" })).toBeInTheDocument();
  });
});

describe("Sidebar views", () => {
  it("RDP lists one row per RDP connection and opens it with one click", async () => {
    await loadPrefs({ sidebarView: "rdp" });
    render(withSession(<Sidebar open onClose={() => undefined} />));
    const tree = await screen.findByRole("tree", { name: "RDP connections" });
    await waitFor(() => {
      expect(within(tree).getAllByRole("button", { name: /^Open RDP on apex-one/ })).toHaveLength(
        2,
      );
    });
    // The group with no RDP connections is hidden.
    expect(tree).not.toHaveTextContent("Lab");
    expect(tree).toHaveTextContent("VMs");
    expect(screen.getByPlaceholderText("Search RDP connections…")).toBeInTheDocument();

    await userEvent.click(
      screen.getByRole("button", { name: "Open RDP on apex-one (10.0.0.12:3390)" }),
    );
    expect(openPanel).toHaveBeenCalledTimes(1);
    expect(openPanel.mock.calls[0]?.[0]).toMatchObject({
      component: "remote",
      params: { connectionId: id(104), protocol: "rdp" },
    });
  });

  it("shows each connection's own status dot", async () => {
    await loadPrefs({ sidebarView: "ssh" });
    useDeviceStatusStore.setState({
      byId: {
        [id(11)]: {
          deviceId: id(11),
          status: "degraded",
          checkedAt: T,
          latencyMs: 1,
          alertsIgnored: false,
          services: [
            {
              connectionId: id(101),
              protocol: "ssh",
              port: 22,
              label: "SSH",
              status: "offline",
              latencyMs: null,
              alertsIgnored: false,
            },
            {
              connectionId: id(102),
              protocol: "telnet",
              port: 23,
              label: "Telnet",
              status: "online",
              latencyMs: 1,
              alertsIgnored: false,
            },
          ],
        },
      },
    });
    render(withSession(<Sidebar open onClose={() => undefined} />));
    const row = await screen.findByRole("button", { name: /^Open SSH on core-switch/ });
    expect(within(row).getByRole("img", { name: "offline" })).toBeInTheDocument();
  });

  it("falls back to Devices when the saved type has no connections", async () => {
    await loadPrefs({ sidebarView: "vnc" });
    render(withSession(<Sidebar open onClose={() => undefined} />));
    expect((await screen.findAllByRole("button", { name: /core-switch/ })).length).toBeGreaterThan(
      0,
    );
    expect(screen.queryByText("No connections of this type")).toBeNull();
  });

  it("rail lists Docker only when a Docker connection exists", () => {
    const devices = [SWITCH, APEX] as unknown as Device[];
    expect(visibleSidebarViews(devices).map((v) => v.view)).toEqual([
      "devices",
      "rdp",
      "ssh",
      "telnet",
    ]);
    const withDocker = [
      ...devices,
      device(13, "nas", VMS.id, [conn(105, id(13), "docker", 2375)]),
    ] as unknown as Device[];
    expect(visibleSidebarViews(withDocker).map((v) => v.view)).toContain("docker");
  });
});

describe("Icon strip and pin", () => {
  it("strip buttons have vertical labels with counts and switch the list (saved)", async () => {
    mockApi(routes());
    render(withSession(<AppShell />));
    await screen.findByTestId("workspace");
    const rail = screen.getByRole("navigation", { name: "Device list views" });
    await waitFor(() => {
      expect(within(rail).getByRole("button", { name: "RDP (2)" })).toBeInTheDocument();
    });
    expect(within(rail).getByRole("button", { name: "Devices (2)" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(within(rail).getByRole("button", { name: "Telnet (1)" })).toBeInTheDocument();
    // No Web UI / VNC / Docker connections in the fixture: those buttons do not appear.
    expect(within(rail).queryByRole("button", { name: /^Web UI/ })).toBeNull();
    expect(within(rail).queryByRole("button", { name: /^VNC/ })).toBeNull();
    expect(within(rail).queryByRole("button", { name: /^Docker/ })).toBeNull();
    await userEvent.click(within(rail).getByRole("button", { name: "Telnet (1)" }));
    expect(usePreferencesStore.getState().prefs.sidebarView).toBe("telnet");
    expect(await screen.findByRole("tree", { name: "Telnet connections" })).toHaveTextContent(
      "core-switch",
    );
  });

  it.each([
    ["", false],
    [" (StrictMode, as in dev)", true],
  ])(
    "pinned by default; unpinned the panel slides over the tabs and hides after the pointer leaves%s",
    async (_label, strict) => {
      mockApi(routes());
      render(
        withSession(
          strict ? (
            <StrictMode>
              <AppShell />
            </StrictMode>
          ) : (
            <AppShell />
          ),
        ),
      );
      await screen.findByTestId("workspace");
      const aside = screen.getByRole("complementary", { name: "Devices" });
      expect(aside).toHaveAttribute("data-mode", "docked");
      expect(screen.getByRole("separator", { name: "Resize device list" })).toBeInTheDocument();

      fireEvent.pointerEnter(aside);
      await userEvent.click(screen.getByRole("button", { name: "Unpin device list" }));
      expect(usePreferencesStore.getState().prefs.sidebarPinned).toBe(false);
      expect(aside).toHaveAttribute("data-mode", "overlay");
      expect(aside).toHaveClass("md:flex");
      expect(screen.queryByRole("separator", { name: "Resize device list" })).toBeNull();

      vi.useFakeTimers();
      fireEvent.pointerLeave(aside);
      act(() => {
        vi.advanceTimersByTime(AUTO_HIDE_DELAY_MS - 50);
      });
      expect(aside).toHaveClass("md:flex");
      act(() => {
        vi.advanceTimersByTime(100);
      });
      expect(aside).toHaveClass("md:hidden");

      // Hovering the strip brings it back.
      const rail = screen.getByRole("navigation", { name: "Device list views" });
      fireEvent.pointerEnter(rail);
      expect(aside).toHaveClass("md:flex");

      // While the search box has focus it stays open.
      fireEvent.pointerLeave(rail);
      fireEvent.pointerEnter(aside);
      act(() => {
        screen.getByRole("searchbox").focus();
      });
      fireEvent.pointerLeave(aside);
      act(() => {
        vi.advanceTimersByTime(AUTO_HIDE_DELAY_MS * 4);
      });
      expect(aside).toHaveClass("md:flex");

      // Esc hides it and puts focus on the strip without reopening it.
      fireEvent.keyDown(screen.getByRole("searchbox"), { key: "Escape" });
      expect(aside).toHaveClass("md:hidden");
      expect(within(rail).getByRole("button", { name: /^Devices/ })).toHaveFocus();
    },
  );

  it("starts unpinned and hidden when the user saved that", async () => {
    mockApi(routes({ sidebarPinned: false }));
    render(withSession(<AppShell />));
    await screen.findByTestId("workspace");
    const aside = screen.getByRole("complementary", { name: "Devices" });
    await waitFor(() => {
      expect(aside).toHaveAttribute("data-mode", "overlay");
    });
    await waitFor(
      () => {
        expect(aside).toHaveClass("md:hidden");
      },
      { timeout: AUTO_HIDE_DELAY_MS * 4 },
    );
  });
});
