import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { IDockviewPanelProps } from "dockview-react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MeResponse } from "@pitikaconsole/shared";
import { CommandPalette } from "../palette/CommandPalette";
import { RestorePanel } from "./RestorePanel";
import type { RestorePanelParams } from "../../lib/tabRestore";
import { SessionContext } from "../../lib/session";
import { usePreferencesStore } from "../../stores/preferences";
import { useWorkspaceStore } from "../../stores/workspace";
import { adminSession, mockApi } from "../../test/fakeApi";

const DEVICE_ID = "0190a0a0-0000-7000-8000-000000000201";
const SSH_ID = "0190a0a0-0000-7000-8000-000000000301";
const RDP_ID = "0190a0a0-0000-7000-8000-000000000302";

const device = {
  id: DEVICE_ID,
  name: "nas",
  host: "192.168.77.10",
  tags: [],
  groupId: null,
  osType: "linux",
  notes: null,
  favorite: false,
  createdAt: "2026-11-28T10:00:00.000Z",
  updatedAt: "2026-11-28T10:00:00.000Z",
  connections: [
    {
      id: SSH_ID,
      deviceId: DEVICE_ID,
      protocol: "ssh",
      port: 22,
      credentialId: "0190a0a0-0000-7000-8000-000000000401",
      options: {},
      createdAt: "2026-11-28T10:00:00.000Z",
      updatedAt: "2026-11-28T10:00:00.000Z",
    },
    {
      id: RDP_ID,
      deviceId: DEVICE_ID,
      protocol: "rdp",
      port: 3389,
      credentialId: null,
      options: {},
      createdAt: "2026-11-28T10:00:00.000Z",
      updatedAt: "2026-11-28T10:00:00.000Z",
    },
  ],
};

const viewerSession: MeResponse = {
  ...adminSession,
  user: { ...adminSession.user, role: "viewer", username: "viewer" },
};

function wrap(ui: ReactNode, session: MeResponse = adminSession) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return (
    <QueryClientProvider client={client}>
      <SessionContext.Provider value={session}>{ui}</SessionContext.Provider>
    </QueryClientProvider>
  );
}

beforeEach(() => {
  mockApi({
    "GET /api/v1/devices": { items: [device] },
    "GET /api/v1/vault/status": {
      initialized: true,
      locked: false,
      idleTimeoutSeconds: 900,
      autoLockAt: null,
    },
  });
  usePreferencesStore.getState().reset();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function restoreProps(original: RestorePanelParams["original"]) {
  const close = vi.fn();
  const addPanel = vi.fn();
  const props = {
    params: { original },
    api: { id: `restore:${original.component}`, close },
    containerApi: { getPanel: vi.fn(() => undefined), addPanel },
  } as unknown as IDockviewPanelProps<RestorePanelParams>;
  return { props, close, addPanel };
}

describe("RestorePanel", () => {
  it("connects only after Reconnect, in the placeholder's place", async () => {
    const { props, close, addPanel } = restoreProps({
      component: "terminal",
      title: "SSH · nas",
      params: { connectionId: SSH_ID, label: "nas" },
    });
    render(wrap(<RestorePanel {...props} />));
    const button = await screen.findByRole("button", { name: "Reconnect" });
    expect(addPanel).not.toHaveBeenCalled();
    await userEvent.click(button);
    expect(addPanel).toHaveBeenCalledWith(
      expect.objectContaining({
        id: expect.stringMatching(`^terminal:${SSH_ID}:`) as unknown,
        component: "terminal",
        position: { referencePanel: "restore:terminal", direction: "within" },
      }),
    );
    expect(close).toHaveBeenCalled();
  });

  it("says so when the connection was deleted, and only offers Close", async () => {
    const { props, close, addPanel } = restoreProps({
      component: "remote",
      title: "RDP · gone",
      params: { connectionId: "0190a0a0-0000-7000-8000-000000000999", protocol: "rdp" },
    });
    render(wrap(<RestorePanel {...props} />));
    expect(await screen.findByText("This connection no longer exists.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Reconnect" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Close tab" }));
    expect(close).toHaveBeenCalled();
    expect(addPanel).not.toHaveBeenCalled();
  });

  it("follows the role rules: a viewer can't reconnect an SSH tab", async () => {
    const { props } = restoreProps({
      component: "terminal",
      title: "SSH · nas",
      params: { connectionId: SSH_ID },
    });
    render(wrap(<RestorePanel {...props} />, viewerSession));
    expect(await screen.findByText("Viewers can't open sessions")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Reconnect" })).toBeNull();
  });
});

describe("CommandPalette", () => {
  it("searches, moves with the arrow keys and opens the chosen connection", async () => {
    const openPanel = vi.fn();
    useWorkspaceStore.setState({ openPanel });
    const onClose = vi.fn();
    render(wrap(<CommandPalette onClose={onClose} />));
    const input = screen.getByRole("combobox");
    expect(input).toHaveFocus();
    await userEvent.type(input, "ssh nas");
    expect(await screen.findByRole("option", { name: /SSH: nas/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await userEvent.keyboard("{Enter}");
    expect(onClose).toHaveBeenCalled();
    expect(openPanel).toHaveBeenCalledWith(
      expect.objectContaining({
        component: "terminal",
        params: expect.objectContaining({ connectionId: SSH_ID }) as unknown,
      }),
    );
    expect(usePreferencesStore.getState().prefs.recent[0]).toBe(`connect:${SSH_ID}`);
  });

  it("shows blocked items with the reason and doesn't run them", async () => {
    const openPanel = vi.fn();
    useWorkspaceStore.setState({ openPanel });
    render(wrap(<CommandPalette onClose={() => undefined} />, viewerSession));
    await userEvent.type(screen.getByRole("combobox"), "ssh: nas");
    const option = await screen.findByRole("option", { name: /SSH: nas/ });
    expect(option).toHaveAttribute("aria-disabled", "true");
    expect(option).toHaveTextContent("Viewers can't open sessions");
    await userEvent.click(option);
    expect(openPanel).not.toHaveBeenCalled();
    // Admin pages aren't offered to viewers at all.
    await userEvent.clear(screen.getByRole("combobox"));
    await userEvent.type(screen.getByRole("combobox"), "audit log");
    expect(screen.queryByRole("option", { name: /Audit log/ })).toBeNull();
  });
});
