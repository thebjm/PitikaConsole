// Personal vault, "Sign in with" prompts, vault password resets and the recovery key (UI), in
// React StrictMode (double effects/renders as in dev).
import { StrictMode } from "react";
import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { MeResponse, User } from "@pitikaconsole/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { adminSession, mockApi } from "../test/fakeApi";
import { SessionContext } from "../lib/session";
import { createSessionWithSignIn, useLoginPromptStore } from "../lib/signIn";
import { MyCredentialsPanel } from "./vault/MyCredentialsPanel";
import { LoginPromptHost } from "./vault/LoginPromptHost";
import { UsersPanel } from "./admin/UsersPanel";
import { RecoveryKeySection } from "./settings/RecoveryKeySection";

afterEach(() => {
  vi.unstubAllGlobals();
  useLoginPromptStore.setState({ pending: null });
});

const SUPER_ID = "0190a0a0-0000-7000-8000-0000000000aa";
const OP_ID = "0190a0a0-0000-7000-8000-0000000000bb";
const CRED_ID = "0190a0a0-0000-7000-8000-0000000000c1";
const CONN_ID = "0190a0a0-0000-7000-8000-0000000000c2";
const TS = "2026-12-01T04:00:00.000Z";
const RK = "RK1-ABCD-EFGH-JKLM-NPQR-STUV-WXYZ-2345-6789-ABCD-EFGH-JKLM-NPQR-STUV";

const session = (user: Partial<User> = {}): MeResponse => ({
  ...adminSession,
  superuserExists: true,
  passwordPolicies: { login: "moderate", master: "strong" },
  user: { ...adminSession.user, email: "head@example.org", isSuperuser: true, ...user },
});

function wrap(node: ReactNode, me: MeResponse = session()) {
  return render(
    <StrictMode>
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <SessionContext.Provider value={me}>{node}</SessionContext.Provider>
      </QueryClientProvider>
    </StrictMode>,
  );
}

const vault = (patch: Record<string, unknown> = {}) => ({
  initialized: true,
  locked: false,
  idleTimeoutSeconds: 900,
  autoLockAt: null,
  access: "active",
  personal: "active",
  sharedUnlocked: true,
  personalUnlocked: true,
  legacySharedPassword: false,
  recoveryKey: true,
  ...patch,
});

const personalCredential = {
  id: CRED_ID,
  label: "My domain login",
  username: "CORP\\noc1",
  secretType: "password",
  hasPassphrase: false,
  createdAt: TS,
  updatedAt: TS,
};

const user = (id: string, username: string, patch: Partial<User> = {}): User => ({
  id,
  username,
  role: "operator",
  mfaEnabled: true,
  disabled: false,
  source: "local",
  createdAt: TS,
  lastLoginAt: null,
  vaultAccess: "active",
  personalVault: "active",
  ...patch,
});

