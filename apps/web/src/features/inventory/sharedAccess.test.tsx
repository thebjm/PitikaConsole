// Without shared vault access (given by the superuser) the shared credential UI is hidden, and a
// shared credential already on a connection is shown read-only and saved unchanged. StrictMode.
import { StrictMode } from "react";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { Credential, Device } from "@pitikaconsole/shared";
import { DeviceForm } from "./DeviceForm";
import { buildPaletteItems } from "../palette/paletteItems";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { MeResponse } from "@pitikaconsole/shared";
import { adminSession, mockApi } from "../../test/fakeApi";
import { SessionContext } from "../../lib/session";
import { UserMenu } from "../../components/UserMenu";
import { CredentialsPanel } from "./CredentialsPanel";

const me = (sharedVaultAccess: "active" | "pending" | "none"): MeResponse => ({
  ...adminSession,
  user: { ...adminSession.user, vaultAccess: sharedVaultAccess, sharedVaultAccess },
});

function wrap(node: ReactNode, session: MeResponse) {
  return render(
    <StrictMode>
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <SessionContext.Provider value={session}>{node}</SessionContext.Provider>
      </QueryClientProvider>
    </StrictMode>,
  );
}

const TS = "2026-12-01T04:00:00.000Z";
const CRED_ID = "0190a0a0-0000-7000-8000-000000000301";
const credentials: Credential[] = [
  {
    id: CRED_ID,
    label: "root@pve",
    username: "root",
    secretType: "password",
    hasPassphrase: false,
    createdAt: TS,
    updatedAt: TS,
  },
];

const device: Device = {
  id: "0190a0a0-0000-7000-8000-000000000201",
  name: "pve",
  host: "192.168.1.10",
  tags: [],
  groupId: null,
  osType: "linux",
  notes: null,
  favorite: false,
  createdAt: TS,
  updatedAt: TS,
  connections: [
    {
      id: "0190a0a0-0000-7000-8000-000000000401",
      deviceId: "0190a0a0-0000-7000-8000-000000000201",
      protocol: "ssh",
      port: 22,
      credentialId: CRED_ID,
      signIn: "shared",
      adUsernameFormat: null,
      adDomain: null,
      options: {},
      createdAt: TS,
    },
  ],
};

describe("without shared vault access", () => {
  it("new connections have no Shared password option and no shared credential picker", () => {
    render(
      <StrictMode>
        <DeviceForm groups={[]} credentials={[]} sharedAccess={false} onSubmit={vi.fn()} />
      </StrictMode>,
    );
    const row = screen.getByTestId("connection-row");
    const signIn = within(row).getByLabelText("Sign in with");
    const options = within(signIn)
      .getAllByRole("option")
      .map((o) => o.textContent);
    expect(options.some((o) => /shared/i.test(o))).toBe(false);
    expect(signIn).toHaveValue("ask");
    expect(within(row).queryByLabelText("Shared credential")).toBeNull();
  });

  it("shows an existing shared password read-only and saves it unchanged", async () => {
    const onSubmit = vi.fn();
    render(
      <StrictMode>
        <DeviceForm
          initial={device}
          groups={[]}
          credentials={[]}
          sharedAccess={false}
          onSubmit={onSubmit}
        />
      </StrictMode>,
    );
    const row = screen.getByTestId("connection-row");
    expect(
      within(row).getByText("Shared password — managed by people with shared vault access"),
    ).toBeVisible();
    expect(within(row).getByLabelText("Sign in with")).toBeDisabled();
    expect(within(row).queryByLabelText("Shared credential")).toBeNull();
    await userEvent.clear(within(row).getByLabelText("Port"));
    await userEvent.type(within(row).getByLabelText("Port"), "2222");
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({
      connections: [{ port: 2222, credentialId: CRED_ID, signIn: "shared" }],
    });
  });

  it("with access the shared credential picker is there", () => {
    render(
      <StrictMode>
        <DeviceForm initial={device} groups={[]} credentials={credentials} onSubmit={vi.fn()} />
      </StrictMode>,
    );
    const row = screen.getByTestId("connection-row");
    expect(within(row).getByLabelText("Shared credential")).toHaveValue(CRED_ID);
    expect(within(row).queryByText(/managed by people with shared vault access/)).toBeNull();
  });

  it("the command palette has no Shared credentials page", () => {
    const ids = (sharedVaultAccess: boolean) =>
      buildPaletteItems({
        devices: [],
        isOperator: true,
        isAdmin: true,
        vaultLocked: false,
        themeMode: "dark",
        tabs: [],
        activeTab: null,
        sharedVaultAccess,
      }).map((i) => i.id);
    expect(ids(true)).toContain("page:credentials");
    expect(ids(false)).not.toContain("page:credentials");
  });

  it("the account menu shows Shared credentials only with active access", async () => {
    mockApi({ "GET /api/v1/vault/status": { initialized: true, locked: false, access: "none" } });
    const { unmount } = wrap(<UserMenu />, me("none"));
    await userEvent.click(screen.getByRole("button", { name: /admin/ }));
    expect(screen.getByRole("menuitem", { name: "My credentials" })).toBeVisible();
    expect(screen.queryByRole("menuitem", { name: "Shared credentials" })).toBeNull();
    unmount();
    wrap(<UserMenu />, me("active"));
    await userEvent.click(screen.getByRole("button", { name: /admin/ }));
    expect(screen.getByRole("menuitem", { name: "Shared credentials" })).toBeVisible();
  });

  it("the Shared credentials page explains instead of listing (pending counts as no access)", () => {
    mockApi({ "GET /api/v1/credentials": { items: credentials } });
    wrap(<CredentialsPanel />, me("pending"));
    expect(screen.getByText(/don.t have shared vault access/)).toBeVisible();
    expect(screen.queryByText("root@pve")).toBeNull();
  });
});
