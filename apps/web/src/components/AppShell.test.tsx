import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppShell } from "./AppShell";
import { Sidebar } from "./Sidebar";
import { StatusBar } from "./StatusBar";
import { ThemeToggle } from "./ThemeToggle";
import { useControlChannelStore } from "../stores/controlChannel";
import { useThemeStore } from "../stores/theme";

function withQuery(ui: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}>{ui}</QueryClientProvider>;
}

const healthBody = {
  status: "ok",
  name: "pitikaconsole",
  version: "0.1.0",
  apiVersion: "v1",
  uptimeSeconds: 12,
  time: "2026-11-27T17:00:00.000Z",
};

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>().mockImplementation(() =>
      Promise.resolve(
        new Response(JSON.stringify(healthBody), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    ),
  );
  useThemeStore.getState().setTheme("dark");
  useControlChannelStore.setState({ status: "connecting", latencyMs: null });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("StatusBar", () => {
  it("shows the server version once /api/v1/health answers", async () => {
    render(withQuery(<StatusBar />));
    expect(screen.getByTestId("server-status")).toHaveTextContent("Checking server");
    await waitFor(() => {
      expect(screen.getByTestId("server-status")).toHaveTextContent("Server v0.1.0");
    });
    expect(fetch).toHaveBeenCalledWith("/api/v1/health", expect.anything());
  });

  it("reports an unreachable server", async () => {
    vi.mocked(fetch).mockRejectedValue(new TypeError("Failed to fetch"));
    render(withQuery(<StatusBar />));
    await waitFor(
      () => {
        expect(screen.getByTestId("server-status")).toHaveTextContent("Server unreachable");
      },
      // StatusBar retries once (1 s back-off) before giving up.
      { timeout: 4000 },
    );
  });

  it("shows live channel state and latency", () => {
    useControlChannelStore.setState({ status: "open", latencyMs: 7 });
    render(withQuery(<StatusBar />));
    expect(screen.getByTestId("channel-status")).toHaveTextContent("Live · 7 ms");
  });
});

describe("ThemeToggle", () => {
  it("switches between dark and light", async () => {
    render(<ThemeToggle />);
    await userEvent.click(screen.getByRole("button", { name: "Switch to light theme" }));
    expect(useThemeStore.getState().theme).toBe("light");
    expect(screen.getByRole("button", { name: "Switch to dark theme" })).toBeInTheDocument();
  });
});

describe("Sidebar", () => {
  it("shows the empty device tree and echoes the search", async () => {
    render(<Sidebar open onClose={() => undefined} />);
    expect(screen.getByRole("tree", { name: "Device tree" })).toHaveTextContent("No devices yet");
    await userEvent.type(screen.getByLabelText("Search devices"), "nas");
    expect(screen.getByRole("tree")).toHaveTextContent("No devices match “nas”.");
  });
});

describe("AppShell", () => {
  it("renders header, device sidebar, workspace and status bar, and applies the theme", async () => {
    render(withQuery(<AppShell />));
    expect(screen.getByText("PitikaConsole", { selector: "span" })).toBeInTheDocument();
    expect(screen.getByRole("complementary", { name: "Devices" })).toBeInTheDocument();
    expect(screen.getByTestId("workspace")).toBeInTheDocument();
    expect(document.documentElement).toHaveClass("dark");

    await userEvent.click(screen.getByRole("button", { name: "Switch to light theme" }));
    expect(document.documentElement).not.toHaveClass("dark");
    await waitFor(() => {
      expect(screen.getByTestId("server-status")).toHaveTextContent("Server v0.1.0");
    });
  });
});