describe("My credentials", () => {
  it("creates a personal vault when there is none", async () => {
    const sent: unknown[] = [];
    mockApi({
      "GET /api/v1/vault/status": vault({ access: "none", personal: "none", locked: true }),
      "POST /api/v1/vault/personal": (body: unknown) => {
        sent.push(body);
        return { status: 201, body: vault({ access: "none" }) };
      },
      "GET /api/v1/me/credentials": { items: [] },
      "GET /api/v1/me/connection-logins": { items: [] },
    });
    wrap(<MyCredentialsPanel />, session({ role: "viewer", isSuperuser: false }));
    expect(await screen.findByText(/nobody else can view them/)).toBeVisible();
    expect(screen.getByText(/could technically decrypt personal vaults/)).toBeVisible();
    const strong = "Blue!Harbour7Lantern";
    await userEvent.type(await screen.findByLabelText("Master password"), strong);
    await userEvent.type(screen.getByLabelText("Confirm master password"), strong);
    await userEvent.click(screen.getByRole("button", { name: "Create personal vault" }));
    await waitFor(() => {
      expect(sent).toEqual([{ masterPassword: strong }]);
    });
    expect(await screen.findByText("No logins saved yet.")).toBeVisible();
  });

  it("lists, adds and forgets remembered logins; secrets are never shown", async () => {
    const created: unknown[] = [];
    const forgotten: unknown[] = [];
    mockApi({
      "GET /api/v1/vault/status": vault(),
      "GET /api/v1/me/credentials": { items: [personalCredential] },
      "POST /api/v1/me/credentials": (body: unknown) => {
        created.push(body);
        return { status: 201, body: { ...personalCredential, id: OP_ID, label: "lab" } };
      },
      "GET /api/v1/me/connection-logins": {
        items: [{ connectionId: CONN_ID, credentialId: CRED_ID }],
      },
      "PUT /api/v1/me/connection-logins": (body: unknown) => {
        forgotten.push(body);
        return { status: 204 };
      },
      "GET /api/v1/devices": {
        items: [
          {
            id: SUPER_ID,
            name: "win-dc1",
            host: "192.0.2.5",
            osType: "windows",
            vendor: null,
            groupId: null,
            tags: [],
            notes: null,
            favorite: false,
            createdAt: TS,
            updatedAt: TS,
            connections: [
              {
                id: CONN_ID,
                deviceId: SUPER_ID,
                protocol: "rdp",
                port: 3389,
                credentialId: null,
                signIn: "personal",
                adUsernameFormat: null,
                adDomain: null,
                options: {},
                createdAt: TS,
                updatedAt: TS,
              },
            ],
          },
        ],
        total: 1,
      },
    });
    wrap(<MyCredentialsPanel />);
    expect(await screen.findByText("My domain login")).toBeVisible();
    expect(screen.getByText("CORP\\noc1")).toBeVisible();
    expect(await screen.findByText("win-dc1 · RDP")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "New login" }));
    const form = within(screen.getByRole("form", { name: "New personal login" }));
    await userEvent.type(form.getByLabelText("Label"), "lab");
    await userEvent.type(form.getByLabelText("Password"), "lab-secret-1");
    await userEvent.click(form.getByRole("button", { name: "Add login" }));
    await waitFor(() => {
      expect(created).toEqual([
        { label: "lab", username: null, secretType: "password", secret: "lab-secret-1" },
      ]);
    });
    await userEvent.click(screen.getByRole("button", { name: "Forget" }));
    await waitFor(() => {
      expect(forgotten).toEqual([{ connectionId: CONN_ID, credentialId: null }]);
    });
  });
});

describe("Sign in with: connect-time prompt", () => {
  it("asks for a login on login_required and retries with it", async () => {
    const sent: unknown[] = [];
    mockApi({
      "GET /api/v1/me/credentials": { items: [personalCredential] },
      "POST /api/v1/sessions": (body: unknown) => {
        sent.push(body);
        if (sent.length === 1) {
          return {
            status: 409,
            body: {
              error: {
                code: "login_required",
                message: "Pick a login from your personal vault for this connection.",
                details: { reason: "personal_not_chosen", username: null, personal: true },
              },
            },
          };
        }
        return {
          status: 201,
          body: {
            session: {
              id: OP_ID,
              connectionId: CONN_ID,
              deviceId: SUPER_ID,
              protocol: "rdp",
              state: "connecting",
              openedAt: TS,
              lastActivityAt: TS,
              title: "win-dc1",
            },
            token: "t".repeat(43),
            expiresAt: TS,
          },
        };
      },
    });
    wrap(<LoginPromptHost />);
    let result: Promise<unknown> | undefined;
    act(() => {
      result = createSessionWithSignIn(CONN_ID, "win-dc1").catch((e: unknown) => e);
    });
    expect(
      await screen.findByText(/Pick a login from your personal vault · win-dc1/),
    ).toBeVisible();
    const select = await screen.findByLabelText("Saved login (My credentials)");
    await screen.findByRole("option", { name: "My domain login (CORP\\noc1)" });
    await userEvent.selectOptions(select, CRED_ID);
    await userEvent.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => {
      expect(sent).toHaveLength(2);
    });
    expect(sent[1]).toEqual({ connectionId: CONN_ID, personalCredentialId: CRED_ID });
    await result;
  });
});

