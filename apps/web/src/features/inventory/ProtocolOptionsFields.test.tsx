import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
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
