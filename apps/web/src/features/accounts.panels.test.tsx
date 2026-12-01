import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { MeResponse, User } from "@pitikaconsole/shared";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { adminSession, mockApi } from "../test/fakeApi";
import { SessionContext } from "../lib/session";
import { VaultBanner } from "./vault/VaultBanner";
import { UsersPanel } from "./admin/UsersPanel";
import { AccessPanel } from "./admin/AccessPanel";
import { SecurityPanel } from "./auth/SecurityPanel";
import { MfaResetConfirm } from "./auth/AccountScreens";
import { AuthGate } from "./auth/AuthGate";
import { PasswordPolicySection, SuperuserSection } from "./settings/AccountSettings";

afterEach(() => {
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

const SUPER_ID = "0190a0a0-0000-7000-8000-0000000000aa";
const OP_ID = "0190a0a0-0000-7000-8000-0000000000bb";
const ADMIN2_ID = "0190a0a0-0000-7000-8000-0000000000cc";
const GROUP_ID = "0190a0a0-0000-7000-8000-0000000000dd";
const DEVICE_ID = "0190a0a0-0000-7000-8000-0000000000ee";
const resetLink = "t".repeat(43);
const EVERYONE_ID = "00000000-0000-7000-8000-000000000001";

const session = (patch: Partial<MeResponse> = {}, user: Partial<User> = {}): MeResponse => ({
  ...adminSession,
  superuserExists: true,
  passwordPolicies: { login: "moderate", master: "strong" },
  ...patch,
  user: { ...adminSession.user, email: "head@example.org", isSuperuser: true, ...user },
});

function wrap(node: ReactNode, me: MeResponse = session()) {
  return render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <SessionContext.Provider value={me}>{node}</SessionContext.Provider>
    </QueryClientProvider>,
  );
}

const lockedVault = (access: "none" | "active" | "must_change", legacy = false) => ({
  initialized: true,
  locked: true,
  idleTimeoutSeconds: 900,
  autoLockAt: null,
  access,
  legacySharedPassword: legacy,
});
const openVault = {
  initialized: true,
  locked: false,
  idleTimeoutSeconds: 900,
  autoLockAt: "2026-11-29T16:00:00.000Z",
  access: "active",
  legacySharedPassword: false,
};

const user = (id: string, username: string, patch: Partial<User> = {}): User => ({
  id,
  username,
  role: "operator",
  mfaEnabled: true,
  disabled: false,
  createdAt: "2026-11-28T10:00:00.000Z",
  lastLoginAt: null,
  vaultAccess: "none",
  ...patch,
});

describe("Vault banner (per-user master password)", () => {
  it("asks for a new master password when the temporary one must be changed", async () => {
    const sent: unknown[] = [];
    mockApi({
      "GET /api/v1/vault/status": lockedVault("must_change"),
      "POST /api/v1/vault/unlock": (body: unknown) => {
        sent.push(body);
        const b = body as { newMasterPassword?: string };
        if (b.newMasterPassword === undefined) {
          return {
            status: 409,
            body: {
              error: {
                code: "master_password_change_required",
                message: "Choose your own master password.",
              },
            },
          };
        }
        return { body: openVault };
      },
    });
    wrap(<VaultBanner />);
    expect(await screen.findByText(/temporary master password you were given/)).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Unlock" }));
    await userEvent.type(screen.getByLabelText("Master password"), "Temp-Pass-1234567890");
    const dialog = within(screen.getByRole("dialog", { hidden: true }));
    await userEvent.click(dialog.getByRole("button", { name: "Unlock", hidden: true }));
    expect(await screen.findByText("Choose your own master password.")).toBeVisible();
    const strong = "Blue!Harbour7Lantern";
    await userEvent.type(screen.getByLabelText("New master password"), strong);
    await userEvent.type(screen.getByLabelText("Confirm new master password"), strong);
    await userEvent.click(screen.getByRole("button", { name: "Save and unlock" }));
    await waitFor(() => {
      expect(sent).toHaveLength(2);
    });
    expect(sent[1]).toEqual({ masterPassword: "Temp-Pass-1234567890", newMasterPassword: strong });
  });

  it("tells users without any vault to ask for shared access or create a personal one", async () => {
    const sent: unknown[] = [];
    mockApi({
      "GET /api/v1/vault/status": { ...lockedVault("none"), personal: "none" },
      "POST /api/v1/vault/personal": (body: unknown) => {
        sent.push(body);
        return { status: 201, body: { ...openVault, access: "none", personal: "active" } };
      },
    });
    wrap(<VaultBanner />, session({}, { role: "operator", isSuperuser: false }));
    expect(await screen.findByText(/You have no vault yet/)).toBeVisible();
    expect(screen.queryByRole("button", { name: "Unlock" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Create personal vault" }));
    const strong = "Blue!Harbour7Lantern";
    await userEvent.type(screen.getByLabelText("Master password"), strong);
    await userEvent.type(screen.getByLabelText("Confirm master password"), strong);
    const dialog = within(
      screen.getByRole("dialog", { name: "Create your personal vault", hidden: true }),
    );
    await userEvent.click(
      dialog.getByRole("button", { name: "Create personal vault", hidden: true }),
    );
    await waitFor(() => {
      expect(sent).toEqual([{ masterPassword: strong }]);
    });
  });

  it("lets someone with only a personal vault unlock it", async () => {
    mockApi({ "GET /api/v1/vault/status": { ...lockedVault("none"), personal: "active" } });
    wrap(<VaultBanner />, session({}, { role: "viewer", isSuperuser: false }));
    expect(await screen.findByText(/use your personal logins/)).toBeVisible();
    expect(screen.getByRole("button", { name: "Unlock" })).toBeVisible();
  });

  it("offers the superuser the recovery key when one exists", async () => {
    const sent: unknown[] = [];
    mockApi({
      "GET /api/v1/vault/status": { ...lockedVault("active"), recoveryKey: true },
      "POST /api/v1/vault/recover": (body: unknown) => {
        sent.push(body);
        if (sent.length === 1) {
          return {
            status: 409,
            body: { error: { code: "personal_not_covered", message: "Not covered." } },
          };
        }
        return { body: openVault };
      },
    });
    wrap(<VaultBanner />);
    await userEvent.click(await screen.findByRole("button", { name: "Use recovery key" }));
    const strong = "Blue!Harbour7Lantern";
    await userEvent.type(screen.getByLabelText("Recovery key"), "RK1-ABCD");
    await userEvent.type(screen.getByLabelText("New master password"), strong);
    await userEvent.type(screen.getByLabelText("Confirm new master password"), strong);
    const dialog = within(
      screen.getByRole("dialog", { name: "Unlock with the recovery key", hidden: true }),
    );
    await userEvent.click(dialog.getByRole("button", { name: "Recover and unlock", hidden: true }));
    // Not covered: must tick to empty the personal vault before trying again.
    const tick = await screen.findByRole("checkbox");
    expect(dialog.getByRole("button", { name: "Recover and unlock", hidden: true })).toBeDisabled();
    await userEvent.click(tick);
    await userEvent.click(dialog.getByRole("button", { name: "Recover and unlock", hidden: true }));
    await waitFor(() => {
      expect(sent).toHaveLength(2);
    });
    expect(sent[1]).toEqual({
      recoveryKey: "RK1-ABCD",
      newMasterPassword: strong,
      allowEmptyPersonal: true,
    });
  });
});

describe("Users panel", () => {
  it("gives vault access and shows the temporary master password once", async () => {
    mockApi({
      "GET /api/v1/users": {
        items: [
          user(SUPER_ID, "admin", {
            role: "admin",
            isSuperuser: true,
            email: "head@example.org",
            vaultAccess: "active",
          }),
          user(OP_ID, "noc1", { locked: true }),
        ],
      },
      [`POST /api/v1/users/${OP_ID}/vault-access`]: {
        temporaryMasterPassword: "TEMP-abcd-efgh-ijkl-mnop",
      },
    });
    wrap(<UsersPanel />);
    expect(await screen.findByText("Superuser")).toBeVisible();
    expect(screen.getByRole("button", { name: "Unlock account" })).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Give shared vault access" }));
    expect(await screen.findByText("TEMP-abcd-efgh-ijkl-mnop")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(screen.queryByText("TEMP-abcd-efgh-ijkl-mnop")).toBeNull();
  });

  it("does not let a plain admin manage the superuser or other admins", async () => {
    mockApi({
      "GET /api/v1/users": {
        items: [
          user(SUPER_ID, "head", { role: "admin", isSuperuser: true, vaultAccess: "active" }),
          user(ADMIN2_ID, "admin", { role: "admin", vaultAccess: "active" }),
          user(OP_ID, "noc1", { vaultAccess: "active" }),
        ],
      },
    });
    wrap(<UsersPanel />, session({}, { id: ADMIN2_ID, isSuperuser: false }));
    expect(await screen.findByText("head")).toBeVisible();
    expect(screen.getByLabelText("Role for head")).toBeDisabled();
    // Only one Disable button: for the operator (not the superuser, not yourself).
    expect(screen.getAllByRole("button", { name: "Disable" })).toHaveLength(1);
    // Resetting existing vault access is for the superuser only.
    expect(screen.queryByRole("button", { name: "Reset master password" })).toBeNull();
    // Giving or removing shared vault access is for the superuser only, too.
    expect(screen.queryByRole("button", { name: "Give shared vault access" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Remove shared vault access" })).toBeNull();
  });
});

describe("Groups & device access", () => {
  it("adds a rule allowing a user group to see a device", async () => {
    const created: unknown[] = [];
    mockApi({
      "GET /api/v1/users": { items: [user(OP_ID, "noc1")] },
      "GET /api/v1/user-groups": {
        items: [
          {
            id: EVERYONE_ID,
            name: "Everyone",
            description: "",
            builtin: "everyone",
            ldapGroup: null,
            memberIds: [],
            createdAt: "2026-11-29T10:00:00.000Z",
          },
          {
            id: GROUP_ID,
            name: "NOC team",
            description: "",
            builtin: null,
            ldapGroup: "NOC-Team",
            memberIds: [OP_ID],
            createdAt: "2026-11-29T10:00:00.000Z",
          },
        ],
      },
      "GET /api/v1/access-grants": {
        items: [
          {
            id: "00000000-0000-7000-8000-000000000002",
            principalType: "group",
            principalId: EVERYONE_ID,
            targetType: "all",
            targetId: null,
            createdAt: "2026-11-29T10:00:00.000Z",
            createdBy: null,
          },
        ],
      },
      "POST /api/v1/access-grants": (body: unknown) => {
        created.push(body);
        return {
          body: {
            id: "0190a0a0-0000-7000-8000-0000000000ff",
            ...(body as object),
            createdAt: "2026-11-29T10:00:00.000Z",
            createdBy: "admin",
          },
        };
      },
      "GET /api/v1/devices": {
        items: [
          {
            id: DEVICE_ID,
            name: "core-sw1",
            host: "10.0.0.2",
            groupId: null,
            osType: "network",
            tags: [],
            notes: null,
            favorite: false,
            connections: [],
            createdAt: "2026-11-29T10:00:00.000Z",
            updatedAt: "2026-11-29T10:00:00.000Z",
          },
        ],
      },
      "GET /api/v1/groups": { items: [] },
    });
    wrap(<AccessPanel />);
    expect(await screen.findByText("LDAP: NOC-Team")).toBeVisible();
    expect(await screen.findByText("All devices")).toBeVisible();
    await userEvent.selectOptions(screen.getByLabelText("Who"), `group:${GROUP_ID}`);
    await userEvent.selectOptions(screen.getByLabelText("Can see and open"), `device:${DEVICE_ID}`);
    await userEvent.click(screen.getByRole("button", { name: "Allow" }));
    await waitFor(() => {
      expect(created).toEqual([
        {
          principalType: "group",
          principalId: GROUP_ID,
          targetType: "device",
          targetId: DEVICE_ID,
        },
      ]);
    });
  });
});

describe("Account security panel", () => {
  it("creates new recovery codes with the password and a code", async () => {
    const sent: unknown[] = [];
    const codes = Array.from({ length: 10 }, (_, i) => `AAAA-BBBB-${String(i).padStart(4, "0")}`);
    mockApi({
      "GET /api/v1/vault/status": openVault,
      "GET /api/v1/me/recovery-codes": { remaining: 2, generatedAt: "2026-11-29T10:00:00.000Z" },
      "POST /api/v1/me/recovery-codes": (body: unknown) => {
        sent.push(body);
        return { body: { codes } };
      },
    });
    wrap(<SecurityPanel />);
    expect(await screen.findByText("2")).toBeVisible();
    await userEvent.type(
      screen.getAllByLabelText("Your sign-in password")[0] as HTMLElement,
      "Sign-in pass 2026!",
    );
    await userEvent.type(
      screen.getByLabelText("Code from the authenticator, or a recovery code"),
      "123456",
    );
    await userEvent.click(screen.getByRole("button", { name: "New recovery codes" }));
    expect(await screen.findByText(codes[0] as string)).toBeVisible();
    expect(sent).toEqual([{ password: "Sign-in pass 2026!", code: "123456" }]);
  });
});

describe("Settings: password policies and superuser", () => {
  it("saves a stricter sign-in policy", async () => {
    const puts: unknown[] = [];
    const body = (login: string) => ({
      settings: {
        recordings: {
          mode: "per-connection",
          retentionDays: 30,
          storage: { type: "staging" },
          maxRecordingMb: null,
          maxTotalMb: null,
        },
        discovery: { allowPublicRanges: false },
        security: {
          vaultIdleMinutes: null,
          loginPasswordPolicy: login,
          masterPasswordPolicy: "moderate",
        },
      },
      recording: {
        sshAvailable: true,
        remoteAvailable: true,
        hint: null,
        maxRecordingMb: 100,
        maxTotalMb: 10240,
        defaultMaxRecordingMb: 100,
        defaultMaxTotalMb: 10240,
        stagingDir: "/data/recordings",
        remoteStagingDir: "/data/recordings",
        smbAvailable: true,
        smbHint: null,
        pendingTransfers: 0,
        failedTransfers: 0,
      },
      discovery: { maxHosts: 1024, defaultPorts: [22] },
      security: { vaultIdleMinutes: 15, defaultVaultIdleMinutes: 15 },
    });
    mockApi({
      "GET /api/v1/settings": body("moderate"),
      "PUT /api/v1/settings": (b: unknown) => {
        puts.push(b);
        return { body: body("strong") };
      },
    });
    wrap(<PasswordPolicySection />);
    const select = await screen.findByLabelText("Sign-in passwords");
    await userEvent.selectOptions(select, "strong");
    await waitFor(() => {
      expect(puts).toEqual([{ security: { loginPasswordPolicy: "strong" } }]);
    });
    expect(await screen.findByText(/12\+ characters with upper case/)).toBeVisible();
  });

  it("asks an admin to designate the superuser when there is none", async () => {
    const sent: unknown[] = [];
    mockApi({
      "GET /api/v1/users": {
        items: [user(SUPER_ID, "admin", { role: "admin", email: "boss@example.org" })],
      },
      "POST /api/v1/superuser": (b: unknown) => {
        sent.push(b);
        return { body: user(SUPER_ID, "admin", { role: "admin", isSuperuser: true }) };
      },
    });
    wrap(<SuperuserSection />, session({ superuserExists: false }, { isSuperuser: false }));
    expect(await screen.findByText(/No superuser yet/)).toBeVisible();
    await waitFor(() => {
      expect(screen.getByRole("option", { name: "admin (you)" })).toBeInTheDocument();
    });
    await userEvent.selectOptions(screen.getByLabelText("Local admin"), SUPER_ID);
    expect(screen.getByLabelText("Their e-mail")).toHaveValue("boss@example.org");
    await userEvent.click(screen.getByRole("button", { name: "Make superuser" }));
    await waitFor(() => {
      expect(sent).toEqual([{ userId: SUPER_ID, email: "boss@example.org" }]);
    });
  });
});

describe("Sign-in recovery screens", () => {
  it("confirms an e-mailed authenticator reset link", async () => {
    const sent: unknown[] = [];
    mockApi({
      "POST /api/v1/auth/mfa/email-reset/confirm": (b: unknown) => {
        sent.push(b);
        return { status: 204 };
      },
    });
    const done = vi.fn();
    wrap(<MfaResetConfirm token={resetLink} onDone={done} />);
    await userEvent.click(screen.getByRole("button", { name: "Remove the old authenticator" }));
    expect(await screen.findByText(/old authenticator was removed/)).toBeVisible();
    expect(sent).toEqual([{ token: "t".repeat(43) }]);
    await userEvent.click(screen.getByRole("button", { name: "Go to sign-in" }));
    expect(done).toHaveBeenCalled();
  });

  it("forces a new sign-in password before showing the app", async () => {
    mockApi({
      "GET /api/v1/setup/status": { setupComplete: true },
      "GET /api/v1/auth/me": session({}, { passwordChangeRequired: true, isSuperuser: false }),
    });
    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <AuthGate>
          <p>the app</p>
        </AuthGate>
      </QueryClientProvider>,
    );
    expect(await screen.findByText("Choose a new password")).toBeVisible();
    expect(screen.queryByText("the app")).toBeNull();
  });
});
