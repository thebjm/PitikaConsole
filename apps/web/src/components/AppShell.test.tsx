import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppShell } from "./AppShell";
import { Sidebar } from "./Sidebar";
import { StatusBar } from "./StatusBar";
import { ThemeToggle } from "./ThemeToggle";
import { useControlChannelStore } from "../stores/controlChannel";
import { useTerminalsStore } from "../stores/terminals";
import { useThemeStore } from "../stores/theme";
import { useSessionViewStore } from "../stores/sessionView";
import { useDeviceStatusStore } from "../stores/deviceStatus";
import { SessionContext } from "../lib/session";
import { adminSession, mockApi } from "../test/fakeApi";
import { DEFAULT_PREFERENCES } from "@pitikaconsole/shared";
import { useApplyTheme } from "../lib/applyTheme";
import { usePreferencesStore } from "../stores/preferences";

/** AppShell as main.tsx mounts it: the theme hook lives at the root. */
function ThemedShell() {
  useApplyTheme();
  return <AppShell />;
}

function withQuery(ui: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}>{ui}</QueryClientProvider>;
}

const GROUP_ID = "0190a0a0-0000-7000-8000-000000000101";
const device = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  name,
  host: `${name}.home.arpa`,
  tags: [],
  groupId: null,
  osType: "linux",
  notes: null,
  favorite: false,
  createdAt: "2026-11-28T10:00:00.000Z",
  updatedAt: "2026-11-28T10:00:00.000Z",
  connections: [],
  ...extra,
});

function withSession(ui: ReactNode) {
  return withQuery(<SessionContext.Provider value={adminSession}>{ui}</SessionContext.Provider>);
}

