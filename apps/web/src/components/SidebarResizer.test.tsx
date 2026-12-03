import { act, fireEvent, render, screen } from "@testing-library/react";
import { StrictMode, useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { SIDEBAR_WIDTH } from "@pitikaconsole/shared";
import { SidebarResizer } from "./SidebarResizer";
import { clampSidebarWidth, maxSidebarWidth } from "../lib/sidebarWidth";

describe("sidebar width limits", () => {
  it("clamps between the minimum and the smaller of 560 px or half the window", () => {
    expect(maxSidebarWidth(1920)).toBe(560);
    expect(maxSidebarWidth(1000)).toBe(500);
    expect(maxSidebarWidth(300)).toBe(SIDEBAR_WIDTH.min);
    expect(clampSidebarWidth(100, 1920)).toBe(200);
    expect(clampSidebarWidth(900, 1920)).toBe(560);
    expect(clampSidebarWidth(450, 800)).toBe(400);
    expect(clampSidebarWidth(301.6, 1920)).toBe(302);
    expect(clampSidebarWidth(Number.NaN, 1920)).toBe(SIDEBAR_WIDTH.default);
  });
});

function Harness({ onCommit }: { onCommit: (w: number | null) => void }) {
  const [saved, setSaved] = useState<number | null>(null);
  const [preview, setPreview] = useState<number | null>(null);
  const width = clampSidebarWidth(preview ?? saved ?? SIDEBAR_WIDTH.default, 1400);
  return (
    <SidebarResizer
      width={width}
      viewportWidth={1400}
      onPreview={setPreview}
      onCommit={(w) => {
        setSaved(w);
        onCommit(w);
      }}
    />
  );
}

describe("SidebarResizer", () => {
  it("is a keyboard-accessible separator: arrows move 16 px, Home/End jump, double-click resets", () => {
    const onCommit = vi.fn();
    render(<Harness onCommit={onCommit} />);
    const handle = screen.getByRole("separator", { name: "Resize device list" });
    expect(handle).toHaveAttribute("aria-orientation", "vertical");
    expect(handle).toHaveAttribute("aria-valuenow", "256");
    fireEvent.keyDown(handle, { key: "ArrowRight" });
    expect(handle).toHaveAttribute("aria-valuenow", "272");
    fireEvent.keyDown(handle, { key: "ArrowLeft" });
    fireEvent.keyDown(handle, { key: "ArrowLeft" });
    expect(handle).toHaveAttribute("aria-valuenow", "240");
    fireEvent.keyDown(handle, { key: "End" });
    expect(handle).toHaveAttribute("aria-valuenow", "560");
    fireEvent.keyDown(handle, { key: "Home" });
    expect(handle).toHaveAttribute("aria-valuenow", "200");
    fireEvent.doubleClick(handle);
    expect(onCommit).toHaveBeenLastCalledWith(null);
    expect(handle).toHaveAttribute("aria-valuenow", "256");
  });

  it("drags with a full-window layer over the tabs, then saves once on release", () => {
    const onCommit = vi.fn();
    render(<Harness onCommit={onCommit} />);
    const handle = screen.getByRole("separator");
    fireEvent.pointerDown(handle, { button: 0, clientX: 256 });
    expect(screen.getByTestId("sidebar-resize-overlay")).toBeInTheDocument();
    expect(document.body.style.userSelect).toBe("none");
    act(() => {
      window.dispatchEvent(new MouseEvent("pointermove", { clientX: 356 }));
    });
    expect(handle).toHaveAttribute("aria-valuenow", "356");
    act(() => {
      window.dispatchEvent(new MouseEvent("pointermove", { clientX: 2000 }));
    });
    expect(handle).toHaveAttribute("aria-valuenow", "560");
    expect(onCommit).not.toHaveBeenCalled();
    act(() => {
      window.dispatchEvent(new MouseEvent("pointerup", { clientX: 2000 }));
    });
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith(560);
    expect(screen.queryByTestId("sidebar-resize-overlay")).toBeNull();
    expect(document.body.style.userSelect).toBe("");
    expect(handle).toHaveAttribute("aria-valuenow", "560");
  });

  it("still drags correctly under StrictMode (dev double-mount)", () => {
    const onCommit = vi.fn();
    render(
      <StrictMode>
        <Harness onCommit={onCommit} />
      </StrictMode>,
    );
    const handle = screen.getByRole("separator");
    fireEvent.pointerDown(handle, { button: 0, clientX: 256 });
    expect(document.body.style.userSelect).toBe("none");
    act(() => {
      window.dispatchEvent(new MouseEvent("pointermove", { clientX: 300 }));
      window.dispatchEvent(new MouseEvent("pointerup", { clientX: 300 }));
    });
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith(300);
    expect(document.body.style.userSelect).toBe("");
    expect(screen.queryByTestId("sidebar-resize-overlay")).toBeNull();
  });
});
