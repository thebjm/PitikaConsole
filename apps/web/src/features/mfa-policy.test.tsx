import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type {
  MeResponse,
  MfaEffective,
  MfaPolicy,
  MfaPolicyResponse,
  MfaRequirement,
  User,
} from "@pitikaconsole/shared";
import { StrictMode } from "react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { adminSession, mockApi } from "../test/fakeApi";
import { SessionContext } from "../lib/session";
import { UsersPanel } from "./admin/UsersPanel";
import { SecurityPanel } from "./auth/SecurityPanel";
import { MfaPolicySection } from "./settings/MfaPolicySection";
import { LAN_WARNING, LAN_WARNING_OFF } from "../lib/mfaPolicy";

afterEach(() => {
  vi.unstubAllGlobals();
});

const SUPER_ID = "0190a0a0-0000-7000-8000-0000000000aa";
const OP_ID = "0190a0a0-0000-7000-8000-0000000000bb";
const GROUP_ID = "0190a0a0-0000-7000-8000-0000000000dd";

const session = (user: Partial<User> = {}): MeResponse => ({
  ...adminSession,
  superuserExists: true,
  passwordPolicies: { login: "moderate", master: "strong" },
  user: { ...adminSession.user, email: "head@example.org", isSuperuser: true, ...user },
});

function wrap(node: ReactNode, me: MeResponse = session()) {
  // StrictMode as in `vite dev`: effects and state initialisers run twice.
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

const users: User[] = [
  {
    id: SUPER_ID,
    username: "admin",
    role: "admin",
    mfaEnabled: true,
    disabled: false,
    createdAt: "2026-11-28T10:00:00.000Z",
    lastLoginAt: null,
    isSuperuser: true,
    mfaRequired: true,
  },
  {
    id: OP_ID,
    username: "op1",
    role: "operator",
    mfaEnabled: false,
    disabled: false,
    createdAt: "2026-11-28T10:00:00.000Z",
    lastLoginAt: null,
    mfaRequired: false,
  },
];

const groups = [
  {
    id: GROUP_ID,
    name: "Night shift",
    description: "",
    builtin: null,
    ldapGroup: null,
    memberIds: [OP_ID],
    createdAt: "2026-11-28T10:00:00.000Z",
  },
];

const REQUIRED: MfaPolicy = {
  mode: "required",
  defaultRequirement: "required",
  roles: {},
  groups: [],
  users: [],
};

const everyone = (userId: string, requirement: MfaRequirement): MfaEffective => ({
  userId,
  requirement,
  required: requirement === "required",
  source: "everyone",
});

function policyBody(policy: MfaPolicy, lanExposed = true): MfaPolicyResponse {
  const custom = policy.mode === "custom" && policy.groups.length > 0;
  return {
    policy,
    source: "saved",
    initialReason: "",
    lanExposed,
    effective: [
      everyone(SUPER_ID, policy.mode === "custom" ? "required" : policy.mode),
      custom
        ? {
            userId: OP_ID,
            requirement: policy.groups[0]?.requirement ?? "optional",
            required: policy.groups[0]?.requirement === "required",
            source: "group",
            groupId: GROUP_ID,
          }
        : everyone(OP_ID, policy.mode === "custom" ? policy.defaultRequirement : policy.mode),
    ],
    updatedAt: null,
  };
}

const sent = (fetchMock: ReturnType<typeof mockApi>, method: string, path: string) =>
  fetchMock.mock.calls
    .filter(([input, init]) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      return (init?.method ?? "GET").toUpperCase() === method && url.includes(path);
    })
    .map(([, init]) => JSON.parse(typeof init?.body === "string" ? init.body : "null") as unknown);