beforeEach(() => {
  mockApi({
    "GET /api/v1/groups": { items: [] },
    "GET /api/v1/devices": { items: [] },
    "GET /api/v1/devices/status": { items: [] },
    "GET /api/v1/vault/status": {
      initialized: true,
      locked: true,
      idleTimeoutSeconds: 900,
      autoLockAt: null,
    },
    "GET /api/v1/me/preferences": DEFAULT_PREFERENCES,
    "PUT /api/v1/me/preferences": DEFAULT_PREFERENCES,
    "POST /api/v1/ws/ticket": () => ({
      status: 401,
      body: { error: { code: "unauthorized", message: "no" } },
    }),
  });
  useDeviceStatusStore.setState({ byId: {} });
  usePreferencesStore.getState().reset();
  useThemeStore.getState().setTheme("dark");
  useControlChannelStore.setState({ status: "connecting", latencyMs: null });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("StatusBar", () => {
  it("shows the server version once /api/v1/health answers", async () => {
    render(withQuery(<StatusBar />));
    expect(screen.getByTestId("server-status")).toHaveTextContent("Checking server");
    await waitFor(() => {
      expect(screen.getByTestId("server-status")).toHaveTextContent("Server v0.1.0");
    });
    expect(fetch).toHaveBeenCalledWith("/api/v1/health", expect.anything());
  });

  it("reports an unreachable server", async () => {
    vi.mocked(fetch).mockRejectedValue(new TypeError("Failed to fetch"));
    render(withQuery(<StatusBar />));
    await waitFor(
      () => {
        expect(screen.getByTestId("server-status")).toHaveTextContent("Server unreachable");
      },
      // StatusBar retries once (1 s back-off) before giving up.
      { timeout: 4000 },
    );
  });

  it("labels active sessions by kind, not always SSH", () => {
    useTerminalsStore.setState({
      byPanel: {
        p1: { panelId: "p1", kind: "web", title: "Web: DDI", phase: "ready", sessionId: "s1" },
      },
    });
    render(withQuery(<StatusBar />));
    expect(screen.getByTestId("session-count")).toHaveTextContent("1 active web session");
    act(() => {
      useTerminalsStore.setState({
        byPanel: {
          p1: { panelId: "p1", kind: "web", title: "Web: DDI", phase: "ready", sessionId: "s1" },
          p2: { panelId: "p2", kind: "ssh", title: "SSH: srv", phase: "ready", sessionId: "s2" },
        },
      });
    });
    expect(screen.getByTestId("session-count")).toHaveTextContent(
      "2 active sessions (1 web, 1 SSH)",
    );
    useTerminalsStore.setState({ byPanel: {} });
  });

  it("shows live channel state and latency", () => {
    useControlChannelStore.setState({ status: "open", latencyMs: 7 });
    render(withQuery(<StatusBar />));
    expect(screen.getByTestId("channel-status")).toHaveTextContent("Live · 7 ms");
  });
});

describe("ThemeToggle", () => {
  it("switches between dark and light", async () => {
    render(<ThemeToggle />);
    await userEvent.click(screen.getByRole("button", { name: "Switch to light theme" }));
    expect(useThemeStore.getState().theme).toBe("light");
    expect(screen.getByRole("button", { name: "Switch to dark theme" })).toBeInTheDocument();
  });
});

describe("Sidebar", () => {
  it("shows the empty device tree and echoes the search", async () => {
    render(withSession(<Sidebar open onClose={() => undefined} />));
    expect(await screen.findByText("No devices yet")).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("Search devices"), "nas");
    expect(screen.getByText("No devices match “nas”.")).toBeInTheDocument();
  });

  it("nests devices under groups, filters by tag and favorites, and shows status dots", async () => {
    mockApi({
      "GET /api/v1/groups": {
        items: [
          { id: GROUP_ID, name: "Homelab", parentId: null, createdAt: "2026-11-28T10:00:00.000Z" },
        ],
      },
      "GET /api/v1/devices": {
        items: [
          device("0190a0a0-0000-7000-8000-000000000201", "pve-01", {
            groupId: GROUP_ID,
            tags: ["proxmox"],
          }),
          device("0190a0a0-0000-7000-8000-000000000202", "nas", {
            favorite: true,
            tags: ["storage"],
          }),
        ],
      },
    });
    useDeviceStatusStore.setState({
      byId: {
        "0190a0a0-0000-7000-8000-000000000201": {
          deviceId: "0190a0a0-0000-7000-8000-000000000201",
          status: "online",
          checkedAt: "2026-11-28T10:00:00.000Z",
          latencyMs: 2,
          services: [],
          alertsIgnored: false,
        },
      },
    });
    render(withSession(<Sidebar open onClose={() => undefined} />));
    const tree = await screen.findByRole("tree", { name: "Device tree" });
    await waitFor(() => {
      expect(tree).toHaveTextContent("pve-01");
    });
    expect(tree).toHaveTextContent("Homelab");
    expect(screen.getByRole("img", { name: "online" })).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "unknown" })).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "#storage" }));
    expect(tree).toHaveTextContent("nas");
    expect(tree).not.toHaveTextContent("pve-01");
    await userEvent.click(screen.getByRole("button", { name: "#storage" }));

    await userEvent.click(screen.getByRole("button", { name: "★ Favorites" }));
    expect(tree).not.toHaveTextContent("Homelab");
    expect(tree).toHaveTextContent("nas");
  });
});

