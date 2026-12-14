import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { POWERED_BY } from "@pitikaconsole/shared";
import { DEFAULT_HOME_ICON, DEFAULT_LOGO } from "../../lib/branding";
import { brandingBody, mockApi } from "../../test/fakeApi";
import { WelcomePanel } from "./panels";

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
});

describe("WelcomePanel", () => {
  it("describes the app for end users, with no roadmap or native-app text", async () => {
    mockApi({});
    render(withQuery(<WelcomePanel />));
    expect(await screen.findByRole("heading", { name: "PitikaConsole" })).toBeInTheDocument();
    expect(
      screen.getByText("One browser tab for every server, PC and device you manage."),
    ).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "What you can do" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Getting started" })).toBeInTheDocument();
    for (const title of [
      "SSH and SFTP",
      "RDP, VNC and Telnet",
      "Device web UIs",
      "Services",
      "Encrypted vault",
      "Sign in once",
      "Access control",
      "Network tools",
    ]) {
      expect(screen.getByText(title)).toBeInTheDocument();
    }
    expect(
      screen.getByText("Use PitikaConsole only for devices you own or are authorized to manage."),
    ).toBeInTheDocument();
    const text = document.body.textContent;
    expect(text).not.toMatch(/Phase/);
    expect(text).not.toMatch(/Roadmap/);
    expect(text).not.toMatch(/Tauri/);
    expect(text).not.toMatch(/mobile app/i);
    expect(text).not.toMatch(/native/i);
    expect(screen.getByTestId("welcome-logo")).toHaveAttribute("src", DEFAULT_HOME_ICON);
  });

  it("shows the PitikaConsole logo as a hidden, non-interactive watermark", async () => {
    mockApi({});
    render(withQuery(<WelcomePanel />));
    const watermark = await screen.findByTestId("welcome-watermark");
    expect(watermark).toHaveAttribute("aria-hidden", "true");
    expect(watermark).toHaveClass("pointer-events-none");
    const img = watermark.querySelector("img");
    expect(img).toHaveAttribute("src", DEFAULT_LOGO);
    expect(img).toHaveAttribute("alt", "");
    expect(img).toHaveClass("welcome-watermark");
    // Not exposed to screen readers: the only named image role is absent.
    expect(screen.queryByRole("img", { name: "PitikaConsole" })).toBeNull();
  });

  it("uses the organisation logo as the watermark when one is set", async () => {
    mockApi({
      "GET /api/v1/branding": {
        ...brandingBody,
        organizationName: "Acme Networks Ltd",
        logoUrl: "/api/v1/branding/logo?v=0123456789abcdef",
        logoType: "image/png",
        logoWidth: 200,
        logoHeight: 80,
        updatedAt: "2026-11-29T12:00:00.000Z",
      },
    });
    render(withQuery(<WelcomePanel />));
    expect(await screen.findByRole("heading", { name: "Acme Networks Ltd" })).toBeInTheDocument();
    expect(screen.getByText(POWERED_BY)).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByTestId("welcome-logo").getAttribute("src")).toContain(
        "/api/v1/branding/logo",
      );
    });
    expect(
      screen.getByTestId("welcome-watermark").querySelector("img")?.getAttribute("src"),
    ).toContain("/api/v1/branding/logo");
  });
});