describe("Settings → Two-factor authentication", () => {
  it("lets the superuser switch to optional, with the LAN warning", async () => {
    const fetchMock = mockApi({
      "GET /api/v1/settings/mfa-policy": policyBody(REQUIRED),
      "PUT /api/v1/settings/mfa-policy": (body: unknown) => ({
        body: policyBody(body as MfaPolicy),
      }),
      "GET /api/v1/users": { items: users },
      "GET /api/v1/user-groups": { items: groups },
    });
    wrap(<MfaPolicySection />);
    const optional = await screen.findByLabelText(/Optional for everyone/);
    expect(screen.getByLabelText(/Required for everyone/)).toBeChecked();
    expect(screen.queryByTestId("mfa-lan-warning")).toBeNull();
    await userEvent.click(optional);
    // The warning shows as soon as the draft would let people skip 2FA on a LAN server.
    expect(screen.getByTestId("mfa-lan-warning")).toHaveTextContent(LAN_WARNING);
    await userEvent.click(screen.getByRole("button", { name: "Save 2FA policy" }));
    await waitFor(() => {
      expect(sent(fetchMock, "PUT", "/settings/mfa-policy")).toEqual([
        { ...REQUIRED, mode: "optional" },
      ]);
    });
    expect(await screen.findByTestId("mfa-policy-summary")).toHaveTextContent(
      "0 of 2 accounts must use 2FA",
    );
  });

  it("builds a custom policy with a group rule", async () => {
    const fetchMock = mockApi({
      "GET /api/v1/settings/mfa-policy": policyBody(REQUIRED, false),
      "PUT /api/v1/settings/mfa-policy": (body: unknown) => ({
        body: policyBody(body as MfaPolicy, false),
      }),
      "GET /api/v1/users": { items: users },
      "GET /api/v1/user-groups": { items: groups },
    });
    wrap(<MfaPolicySection />);
    await userEvent.click(await screen.findByLabelText(/^Custom/));
    await userEvent.selectOptions(await screen.findByLabelText("Admins"), "required");
    await userEvent.selectOptions(screen.getByLabelText("Add a rule (user groups)"), GROUP_ID);
    const [addGroupRule] = screen.getAllByRole("button", { name: "Add" });
    if (addGroupRule === undefined) throw new Error("no Add button");
    await userEvent.click(addGroupRule);
    expect(screen.getByLabelText("2FA for Night shift")).toHaveValue("optional");
    // Not LAN-exposed: no warning even though people may skip 2FA.
    expect(screen.queryByTestId("mfa-lan-warning")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Save 2FA policy" }));
    await waitFor(() => {
      expect(sent(fetchMock, "PUT", "/settings/mfa-policy")).toEqual([
        {
          mode: "custom",
          defaultRequirement: "required",
          roles: { admin: "required" },
          groups: [{ groupId: GROUP_ID, requirement: "optional" }],
          users: [],
        },
      ]);
    });
  });

  it("lets the superuser turn 2FA off for everyone, with the stronger LAN warning", async () => {
    const fetchMock = mockApi({
      "GET /api/v1/settings/mfa-policy": policyBody(REQUIRED),
      "PUT /api/v1/settings/mfa-policy": (body: unknown) => ({
        body: policyBody(body as MfaPolicy),
      }),
      "GET /api/v1/users": { items: users },
      "GET /api/v1/user-groups": { items: groups },
    });
    wrap(<MfaPolicySection />);
    await userEvent.click(await screen.findByLabelText(/Off for everyone/));
    expect(screen.getByTestId("mfa-lan-warning")).toHaveTextContent(LAN_WARNING_OFF);
    await userEvent.click(screen.getByRole("button", { name: "Save 2FA policy" }));
    await waitFor(() => {
      expect(sent(fetchMock, "PUT", "/settings/mfa-policy")).toEqual([
        { ...REQUIRED, mode: "off" },
      ]);
    });
    expect(await screen.findByTestId("mfa-policy-summary")).toHaveTextContent(
      "0 of 2 accounts must use 2FA; 2FA is off for 2",
    );
  });

  it("offers Off as a custom rule choice", async () => {
    const fetchMock = mockApi({
      "GET /api/v1/settings/mfa-policy": policyBody(REQUIRED),
      "PUT /api/v1/settings/mfa-policy": (body: unknown) => ({
        body: policyBody(body as MfaPolicy),
      }),
      "GET /api/v1/users": { items: users },
      "GET /api/v1/user-groups": { items: groups },
    });
    wrap(<MfaPolicySection />);
    await userEvent.click(await screen.findByLabelText(/^Custom/));
    await userEvent.selectOptions(screen.getByLabelText("Add a rule (user groups)"), GROUP_ID);
    const [addGroupRule] = screen.getAllByRole("button", { name: "Add" });
    if (addGroupRule === undefined) throw new Error("no Add button");
    await userEvent.click(addGroupRule);
    await userEvent.selectOptions(screen.getByLabelText("2FA for Night shift"), "off");
    expect(
      screen.getByRole("option", { name: "Off (nobody is asked for a code)", selected: true }),
    ).toBeInTheDocument();
    expect(screen.getByTestId("mfa-lan-warning")).toHaveTextContent(LAN_WARNING_OFF);
    await userEvent.click(screen.getByRole("button", { name: "Save 2FA policy" }));
    await waitFor(() => {
      expect(sent(fetchMock, "PUT", "/settings/mfa-policy")).toEqual([
        { ...REQUIRED, mode: "custom", groups: [{ groupId: GROUP_ID, requirement: "off" }] },
      ]);
    });
  });

  it("is read-only for admins who are not the superuser", async () => {
    mockApi({
      "GET /api/v1/settings/mfa-policy": policyBody({ ...REQUIRED, mode: "optional" }),
      "GET /api/v1/users": { items: users },
      "GET /api/v1/user-groups": { items: groups },
    });
    wrap(<MfaPolicySection />, session({ isSuperuser: false }));
    expect(await screen.findByTestId("mfa-readonly")).toBeInTheDocument();
    expect(await screen.findByLabelText(/Optional for everyone/)).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Save 2FA policy" })).toBeNull();
    // The warning is shown to admins too.
    expect(screen.getByTestId("mfa-lan-warning")).toBeInTheDocument();
  });
});

describe("Users list: effective 2FA policy", () => {
  it("shows which rule decides for each user", async () => {
    mockApi({
      "GET /api/v1/settings/mfa-policy": policyBody({
        ...REQUIRED,
        mode: "custom",
        groups: [{ groupId: GROUP_ID, requirement: "optional" }],
      }),
      "GET /api/v1/users": { items: users },
      "GET /api/v1/user-groups": { items: groups },
    });
    wrap(<UsersPanel />);
    expect(await screen.findByText("Optional (group: Night shift)")).toBeInTheDocument();
    expect(screen.getByTestId("mfa-rule-admin")).toHaveTextContent("Required (everyone)");
  });
});

describe("Users list: 2FA off", () => {
  it("shows Off with its source and that the authenticator is kept", async () => {
    mockApi({
      "GET /api/v1/settings/mfa-policy": policyBody({
        ...REQUIRED,
        mode: "custom",
        groups: [{ groupId: GROUP_ID, requirement: "off" }],
      }),
      "GET /api/v1/users": {
        items: [
          users[0],
          { ...users[1], mfaEnabled: true, mfaRequired: false, mfaRequirement: "off" },
        ],
      },
      "GET /api/v1/user-groups": { items: groups },
    });
    wrap(<UsersPanel />);
    expect(await screen.findByText("Off (group: Night shift)")).toBeInTheDocument();
    expect(screen.getByTestId("mfa-rule-op1")).toHaveTextContent("Authenticator kept, not asked");
  });
});

describe("Account → turn 2FA on / off", () => {
  it("says 2FA is turned off by the administrator and hides the controls", () => {
    mockApi({
      "GET /api/v1/vault": { initialized: true, locked: true, idleTimeoutSeconds: 900 },
      "GET /api/v1/me/recovery-codes": { remaining: 10 },
    });
    wrap(
      <SecurityPanel />,
      session({
        mfaEnabled: true,
        mfaRequired: false,
        mfaRequirement: "off",
        isSuperuser: false,
      }),
    );
    expect(screen.getByTestId("mfa-off-by-admin")).toHaveTextContent(
      "Two-factor authentication is turned off by your administrator.",
    );
    expect(screen.queryByRole("button", { name: "Turn off 2FA…" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Turn on 2FA" })).toBeNull();
  });

  it("offers Turn on 2FA when optional and off", async () => {
    mockApi({
      "GET /api/v1/vault": { initialized: true, locked: true, idleTimeoutSeconds: 900 },
      "POST /api/v1/auth/mfa/enroll": {
        secret: "JBSWY3DPEHPK3PXP",
        otpauthUrl: "otpauth://totp/PitikaConsole:op1?secret=JBSWY3DPEHPK3PXP",
        qrSvg: "<svg></svg>",
      },
    });
    wrap(<SecurityPanel />, session({ mfaEnabled: false, mfaRequired: false, isSuperuser: false }));
    expect(screen.getByText(/It is optional for you/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Turn on 2FA" }));
    expect(screen.getByTestId("mfa-turn-on")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Show QR code" })).toBeInTheDocument();
  });

  it("turns 2FA off with password + code when the policy allows it", async () => {
    const fetchMock = mockApi({
      "GET /api/v1/vault": { initialized: true, locked: true, idleTimeoutSeconds: 900 },
      "GET /api/v1/me/recovery-codes": { remaining: 10 },
      "POST /api/v1/me/mfa/disable": { body: { ...users[1], mfaEnabled: false } },
    });
    wrap(<SecurityPanel />, session({ mfaEnabled: true, mfaRequired: false, isSuperuser: false }));
    await userEvent.click(screen.getByRole("button", { name: "Turn off 2FA…" }));
    expect(screen.getByRole("button", { name: "Turn off 2FA" })).toBeDisabled();
    // The first "Your sign-in password" field is the two-factor one (the E-mail section follows).
    const [mfaPassword] = screen.getAllByLabelText("Your sign-in password");
    if (mfaPassword === undefined) throw new Error("no password field");
    await userEvent.type(mfaPassword, "Correct-Horse-9!");
    await userEvent.type(
      screen.getByLabelText("Code from the authenticator, or a recovery code"),
      "123456",
    );
    await userEvent.click(screen.getByRole("button", { name: "Turn off 2FA" }));
    await waitFor(() => {
      expect(sent(fetchMock, "POST", "/me/mfa/disable")).toEqual([
        { password: "Correct-Horse-9!", code: "123456" },
      ]);
    });
  });

  it("explains that 2FA cannot be turned off when the policy requires it", () => {
    mockApi({
      "GET /api/v1/vault": { initialized: true, locked: true, idleTimeoutSeconds: 900 },
      "GET /api/v1/me/recovery-codes": { remaining: 10 },
    });
    wrap(<SecurityPanel />, session({ mfaEnabled: true, mfaRequired: true }));
    expect(screen.getByTestId("mfa-off-blocked")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Turn off 2FA…" })).toBeNull();
  });
});
