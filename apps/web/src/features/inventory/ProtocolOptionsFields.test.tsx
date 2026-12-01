import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode, useState } from "react";
import { describe, expect, it } from "vitest";
import { ProtocolOptionsFields } from "./ProtocolOptionsFields";

function Harness({
  initial,
  credentialType,
}: {
  initial: string;
  credentialType: "password" | "key" | "token" | null;
}) {
  const [json, setJson] = useState(initial);
  return (
    <>
      <ProtocolOptionsFields
        protocol="ssh"
        optionsJson={json}
        onChange={setJson}
        credentialType={credentialType}
      />
      <output data-testid="json">{json}</output>
    </>
  );
}

const credentialBox = () =>
  screen.queryByRole("checkbox", { name: /Use the SSH credential's password for sudo/ });

describe("SSH sudo options", () => {
  it("shows the credential-password option only when sudo is on", async () => {
    render(<Harness initial="{}" credentialType="password" />);
    expect(credentialBox()).not.toBeInTheDocument();
    await userEvent.click(
      screen.getByRole("checkbox", { name: /Use sudo for service actions and logs/ }),
    );
    const box = credentialBox();
    expect(box).toBeEnabled();
    await userEvent.click(box as HTMLElement);
    expect(JSON.parse(screen.getByTestId("json").textContent)).toEqual({
      sudo: true,
      sudoUseCredential: true,
    });
    expect(screen.getByText(/never reaches the browser/)).toBeInTheDocument();
  });

  it("disables it for key credentials and explains the prompt fallback", () => {
    render(<Harness initial='{"sudo": true}' credentialType="key" />);
    expect(credentialBox()).toBeDisabled();
    expect(screen.getByText(/asked for the sudo password instead/)).toBeInTheDocument();
  });

  it("lets a stale setting be switched off even when the credential changed to a key", async () => {
    render(<Harness initial='{"sudo": true, "sudoUseCredential": true}' credentialType="key" />);
    const box = credentialBox() as HTMLElement;
    expect(box).toBeEnabled();
    await userEvent.click(box);
    expect(JSON.parse(screen.getByTestId("json").textContent)).toEqual({ sudo: true });
  });
});

function RemoteHarness({ protocol, initial }: { protocol: "rdp" | "vnc"; initial: string }) {
  const [json, setJson] = useState(initial);
  return (
    <StrictMode>
      <ProtocolOptionsFields protocol={protocol} optionsJson={json} onChange={setJson} />
      <output data-testid="json">{json}</output>
    </StrictMode>
  );
}

const json = () => JSON.parse(screen.getByTestId("json").textContent) as Record<string, unknown>;

describe("RDP advanced options", () => {
  it("keeps an existing connection's options unchanged until something is ticked", async () => {
    const existing = JSON.stringify({ domain: "nrc.assam.in", security: "any", ignoreCert: true });
    render(<RemoteHarness protocol="rdp" initial={existing} />);
    expect(screen.getByRole("option", { name: "NLA" })).toBeInTheDocument();
    await userEvent.click(screen.getByText("Advanced: display, performance and clipboard"));
    const desktop = screen.getByRole("group", { name: "Desktop experience" });
    for (const box of within(desktop).getAllByRole("checkbox")) expect(box).not.toBeChecked();
    expect(json()).toEqual({ domain: "nrc.assam.in", security: "any", ignoreCert: true });
  });

  it("writes each switch and the clipboard line endings into the options", async () => {
    render(<RemoteHarness protocol="rdp" initial="{}" />);
    await userEvent.click(screen.getByText("Advanced: display, performance and clipboard"));
    const labels = [
      "Trust the certificate on first use",
      "Show wallpaper",
      "Visual themes",
      "Font smoothing (ClearType)",
      "Show window contents while dragging",
      "Desktop composition (Aero)",
      "Menu animations",
      "Turn off the graphics pipeline (GFX)",
      "Turn off glyph caching",
      "Turn off bitmap caching",
      "Turn off offscreen caching",
    ];
    for (const label of labels) {
      await userEvent.click(
        screen.getByRole("checkbox", { name: new RegExp(`^${label.replace(/[()]/g, "\\$&")}`) }),
      );
    }
    await userEvent.selectOptions(screen.getByLabelText("Clipboard line endings"), "windows");
    expect(json()).toEqual({
      certTofu: true,
      enableWallpaper: true,
      enableTheming: true,
      enableFontSmoothing: true,
      enableFullWindowDrag: true,
      enableDesktopComposition: true,
      enableMenuAnimations: true,
      disableGfx: true,
      disableGlyphCaching: true,
      disableBitmapCaching: true,
      disableOffscreenCaching: true,
      normalizeClipboard: "windows",
    });
    await userEvent.click(screen.getByRole("checkbox", { name: /^Show wallpaper/ }));
    expect(json()).not.toHaveProperty("enableWallpaper");
  });
});

describe("VNC clipboard encoding", () => {
  it("is unset by default and saved when chosen", async () => {
    render(<RemoteHarness protocol="vnc" initial="{}" />);
    const select = screen.getByLabelText("Clipboard text encoding");
    expect(select).toHaveValue("");
    await userEvent.selectOptions(select, "UTF-8");
    expect(json()).toEqual({ clipboardEncoding: "UTF-8" });
  });
});
