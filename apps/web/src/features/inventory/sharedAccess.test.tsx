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
import { MyCredentialsPanel } from "../vault/MyCredentialsPanel";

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

const lockedVault = {
  initialized: true,
  locked: true,
  idleTimeoutSeconds: 900,
  autoLockAt: null,
  access: "active",
  personal: "active",
  sharedUnlocked: false,
  personalUnlocked: false,
};

describe("with shared vault access but a locked vault", () => {
  it("the Shared credentials page lists nothing and offers Unlock (no New, Edit or Delete)", async () => {
    const fetchMock = mockApi({
      "GET /api/v1/vault/status": lockedVault,
      "GET /api/v1/credentials": { items: credentials },
    });
    wrap(<CredentialsPanel />, me("active"));
    expect(await screen.findByTestId("shared-credentials-locked")).toBeVisible();
    expect(screen.getByRole("button", { name: "Unlock" })).toBeVisible();
    expect(screen.queryByText("root@pve")).toBeNull();
    expect(screen.queryByRole("button", { name: "New credential" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
    // The list is not even asked for while locked.
    const asked = fetchMock.mock.calls.some(([input]) =>
      String(input instanceof Request ? input.url : input).includes("/api/v1/credentials"),
    );
    expect(asked).toBe(false);
  });

  it("unlocked, Delete needs the label typed before it does anything", async () => {
    let deleted = false;
    mockApi({
      "GET /api/v1/credentials": { items: credentials },
      [`DELETE /api/v1/credentials/${CRED_ID}`]: () => {
        deleted = true;
        return { status: 204 };
      },
    });
    wrap(<CredentialsPanel />, me("active"));
    expect(await screen.findByText("root@pve")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Delete" }));
    const dialog = screen.getByTestId("confirm-delete");
    const confirm = within(dialog).getByRole("button", { name: "Delete" });
    expect(confirm).toBeDisabled();
    await userEvent.type(within(dialog).getByLabelText("Type root@pve to confirm"), "root@pv");
    expect(confirm).toBeDisabled();
    await userEvent.type(within(dialog).getByLabelText("Type root@pve to confirm"), "e");
    expect(confirm).toBeEnabled();
    await userEvent.click(confirm);
    await vi.waitFor(() => {
      expect(deleted).toBe(true);
    });
  });

  it("the device form says to unlock instead of offering the shared picker, and keeps the saved one", async () => {
    const onSubmit = vi.fn();
    const { unmount } = render(
      <StrictMode>
        <DeviceForm groups={[]} credentials={[]} sharedAccess sharedLocked onSubmit={vi.fn()} />
      </StrictMode>,
    );
    let row = screen.getByTestId("connection-row");
    expect(within(row).getByText("Unlock the vault to choose a shared credential.")).toBeVisible();
    expect(within(row).queryByLabelText("Shared credential")).toBeNull();
    unmount();
    render(
      <StrictMode>
        <DeviceForm
          initial={device}
          groups={[]}
          credentials={[]}
          sharedAccess
          sharedLocked
          onSubmit={onSubmit}
        />
      </StrictMode>,
    );
    row = screen.getByTestId("connection-row");
    expect(
      within(row).getByText("Shared password — unlock the vault to see or change it"),
    ).toBeVisible();
    expect(within(row).getByLabelText("Sign in with")).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({
      connections: [{ credentialId: CRED_ID, signIn: "shared" }],
    });
  });

  it("My credentials lists nothing while the personal vault is locked", async () => {
    mockApi({
      "GET /api/v1/vault/status": lockedVault,
      "GET /api/v1/me/credentials": {
        items: [{ ...credentials[0], label: "my login" }],
      },
      "GET /api/v1/me/connection-logins": { items: [] },
    });
    wrap(<MyCredentialsPanel />, me("active"));
    expect(await screen.findByTestId("personal-credentials-locked")).toBeVisible();
    expect(screen.queryByText("my login")).toBeNull();
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
  });
});