describe("AppShell", () => {
  it("renders header, device sidebar, workspace and status bar, and applies the theme", async () => {
    render(withSession(<ThemedShell />));
    expect(screen.getByText("PitikaConsole", { selector: "span" })).toBeInTheDocument();
    expect(screen.getByRole("complementary", { name: "Devices" })).toBeInTheDocument();
    expect(await screen.findByText("Vault locked.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /admin/ })).toBeInTheDocument();
    expect(await screen.findByTestId("workspace")).toBeInTheDocument();
    expect(document.documentElement).toHaveClass("dark");

    await userEvent.click(screen.getByRole("button", { name: "Switch to light theme" }));
    expect(document.documentElement).not.toHaveClass("dark");
    await waitFor(() => {
      expect(screen.getByTestId("server-status")).toHaveTextContent("Server v0.1.0");
    });
  });

  it("the device list can be resized and the width is saved for the user", async () => {
    render(withSession(<ThemedShell />));
    await screen.findByTestId("workspace");
    const aside = screen.getByRole("complementary", { name: "Devices" });
    const handle = screen.getByRole("separator", { name: "Resize device list" });
    expect(aside.style.getPropertyValue("--pc-sidebar-width")).toBe("256px");
    act(() => {
      handle.focus();
    });
    await userEvent.keyboard("{ArrowRight}{ArrowRight}");
    expect(aside.style.getPropertyValue("--pc-sidebar-width")).toBe("288px");
    expect(usePreferencesStore.getState().prefs.sidebarWidth).toBe(288);
    await act(async () => {
      await usePreferencesStore.getState().flush();
    });
    const bodies = vi
      .mocked(fetch)
      .mock.calls.filter(
        ([url, init]) => url === "/api/v1/me/preferences" && init?.method === "PUT",
      )
      .map(([, init]) => JSON.parse(init?.body as string) as Record<string, unknown>);
    expect(bodies).toContainEqual(expect.objectContaining({ sidebarWidth: 288 }));

    // Hiding the device list also hides the handle.
    await userEvent.click(screen.getByRole("button", { name: "Toggle device list" }));
    expect(screen.queryByRole("separator", { name: "Resize device list" })).toBeNull();
  });

  it("starts at the saved width", async () => {
    mockApi({
      "GET /api/v1/groups": { items: [] },
      "GET /api/v1/devices": { items: [] },
      "GET /api/v1/devices/status": { items: [] },
      "GET /api/v1/vault/status": {
        initialized: true,
        locked: true,
        idleTimeoutSeconds: 900,
        autoLockAt: null,
      },
      "GET /api/v1/me/preferences": { ...DEFAULT_PREFERENCES, sidebarWidth: 400 },
      "PUT /api/v1/me/preferences": DEFAULT_PREFERENCES,
    });
    render(withSession(<ThemedShell />));
    await screen.findByTestId("workspace");
    expect(screen.getByRole("separator")).toHaveAttribute("aria-valuenow", "400");
    expect(
      screen
        .getByRole("complementary", { name: "Devices" })
        .style.getPropertyValue("--pc-sidebar-width"),
    ).toBe("400px");
  });

  it("on a phone the device list is a drawer with a backdrop; Ctrl+K opens the palette", async () => {
    const width = window.innerWidth;
    window.innerWidth = 390;
    window.dispatchEvent(new Event("resize"));
    try {
      render(withSession(<ThemedShell />));
      const shell = await screen.findByTestId("workspace");
      expect(shell).toHaveAttribute("data-layout", "phone");
      expect(screen.queryByRole("separator", { name: "Resize device list" })).toBeNull();
      const toggle = screen.getByRole("button", { name: "Toggle device list" });
      expect(toggle).toHaveAttribute("aria-expanded", "false");
      await userEvent.click(toggle);
      expect(toggle).toHaveAttribute("aria-expanded", "true");
      await userEvent.click(screen.getByTestId("drawer-backdrop"));
      expect(toggle).toHaveAttribute("aria-expanded", "false");
      expect(screen.queryByTestId("drawer-backdrop")).toBeNull();

      await userEvent.keyboard("{Control>}k{/Control}");
      expect(await screen.findByRole("combobox")).toHaveFocus();
    } finally {
      window.innerWidth = width;
      window.dispatchEvent(new Event("resize"));
    }
  });

  it("hides the header, sidebar, banner and status bar in Focus mode and brings them back", async () => {
    render(withSession(<AppShell />));
    expect(await screen.findByText("Vault locked.")).toBeInTheDocument();
    act(() => {
      useSessionViewStore.getState().setFocusPanel("remote:x");
    });
    expect(screen.queryByText("PitikaConsole", { selector: "span" })).not.toBeVisible();
    expect(screen.queryByRole("complementary", { name: "Devices" })).toBeNull();
    expect(screen.queryByText("Vault locked.")).toBeNull();
    expect(await screen.findByTestId("workspace")).toBeVisible();
    expect(screen.getByTestId("workspace").parentElement).toHaveClass("pc-focus-mode");
    act(() => {
      useSessionViewStore.getState().releaseFocus("someone-else");
    });
    expect(useSessionViewStore.getState().focusPanelId).toBe("remote:x");
    act(() => {
      useSessionViewStore.getState().releaseFocus("remote:x");
    });
    expect(screen.getByText("PitikaConsole", { selector: "span" })).toBeVisible();
    expect(screen.getByRole("complementary", { name: "Devices" })).toBeInTheDocument();
  });
});
