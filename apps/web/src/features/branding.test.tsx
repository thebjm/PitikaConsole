import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MeResponse } from "@pitikaconsole/shared";
import { Root } from "../components/Root";
import { BrandingSection } from "./settings/BrandingSection";
import { buildPaletteItems } from "./palette/paletteItems";
import { SessionContext } from "../lib/session";
import { useAboutStore } from "../stores/about";
import { adminSession, brandingBody, mockApi } from "../test/fakeApi";

const NOTICE = "© 2026–2027 Bhaskar J Mudoi · Licensed under Apache-2.0";

const orgBranding = {
  ...brandingBody,
  organizationName: "Acme Networks Ltd",
  logoUrl: "/api/v1/branding/logo?v=0123456789abcdef",
  logoType: "image/png",
  logoWidth: 200,
  logoHeight: 80,
  updatedAt: "2026-11-29T12:00:00.000Z",
};

function withQuery(ui: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  // StrictMode as in main.tsx: effects run twice in dev (see AGENTS.md).
  return (
    <StrictMode>
      <QueryClientProvider client={client}>{ui}</QueryClientProvider>
    </StrictMode>
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  useAboutStore.getState().hide();
  document.title = "PitikaConsole";
});

describe("copyright footer and About", () => {
  it("shows the fixed notice on the sign-in screen, and About opens from it", async () => {
    mockApi({
      "GET /api/v1/setup/status": { setupComplete: true },
      "GET /api/v1/auth/me": () => ({
        status: 401,
        body: { error: { code: "unauthorized", message: "x" } },
      }),
    });
    render(withQuery(<Root />));
    expect(await screen.findByRole("button", { name: "Sign in" })).toBeInTheDocument();
    const footer = screen.getByTestId("copyright-footer");
    expect(footer).toHaveTextContent("Powered by PitikaConsole");
    expect(footer).toHaveTextContent(NOTICE);
    await waitFor(() => {
      expect(footer).toHaveTextContent("v0.1.0");
    });
    await userEvent.click(within(footer).getByRole("button", { name: "About" }));
    const about = await screen.findByTestId("about-dialog");
    expect(about).toHaveTextContent("© 2026–2027 Bhaskar J Mudoi");
    expect(about).not.toHaveTextContent("All rights reserved.");
    // Licence: Apache-2.0, linked to its canonical text, with LICENSE + NOTICE viewable.
    const licence = within(about).getByRole("link", { name: "Apache License 2.0 (Apache-2.0)" });
    expect(licence).toHaveAttribute("href", "https://www.apache.org/licenses/LICENSE-2.0");
    expect(licence).toHaveAttribute("target", "_blank");
    await userEvent.click(within(about).getByRole("button", { name: "Licence and NOTICE" }));
    await waitFor(
      () => {
        const text = screen.getByTestId("licence-text");
        expect(text).toHaveTextContent("Copyright 2026–2027 Bhaskar J Mudoi");
        expect(text).toHaveTextContent(/Apache License\s+Version 2\.0, January 2004/);
      },
      { timeout: 5000 },
    );
    // Owner contact: e-mail as mailto, GitHub profile in a new tab.
    expect(within(about).getByRole("link", { name: "bhaskarmudoi.bjm@gmail.com" })).toHaveAttribute(
      "href",
      "mailto:bhaskarmudoi.bjm@gmail.com",
    );
    const site = within(about).getByRole("link", { name: "github.com/thebjm" });
    expect(site).toHaveAttribute("href", "https://github.com/thebjm");
    expect(site).toHaveAttribute("target", "_blank");
    await userEvent.click(within(about).getByRole("button", { name: "Third-party notices" }));
    await waitFor(
      () => {
        expect(screen.getByTestId("third-party-notices")).toHaveTextContent(/Apache License 2\.0/);
      },
      { timeout: 5000 },
    );
  });

  it("uses the organisation logo and name on the sign-in screen, the tab icon and the title", async () => {
    mockApi({
      "GET /api/v1/branding": orgBranding,
      "GET /api/v1/setup/status": { setupComplete: true },
      "GET /api/v1/auth/me": () => ({
        status: 401,
        body: { error: { code: "unauthorized", message: "x" } },
      }),
    });
    const icon = document.createElement("link");
    icon.rel = "icon";
    icon.href = "/brand/favicon-32.png";
    document.head.append(icon);
    const { unmount } = render(withQuery(<Root />));
    const logo = await screen.findByTestId("org-logo");
    expect(within(logo).getByRole("img")).toHaveAttribute("src", orgBranding.logoUrl);
    expect(logo).toHaveTextContent("Acme Networks Ltd");
    await waitFor(() => {
      expect(icon.getAttribute("href")).toBe(orgBranding.logoUrl);
    });
    expect(document.title).toBe("Acme Networks Ltd – PitikaConsole");
    // The footer keeps the product notice and the default mark, whatever the branding.
    const footer = screen.getByTestId("copyright-footer");
    expect(footer).toHaveTextContent(NOTICE);
    expect(footer.querySelector("img")).toHaveAttribute("src", "/brand/mark-64.png");
    unmount();
    icon.remove();
  });

  it("shows the organisation logo in the app header and keeps the footer in the app", async () => {
    mockApi({
      "GET /api/v1/branding": orgBranding,
      "GET /api/v1/setup/status": { setupComplete: true },
      "GET /api/v1/auth/me": adminSession,
      "GET /api/v1/groups": { items: [] },
      "GET /api/v1/devices": { items: [] },
      "GET /api/v1/devices/status": { items: [] },
    });
    render(withQuery(<Root />));
    const header = await screen.findByTestId("header-logo");
    await waitFor(() => {
      expect(header).toHaveAttribute("src", orgBranding.logoUrl);
    });
    expect(screen.getByTitle("Acme Networks Ltd")).toBeInTheDocument();
    expect(screen.getByTestId("copyright-footer")).toHaveTextContent(NOTICE);
    // Help & About is in the user menu.
    await userEvent.click(screen.getByRole("button", { name: /admin/ }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Help & About" }));
    expect(await screen.findByTestId("about-dialog")).toHaveTextContent("Acme Networks Ltd");
  });

  it("is in the command palette", () => {
    const items = buildPaletteItems({
      devices: [],
      isOperator: false,
      isAdmin: false,
      vaultLocked: null,
      themeMode: "system",
      tabs: [],
      activeTab: null,
    });
    expect(items.find((item) => item.id === "action:about")?.label).toBe("Help & About");
  });
});

function renderSection(session: MeResponse) {
  return render(
    withQuery(
      <SessionContext.Provider value={session}>
        <BrandingSection />
      </SessionContext.Provider>,
    ),
  );
}

describe("Settings → Organisation branding", () => {
  it("is read-only for an admin who is not the superuser", async () => {
    mockApi({});
    renderSection({ ...adminSession, superuserExists: true });
    expect(await screen.findByTestId("branding-readonly")).toHaveTextContent(
      "Only the organisation head (superuser) can change the branding.",
    );
    expect(screen.queryByLabelText("Logo file")).toBeNull();
    expect(screen.queryByRole("button", { name: "Reset to default" })).toBeNull();
  });

  it("lets the superuser upload a logo, refuses SVG, saves the name and resets", async () => {
    const sent: unknown[] = [];
    let current: Record<string, unknown> = brandingBody;
    mockApi({
      "GET /api/v1/branding": () => ({ body: current }),
      "PUT /api/v1/branding": (body: unknown) => {
        sent.push(body);
        const patch = body as { organizationName?: string; logo?: unknown };
        current = {
          ...current,
          ...(patch.logo ? { logoUrl: orgBranding.logoUrl, logoType: "image/png" } : {}),
          ...(patch.organizationName !== undefined
            ? { organizationName: patch.organizationName }
            : {}),
        };
        return { body: current };
      },
      "DELETE /api/v1/branding": () => {
        current = brandingBody;
        return { body: brandingBody };
      },
    });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    renderSection({
      ...adminSession,
      user: { ...adminSession.user, isSuperuser: true },
      superuserExists: true,
    });
    const input = await screen.findByLabelText("Logo file");

    const svg = new File(['<svg xmlns="http://www.w3.org/2000/svg"/>'], "logo.svg", {
      type: "image/svg+xml",
    });
    await userEvent.upload(input, svg, { applyAccept: false });
    expect(await screen.findByRole("alert")).toHaveTextContent(/SVG is not accepted/);

    const png = new Uint8Array(33);
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
    new DataView(png.buffer).setUint32(16, 120);
    new DataView(png.buffer).setUint32(20, 40);
    await userEvent.upload(input, new File([png], "acme.png", { type: "image/png" }));
    await userEvent.click(await screen.findByRole("button", { name: "Use this logo" }));
    await waitFor(() => {
      expect(sent).toHaveLength(1);
    });
    expect(sent[0]).toMatchObject({ logo: { contentType: "image/png" } });

    const name = screen.getByLabelText("Organisation name (empty = PitikaConsole)");
    await userEvent.clear(name);
    await userEvent.type(name, "Acme Networks Ltd");
    await userEvent.click(screen.getByRole("button", { name: "Save name" }));
    await waitFor(() => {
      expect(sent[1]).toEqual({ organizationName: "Acme Networks Ltd" });
    });

    await userEvent.click(screen.getByRole("button", { name: "Reset to default" }));
    expect(await screen.findByText("Default PitikaConsole logo")).toBeVisible();
  });
});
