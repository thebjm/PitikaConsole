import { StrictMode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LoginForm } from "./LoginForm";
import { PasswordResetConfirm } from "./PasswordReset";
import { mockApi } from "../../test/fakeApi";

const TOKEN = "reset-token-0123456789abcdefghij";

function wrap(children: React.ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  // StrictMode as in `vite dev`: effects and state initialisers run twice.
  return render(
    <StrictMode>
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    </StrictMode>,
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Forgot password", () => {
  it("is hidden unless e-mail is set up", () => {
    mockApi({});
    wrap(<LoginForm onSignedIn={vi.fn()} />);
    expect(screen.queryByRole("button", { name: "Forgot password?" })).toBeNull();
  });

  it("asks for a link and shows the same reply whatever the account", async () => {
    const seen: unknown[] = [];
    mockApi({
      "POST /api/v1/auth/password-reset": (body: unknown) => {
        seen.push(body);
        return { status: 204 };
      },
    });
    wrap(<LoginForm onSignedIn={vi.fn()} forgotPasswordAvailable />);
    await userEvent.type(screen.getByLabelText("Username or e-mail"), "asha");
    await userEvent.click(screen.getByRole("button", { name: "Forgot password?" }));
    // The name typed on the sign-in form is carried over.
    expect(screen.getByLabelText("Username or e-mail")).toHaveValue("asha");
    await userEvent.click(screen.getByRole("button", { name: "Send reset link" }));
    expect(
      await screen.findByText(/If that account exists and has an e-mail address/),
    ).toBeInTheDocument();
    expect(seen).toEqual([{ login: "asha" }]);
    await userEvent.click(screen.getByRole("button", { name: "Back to sign-in" }));
    expect(screen.getByRole("button", { name: "Sign in" })).toBeInTheDocument();
  });
});

describe("PasswordResetConfirm", () => {
  it("checks the link, enforces the policy, then sets the new password", async () => {
    const seen: unknown[] = [];
    mockApi({
      "POST /api/v1/auth/password-reset/check": () => ({
        body: { username: "asha", passwordPolicy: "moderate" },
      }),
      "POST /api/v1/auth/password-reset/complete": (body: unknown) => {
        seen.push(body);
        return { status: 204 };
      },
    });
    const onDone = vi.fn();
    wrap(<PasswordResetConfirm token={TOKEN} onDone={onDone} />);
    expect(await screen.findByText("asha")).toBeInTheDocument();
    expect(screen.getByText(/does not change your vault master password/)).toBeInTheDocument();

    await userEvent.type(screen.getByLabelText("New password"), "short");
    await userEvent.type(screen.getByLabelText("Confirm new password"), "short");
    await userEvent.click(screen.getByRole("button", { name: "Set new password" }));
    expect(screen.getByRole("alert")).toHaveTextContent("does not meet the policy");
    expect(seen).toEqual([]);

    await userEvent.clear(screen.getByLabelText("New password"));
    await userEvent.clear(screen.getByLabelText("Confirm new password"));
    await userEvent.type(screen.getByLabelText("New password"), "Brand-New-Pass-77!");
    await userEvent.type(screen.getByLabelText("Confirm new password"), "Brand-New-Pass-77!");
    await userEvent.click(screen.getByRole("button", { name: "Set new password" }));
    expect(await screen.findByText(/signed out everywhere/)).toBeInTheDocument();
    expect(seen).toEqual([{ token: TOKEN, newPassword: "Brand-New-Pass-77!" }]);
    await userEvent.click(screen.getByRole("button", { name: "Go to sign-in" }));
    await waitFor(() => {
      expect(onDone).toHaveBeenCalledTimes(1);
    });
  });

  it("explains an invalid or used link", async () => {
    mockApi({
      "POST /api/v1/auth/password-reset/check": () => ({
        status: 400,
        body: {
          error: { code: "invalid_token", message: "This reset link is invalid, used or expired" },
        },
      }),
    });
    wrap(<PasswordResetConfirm token={TOKEN} onDone={vi.fn()} />);
    expect(await screen.findByText(/invalid, used or expired/)).toBeInTheDocument();
    expect(screen.queryByLabelText("New password")).toBeNull();
  });
});