describe("Users: reset vault password (superuser)", () => {
  it("resets with the recovery key and keeps personal logins", async () => {
    const sent: unknown[] = [];
    mockApi({
      "GET /api/v1/users": {
        items: [user(SUPER_ID, "admin", { role: "admin", isSuperuser: true }), user(OP_ID, "noc1")],
      },
      "GET /api/v1/vault/recovery-key": {
        exists: true,
        createdAt: TS,
        createdBy: "admin",
        personalCovered: 2,
        personalTotal: 2,
        sharedCovered: true,
      },
      [`POST /api/v1/users/${OP_ID}/vault-reset`]: (body: unknown) => {
        sent.push(body);
        return {
          body: {
            temporaryMasterPassword: "TEMP-abcd-efgh-ijkl-mnop",
            personalKept: true,
            personalRemoved: 0,
            shared: "kept",
          },
        };
      },
    });
    wrap(<UsersPanel />);
    const buttons = await screen.findAllByRole("button", { name: "Reset vault password" });
    // The superuser can reset their own too.
    expect(buttons).toHaveLength(2);
    await userEvent.click(buttons[1] as HTMLElement);
    const dialog = within(
      screen.getByRole("dialog", { name: "Reset noc1's vault password", hidden: true }),
    );
    await userEvent.type(await dialog.findByLabelText("Recovery key"), RK);
    await userEvent.click(
      dialog.getByRole("button", { name: "Reset vault password", hidden: true }),
    );
    expect(await dialog.findByText("TEMP-abcd-efgh-ijkl-mnop")).toBeVisible();
    expect(dialog.getByText(/personal logins were kept/)).toBeVisible();
    expect(sent).toEqual([{ recoveryKey: RK }]);
  });

  it("without the key warns, needs the typed username and empties the personal vault", async () => {
    const sent: unknown[] = [];
    mockApi({
      "GET /api/v1/users": { items: [user(OP_ID, "noc1")] },
      "GET /api/v1/vault/recovery-key": {
        exists: false,
        createdAt: null,
        createdBy: null,
        personalCovered: 0,
        personalTotal: 1,
        sharedCovered: false,
      },
      [`POST /api/v1/users/${OP_ID}/vault-reset`]: (body: unknown) => {
        sent.push(body);
        return {
          body: {
            temporaryMasterPassword: "TEMP-abcd-efgh-ijkl-qrst",
            personalKept: false,
            personalRemoved: 3,
            shared: "kept",
          },
        };
      },
    });
    wrap(<UsersPanel />);
    await userEvent.click(await screen.findByRole("button", { name: "Reset vault password" }));
    const dialog = within(
      screen.getByRole("dialog", { name: "Reset noc1's vault password", hidden: true }),
    );
    expect(await dialog.findByText(/will be deleted for good/)).toBeVisible();
    const go = dialog.getByRole("button", { name: "Reset vault password", hidden: true });
    expect(go).toBeDisabled();
    await userEvent.type(dialog.getByLabelText("Type noc1 to confirm"), "noc1");
    await userEvent.click(go);
    expect(await dialog.findByText(/3 logins removed/)).toBeVisible();
    expect(sent).toEqual([{ confirmEmpty: "noc1" }]);
  });

  it("shows pending shared access when the person already has a personal vault", async () => {
    mockApi({
      "GET /api/v1/users": { items: [user(OP_ID, "noc1", { vaultAccess: "none" })] },
      [`POST /api/v1/users/${OP_ID}/vault-access`]: { temporaryMasterPassword: null },
    });
    wrap(<UsersPanel />);
    await userEvent.click(await screen.findByRole("button", { name: "Give shared vault access" }));
    expect(await screen.findByText(/Shared access is waiting for noc1/)).toBeVisible();
  });
});

describe("Settings: vault recovery key", () => {
  it("shows the new key once, with an honest warning", async () => {
    let made = false;
    mockApi({
      "GET /api/v1/vault/recovery-key": () => ({
        body: {
          exists: made,
          createdAt: made ? TS : null,
          createdBy: made ? "admin" : null,
          personalCovered: made ? 1 : 0,
          personalTotal: 3,
          sharedCovered: made,
        },
      }),
      "POST /api/v1/vault/recovery-key": () => {
        made = true;
        return {
          body: {
            recoveryKey: RK,
            status: {
              exists: true,
              createdAt: TS,
              createdBy: "admin",
              personalCovered: 1,
              personalTotal: 3,
              sharedCovered: true,
            },
          },
        };
      },
    });
    wrap(<RecoveryKeySection />);
    expect(await screen.findByText("No recovery key yet.")).toBeVisible();
    expect(screen.getByText(/could technically decrypt everyone/)).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Make a recovery key" }));
    expect(await screen.findByText(RK)).toBeVisible();
    expect(screen.getByText(/personal vaults covered: 1 of 3/)).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "I have stored it" }));
    expect(screen.queryByText(RK)).toBeNull();
    expect(screen.getByRole("button", { name: "Replace the recovery key" })).toBeVisible();
  });

  it("is hidden from admins who are not the superuser", () => {
    mockApi({});
    const { container } = wrap(<RecoveryKeySection />, session({ isSuperuser: false }));
    expect(container).toBeEmptyDOMElement();
  });
});
