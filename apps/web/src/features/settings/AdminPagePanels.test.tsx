import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { DEFAULT_LDAP_CONFIG } from "@pitikaconsole/shared";
import type { MeResponse } from "@pitikaconsole/shared";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { adminSession, mockApi } from "../../test/fakeApi";
import { SessionContext } from "../../lib/session";
import { CertificatePanel, DirectoryPanel } from "./AdminPagePanels";
import { ServerSettings } from "./ServerSettings";

afterEach(() => {
  vi.unstubAllGlobals();
});

const urlOf = (input: unknown) =>
  typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;

const operator: MeResponse = { ...adminSession, user: { ...adminSession.user, role: "operator" } };

function wrap(node: ReactNode, me: MeResponse = adminSession) {
  return render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <SessionContext.Provider value={me}>{node}</SessionContext.Provider>
    </QueryClientProvider>,
  );
}

describe("Directory and HTTPS certificate pages", () => {
  it("Directory (AD / LDAP) is its own page for admins", async () => {
    mockApi({
      "GET /api/v1/settings/ldap": {
        config: { ...DEFAULT_LDAP_CONFIG, url: "ldaps://dc1.corp.local" },
        bindPasswordSet: false,
        insecureTransport: false,
      },
    });
    wrap(<DirectoryPanel />);
    expect(screen.getByRole("heading", { level: 1, name: "Directory (AD / LDAP)" })).toBeVisible();
    expect(await screen.findByLabelText("Bind password")).toBeInTheDocument();
  });

  it("non-admins get a notice instead of the forms", () => {
    const fetchMock = mockApi({});
    wrap(<DirectoryPanel />, operator);
    expect(screen.getByRole("status")).toHaveTextContent("Only admins can open this page.");
    wrap(<CertificatePanel />, operator);
    expect(screen.queryByLabelText("Bind password")).toBeNull();
    expect(
      fetchMock.mock.calls.some(([input]) => urlOf(input).includes("/api/v1/settings/ldap")),
    ).toBe(false);
    expect(
      fetchMock.mock.calls.some(([input]) => urlOf(input).includes("/api/v1/settings/tls")),
    ).toBe(false);
  });

  it("Settings no longer contains the AD / LDAP or HTTPS certificate sections", () => {
    mockApi({});
    wrap(<ServerSettings />);
    expect(screen.queryByText("AD / LDAP sign-in")).toBeNull();
    expect(screen.queryByRole("heading", { name: "HTTPS certificate" })).toBeNull();
  });
});
