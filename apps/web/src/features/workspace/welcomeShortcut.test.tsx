import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import type { DockviewApi } from "dockview-react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { EmptyWorkspace } from "./EmptyWorkspace";
import { isWelcomeShortcut } from "./welcomeShortcut";

const key = (over: Partial<KeyboardEvent>) => ({
  code: "KeyH",
  ctrlKey: false,
  metaKey: false,
  altKey: true,
  shiftKey: true,
  ...over,
});

describe("Welcome shortcut", () => {
  it("matches Alt+Shift+H only", () => {
    expect(isWelcomeShortcut(key({}))).toBe(true);
    expect(isWelcomeShortcut(key({ shiftKey: false }))).toBe(false);
    expect(isWelcomeShortcut(key({ altKey: false }))).toBe(false);
    expect(isWelcomeShortcut(key({ ctrlKey: true }))).toBe(false);
    expect(isWelcomeShortcut(key({ code: "KeyJ" }))).toBe(false);
  });

  it("empty tab area shows the watermark, the shortcut and reopens Welcome", () => {
    const setActive = vi.fn();
    const panels = new Map<string, unknown>();
    const addPanel = vi.fn((opts: { id: string }) => {
      panels.set(opts.id, { api: { setActive } });
    });
    const api = { getPanel: (id: string) => panels.get(id), addPanel } as unknown as DockviewApi;
    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <EmptyWorkspace containerApi={api} />
      </QueryClientProvider>,
    );
    expect(screen.getByText("Alt+Shift+H")).toBeInTheDocument();
    const img = screen.getByTestId("empty-workspace").querySelector("img");
    expect(img).toHaveClass("welcome-watermark");
    fireEvent.click(screen.getByRole("button", { name: "Open Welcome" }));
    expect(addPanel).toHaveBeenCalledWith({
      id: "welcome",
      component: "welcome",
      title: "Welcome",
    });
    expect(setActive).toHaveBeenCalled();
  });
});
