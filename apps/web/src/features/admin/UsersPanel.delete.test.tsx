import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { MeResponse, User } from "@pitikaconsole/shared";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { adminSession, mockApi } from "../../test/fakeApi";
import { SessionContext } from "../../lib/session";
import { UsersPanel } from "./UsersPanel";

afterEach(() => {
  vi.unstubAllGlobals();
});

const SUPER_ID = "0190a0a0-0000-7000-8000-0000000000aa";
const OP_ID = "0190a0a0-0000-7000-8000-0000000000bb";
const LDAP_ID = "0190a0a0-0000-7000-8000-0000000000cc";

const me: MeResponse = {
  ...adminSession,
  superuserExists: true,
  passwordPolicies: { login: "moderate", master: "strong" },
  user: { ...adminSession.user, email: "head@example.org", isSuperuser: true },
};

const base = {
  mfaEnabled: false,
  disabled: false,
  createdAt: "2026-11-28T10:00:00.000Z",
  lastLoginAt: null,
} as const;

const people: User[] = [
  { ...base, id: SUPER_ID, username: "admin", role: "admin", mfaEnabled: true, isSuperuser: true },
  { ...base, id: OP_ID, username: "op1", role: "operator" },
  { ...base, id: LDAP_ID, username: "asha", role: "operator", source: "ldap" },
];

function wrap() {
  // StrictMode as in `vite dev`: effects and state initialisers run twice.
  return render(
    <StrictMode>
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <SessionContext.Provider value={me}>
          <UsersPanel />
        </SessionContext.Provider>
      </QueryClientProvider>
    </StrictMode>,
  );
}

function rowOf(username: string): HTMLElement {
  const cell = screen.getByText(username, { selector: "td" });
  const row = cell.closest("tr");
  if (row === null) throw new Error(`no row for ${username}`);
  return row;
}

describe("Users: delete", () => {
  it("offers Disable and Delete, but never Delete for yourself or the superuser", async () => {
    mockApi({ "GET /api/v1/users": { items: people } });
    wrap();
    await screen.findByText("op1", { selector: "td" });
    const op = within(rowOf("op1"));
    expect(op.getByRole("button", { name: "Disable" })).toBeInTheDocument();
    expect(op.getByRole("button", { name: /^Delete/ })).toBeInTheDocument();
    const self = rowOf("admin (you)");
    expect(within(self).queryByRole("button", { name: /^Delete/ })).toBeNull();
  });

  it("deletes only after the username is typed, then refreshes the list", async () => {
    let deleted = 0;
    let listed: User[] = people;
    mockApi({
      "GET /api/v1/users": () => ({ body: { items: listed } }),
      [`DELETE /api/v1/users/${OP_ID}`]: () => {
        deleted += 1;
        listed = people.filter((p) => p.id !== OP_ID);
        return { status: 204 };
      },
    });
    const user = userEvent.setup();
    wrap();
    await screen.findByText("op1", { selector: "td" });
    await user.click(within(rowOf("op1")).getByRole("button", { name: /^Delete/ }));
    const dialog = await screen.findByRole("dialog", { name: "Delete op1?" });
    expect(within(dialog).getByText(/To keep the account/)).toHaveTextContent("Disable");
    const confirm = within(dialog).getByRole("button", { name: "Delete user" });
    expect(confirm).toBeDisabled();
    await user.type(within(dialog).getByLabelText("Type op1 to confirm"), "op");
    expect(confirm).toBeDisabled();
    await user.type(within(dialog).getByLabelText("Type op1 to confirm"), "1");
    expect(confirm).toBeEnabled();
    await user.click(confirm);
    await waitFor(() => {
      expect(screen.queryByText("op1", { selector: "td" })).toBeNull();
    });
    expect(deleted).toBe(1);
  });

  it("warns that a directory user can come back, and shows a refused delete", async () => {
    mockApi({
      "GET /api/v1/users": { items: people },
      [`DELETE /api/v1/users/${LDAP_ID}`]: () => ({
        status: 409,
        body: {
          error: {
            code: "vault_last_key",
            message: "asha holds the only copy of the vault key.",
          },
        },
      }),
    });
    const user = userEvent.setup();
    wrap();
    await screen.findByText("asha", { selector: "td" });
    await user.click(within(rowOf("asha")).getByRole("button", { name: /^Delete/ }));
    const dialog = await screen.findByRole("dialog", { name: "Delete asha?" });
    expect(within(dialog).getByText(/AD\/LDAP user/)).toBeInTheDocument();
    await user.type(within(dialog).getByLabelText("Type asha to confirm"), "asha");
    await user.click(within(dialog).getByRole("button", { name: "Delete user" }));
    expect(await within(dialog).findByText(/only copy of the vault key/)).toBeInTheDocument();
    // Cancel closes it; the user is still listed.
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.getByText("asha", { selector: "td" })).toBeInTheDocument();
  });
});
