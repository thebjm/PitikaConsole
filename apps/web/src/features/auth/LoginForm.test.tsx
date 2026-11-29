import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LoginForm } from "./LoginForm";
import { mockApi } from "../../test/fakeApi";

const csrfToken = "csrf-token-0123456789abcdef";

function renderLogin(onSignedIn = vi.fn()) {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <LoginForm onSignedIn={onSignedIn} />
    </QueryClientProvider>,
  );
  return onSignedIn;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("LoginForm", () => {
  it("signs in with password, then asks for the TOTP code", async () => {
    const seen: unknown[] = [];
    const fetchMock = mockApi({
      "POST /api/v1/auth/login": (body: unknown) => {
        seen.push(body);
        return { body: { state: "mfa_pending", csrfToken } };
      },
      "POST /api/v1/auth/mfa": (body: unknown) => {
        seen.push(body);
        return { body: { state: "authenticated", csrfToken } };
      },
    });
    const onSignedIn = renderLogin();

    const submit = screen.getByRole("button", { name: "Sign in" });
    expect(submit).toBeDisabled();
    await userEvent.type(screen.getByLabelText("Username or e-mail"), "admin");
    await userEvent.type(screen.getByLabelText("Password"), "Correct-Horse-Battery-9");
    await userEvent.click(submit);

    const code = await screen.findByLabelText("Authentication code");
    // Non-digits are ignored; the button waits for six digits.
    await userEvent.type(code, "12a345");
    expect(screen.getByRole("button", { name: "Verify" })).toBeDisabled();
    await userEvent.type(code, "6");
    await userEvent.click(screen.getByRole("button", { name: "Verify" }));

    await waitFor(() => {
      expect(onSignedIn).toHaveBeenCalledWith({ state: "authenticated", csrfToken });
    });
    expect(seen).toEqual([
      { username: "admin", password: "Correct-Horse-Battery-9" },
      { code: "123456" },
    ]);
    // The MFA request carried the CSRF token returned by the password step.
    const mfaCall = fetchMock.mock.calls.find(
      ([url]) => typeof url === "string" && url.endsWith("/auth/mfa"),
    );
    expect(new Headers(mfaCall?.[1]?.headers).get("x-csrf-token")).toBe(csrfToken);
  });

  it("shows the server's error for a wrong password", async () => {
    mockApi({
      "POST /api/v1/auth/login": () => ({
        status: 401,
        body: { error: { code: "invalid_credentials", message: "Invalid username or password" } },
      }),
    });
    const onSignedIn = renderLogin();
    await userEvent.type(screen.getByLabelText("Username or e-mail"), "admin");
    await userEvent.type(screen.getByLabelText("Password"), "nope");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Invalid username or password");
    expect(onSignedIn).not.toHaveBeenCalled();
  });

  it("finishes immediately when the account has no MFA step", async () => {
    mockApi({ "POST /api/v1/auth/login": { state: "authenticated", csrfToken } });
    const onSignedIn = renderLogin();
    await userEvent.type(screen.getByLabelText("Username or e-mail"), "viewer1");
    await userEvent.type(screen.getByLabelText("Password"), "Viewer-Strong-Pass-42");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await waitFor(() => {
      expect(onSignedIn).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByLabelText("Authentication code")).not.toBeInTheDocument();
  });
  it("signs in with a recovery code and asks to set up a new authenticator", async () => {
    const seen: unknown[] = [];
    mockApi({
      "POST /api/v1/auth/login": () => ({ body: { state: "mfa_pending", csrfToken } }),
      "GET /api/v1/auth/mfa/options": { recoveryCodesAvailable: true, emailResetAvailable: true },
      "POST /api/v1/auth/mfa": (body: unknown) => {
        seen.push(body);
        return { body: { state: "mfa_enrollment_required", csrfToken } };
      },
    });
    const onSignedIn = renderLogin();
    await userEvent.type(screen.getByLabelText("Username or e-mail"), "head@example.org");
    await userEvent.type(screen.getByLabelText("Password"), "Correct-Horse-Battery-9");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(
      await screen.findByRole("button", { name: "Lost the authenticator? E-mail me a reset link" }),
    ).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Use a recovery code" }));
    await userEvent.type(screen.getByLabelText("Recovery code"), "abcde-23456");
    await userEvent.click(screen.getByRole("checkbox"));
    await userEvent.click(screen.getByRole("button", { name: "Verify" }));
    await waitFor(() => {
      expect(onSignedIn).toHaveBeenCalled();
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ resetAuthenticator: true });
  });
});
