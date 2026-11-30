import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode, useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { FilePicker } from "./ui";

function Harness({
  disabled = false,
  multiple = false,
}: {
  disabled?: boolean;
  multiple?: boolean;
}) {
  const [names, setNames] = useState<string | null>(null);
  return (
    <FilePicker
      label="Certificate file"
      inputLabel="Load certificate file"
      accept=".pem"
      multiple={multiple}
      disabled={disabled}
      selected={names}
      onFiles={(files) => {
        setNames(files.map((f) => f.name).join(", "));
      }}
    />
  );
}

describe("FilePicker", () => {
  it("is a real, keyboard-reachable button instead of the bare browser input", async () => {
    render(
      <StrictMode>
        <Harness />
      </StrictMode>,
    );
    expect(screen.getByText("Certificate file")).toBeInTheDocument();
    const button = screen.getByRole("button", { name: "Choose file: Load certificate file" });
    expect(button).toHaveAccessibleDescription("No file chosen");
    const input = screen.getByLabelText("Load certificate file");
    expect(input).not.toBeVisible();
    expect(input).toHaveAttribute("accept", ".pem");
    const click = vi.spyOn(input, "click");
    button.focus();
    await userEvent.keyboard("{Enter}");
    expect(click).toHaveBeenCalledTimes(1);

    await userEvent.upload(input, new File(["a"], "server.pem"));
    expect(button).toHaveAccessibleDescription("server.pem");
    // The same file again still counts (the input is reset after each pick).
    await userEvent.upload(input, new File(["a"], "server.pem"));
    expect(button).toHaveAccessibleDescription("server.pem");
  });

  it("passes several files when multiple is on, and does nothing while disabled", async () => {
    const { unmount } = render(<Harness multiple />);
    const input = screen.getByLabelText("Load certificate file");
    await userEvent.upload(input, [new File(["a"], "a.pem"), new File(["b"], "b.pem")]);
    expect(screen.getByText("a.pem, b.pem")).toBeInTheDocument();
    unmount();

    render(<Harness disabled />);
    expect(
      screen.getByRole("button", { name: "Choose file: Load certificate file" }),
    ).toBeDisabled();
    expect(screen.getByLabelText("Load certificate file")).toBeDisabled();
  });
});
