import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { mockApi } from "../../test/fakeApi";
import { ProtocolOptionsFields } from "./ProtocolOptionsFields";
import { WinrmTestButton } from "./WinrmTestButton";

const CONN = "0190a0a0-0000-7000-8000-000000000505";

function Harness({ initial }: { initial: string }) {
  const [json, setJson] = useState(initial);
  return (
    <>
      <ProtocolOptionsFields protocol="winrm" optionsJson={json} onChange={setJson} />
      <output data-testid="json">{json}</output>
    </>
  );
}
const json = () => screen.getByTestId("json").textContent;

describe("WinRM options", () => {
  it("defaults to HTTPS + NTLM and edits the CA and ignore flag", async () => {
    render(<Harness initial="" />);
    expect(screen.getByLabelText("Transport")).toHaveValue("https");
    expect(screen.getByLabelText("Sign-in")).toHaveValue("ntlm");
    await userEvent.click(screen.getByRole("checkbox", { name: /Ignore certificate errors/ }));
    expect(JSON.parse(json())).toEqual({ ignoreCert: true });
    await userEvent.selectOptions(screen.getByLabelText("Sign-in"), "basic");
    expect(JSON.parse(json())).toEqual({ ignoreCert: true, auth: "basic" });
  });

  it("switching to HTTP drops Basic and hides the certificate fields", async () => {
    render(<Harness initial='{"auth":"basic"}' />);
    await userEvent.selectOptions(screen.getByLabelText("Transport"), "http");
    expect(JSON.parse(json())).toEqual({ useHttps: false });
    expect(screen.queryByRole("checkbox", { name: /Ignore certificate errors/ })).toBeNull();
    expect(screen.getByRole("option", { name: /Basic/ })).toBeDisabled();
    expect(screen.getByText(/encrypted with the NTLM session key/)).toBeInTheDocument();
  });
});

describe("WinRM test button", () => {
  it("needs a saved connection", () => {
    render(<WinrmTestButton connectionId={undefined} />);
    expect(screen.getByRole("button", { name: "Test WinRM connection" })).toBeDisabled();
    expect(screen.getByText(/Save the device first/)).toBeInTheDocument();
  });

  it("shows who answered, or the error", async () => {
    let ok = true;
    mockApi({
      [`POST /api/v1/services/${CONN}/test`]: () =>
        ok
          ? {
              body: {
                ok: true,
                target: "winpc (192.168.77.20:5986, WinRM HTTPS)",
                message: "WINPC · Windows 11 Pro · PowerShell 5.1 · 287 services",
              },
            }
          : {
              status: 502,
              body: { error: { code: "auth_failed", message: "Wrong user name or password." } },
            },
    });
    render(<WinrmTestButton connectionId={CONN} />);
    await userEvent.click(screen.getByRole("button", { name: "Test WinRM connection" }));
    expect(await screen.findByRole("status")).toHaveTextContent(
      "Connected: WINPC · Windows 11 Pro",
    );
    ok = false;
    await userEvent.click(screen.getByRole("button", { name: "Test WinRM connection" }));
    expect(await screen.findByRole("status")).toHaveTextContent(
      "Failed: Wrong user name or password.",
    );
  });
});
