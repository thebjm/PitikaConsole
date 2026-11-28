import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { Credential, Device, Group } from "@pitikaconsole/shared";
import { DeviceForm } from "./DeviceForm";
import { patchOptionsText } from "./protocolOptions";

const groups: Group[] = [
  {
    id: "0190a0a0-0000-7000-8000-000000000101",
    name: "Homelab",
    parentId: null,
    createdAt: "2026-11-28T10:00:00.000Z",
  },
  {
    id: "0190a0a0-0000-7000-8000-000000000102",
    name: "Rack 1",
    parentId: "0190a0a0-0000-7000-8000-000000000101",
    createdAt: "2026-11-28T10:00:00.000Z",
  },
];
const credentials: Credential[] = [
  {
    id: "0190a0a0-0000-7000-8000-000000000301",
    label: "root@pve",
    username: "root",
    secretType: "password",
    hasPassphrase: false,
    createdAt: "2026-11-28T10:00:00.000Z",
    updatedAt: "2026-11-28T10:00:00.000Z",
  },
];

describe("DeviceForm", () => {
  it("creates a device with a connection, group path, tags and credential", async () => {
    const onSubmit = vi.fn();
    render(<DeviceForm groups={groups} credentials={credentials} onSubmit={onSubmit} />);

    await userEvent.type(screen.getByLabelText("Name"), "pve-01");
    await userEvent.type(screen.getByLabelText("Host"), "192.168.77.10");
    await userEvent.selectOptions(screen.getByLabelText("Group"), "Homelab / Rack 1");
    await userEvent.type(screen.getByLabelText(/Tags/), "Proxmox, lab");
    await userEvent.click(screen.getByLabelText("Favorite"));

    const row = screen.getByTestId("connection-row");
    expect(within(row).getByLabelText("Port")).toHaveAttribute("placeholder", "22");
    await userEvent.selectOptions(within(row).getByLabelText("Credential"), "root@pve (root)");
    await userEvent.click(screen.getByRole("button", { name: "Create device" }));

    expect(onSubmit).toHaveBeenCalledWith({
      fields: {
        name: "pve-01",
        host: "192.168.77.10",
        tags: ["proxmox", "lab"],
        groupId: "0190a0a0-0000-7000-8000-000000000102",
        osType: "linux",
        notes: null,
        favorite: true,
      },
      connections: [
        { protocol: "ssh", credentialId: "0190a0a0-0000-7000-8000-000000000301", options: {} },
      ],
    });
  });

  it("validates host, ports, web URL and JSON options before submitting", async () => {
    const onSubmit = vi.fn();
    render(<DeviceForm groups={[]} credentials={[]} onSubmit={onSubmit} />);
    await userEvent.type(screen.getByLabelText("Name"), "router");
    await userEvent.type(screen.getByLabelText("Host"), "not a host!");
    const row = screen.getByTestId("connection-row");
    await userEvent.selectOptions(within(row).getByLabelText("Protocol 1"), "Web UI");
    await userEvent.click(screen.getByRole("button", { name: "Add connection" }));
    const second = screen.getAllByTestId("connection-row")[1];
    if (!second) throw new Error("no second row");
    await userEvent.type(within(second).getByLabelText("Port"), "70000");
    await userEvent.click(screen.getByRole("button", { name: "Create device" }));

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Host must be an IP address or a hostname.");
    expect(alert).toHaveTextContent("Connection 1 (Web UI): URL is required.");
    expect(alert).toHaveTextContent("Connection 2 (SSH): port must be 1–65535.");
    expect(onSubmit).not.toHaveBeenCalled();

    await userEvent.clear(screen.getByLabelText("Host"));
    await userEvent.type(screen.getByLabelText("Host"), "192.168.1.1");
    await userEvent.type(within(row).getByLabelText("URL"), "https://192.168.1.1/");
    await userEvent.clear(within(second).getByLabelText("Port"));
    await userEvent.type(within(second).getByLabelText(/Advanced options/), "[[1]");
    await userEvent.click(screen.getByRole("button", { name: "Create device" }));
    expect(screen.getByRole("alert")).toHaveTextContent("options must be a JSON object");

    await userEvent.clear(within(second).getByLabelText(/Advanced options/));
    await userEvent.click(screen.getByRole("button", { name: "Create device" }));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({
      connections: [
        { protocol: "web", options: { url: "https://192.168.1.1/" } },
        { protocol: "ssh", options: {} },
      ],
    });
  });

  it("keeps connection ids when editing and is read-only for viewers", async () => {
    const device: Device = {
      id: "0190a0a0-0000-7000-8000-000000000201",
      name: "nas",
      host: "nas.home.arpa",
      tags: ["storage"],
      groupId: null,
      osType: "linux",
      notes: "Synology",
      favorite: false,
      createdAt: "2026-11-28T10:00:00.000Z",
      updatedAt: "2026-11-28T10:00:00.000Z",
      connections: [
        {
          id: "0190a0a0-0000-7000-8000-000000000401",
          deviceId: "0190a0a0-0000-7000-8000-000000000201",
          protocol: "ssh",
          port: 2222,
          credentialId: null,
          options: { keepaliveSeconds: 30, term: "xterm-256color" },
          createdAt: "2026-11-28T10:00:00.000Z",
        },
      ],
    };
    const onSubmit = vi.fn();
    const onDelete = vi.fn();
    const { unmount } = render(
      <DeviceForm
        initial={device}
        groups={[]}
        credentials={[]}
        onSubmit={onSubmit}
        onDelete={onDelete}
      />,
    );
    expect(screen.getByLabelText("Port")).toHaveValue("2222");
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({
      connections: [{ id: "0190a0a0-0000-7000-8000-000000000401", port: 2222 }],
    });
    await userEvent.click(screen.getByRole("button", { name: "Delete device" }));
    expect(onDelete).toHaveBeenCalled();
    unmount();

    render(
      <DeviceForm initial={device} groups={[]} credentials={[]} onSubmit={onSubmit} readOnly />,
    );
    expect(screen.getByLabelText("Name")).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Save changes" })).not.toBeInTheDocument();
  });
  it("picks another SSH connection as the jump host and reads it back when editing", async () => {
    const onSubmit = vi.fn();
    const bastion = {
      connectionId: "0190a0a0-0000-7000-8000-000000000501",
      label: "bastion (10.0.0.1:22)",
    };
    const { unmount } = render(
      <DeviceForm
        groups={[]}
        credentials={credentials}
        jumpTargets={[bastion]}
        onSubmit={onSubmit}
      />,
    );
    await userEvent.type(screen.getByLabelText("Name"), "inner");
    await userEvent.type(screen.getByLabelText("Host"), "10.0.1.5");
    await userEvent.selectOptions(screen.getByLabelText("Jump host (ProxyJump)"), bastion.label);
    await userEvent.click(screen.getByRole("button", { name: "Create device" }));
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({
      connections: [
        { protocol: "ssh", options: { jumpHost: { connectionId: bastion.connectionId } } },
      ],
    });
    unmount();

    const device: Device = {
      id: "0190a0a0-0000-7000-8000-000000000601",
      name: "inner",
      host: "10.0.1.5",
      tags: [],
      groupId: null,
      osType: "linux",
      notes: null,
      favorite: false,
      createdAt: "2026-11-28T10:00:00.000Z",
      updatedAt: "2026-11-28T10:00:00.000Z",
      connections: [
        {
          id: "0190a0a0-0000-7000-8000-000000000602",
          deviceId: "0190a0a0-0000-7000-8000-000000000601",
          protocol: "ssh",
          port: 22,
          credentialId: null,
          options: { jumpHost: { connectionId: bastion.connectionId }, keepaliveSeconds: 30 },
          createdAt: "2026-11-28T10:00:00.000Z",
        },
      ],
    };
    render(
      <DeviceForm
        initial={device}
        groups={[]}
        credentials={[]}
        jumpTargets={[bastion]}
        onSubmit={vi.fn()}
      />,
    );
    expect(screen.getByLabelText("Jump host (ProxyJump)")).toHaveValue(bastion.connectionId);
    expect(screen.getByLabelText(/Advanced options/)).toHaveValue(
      JSON.stringify({ keepaliveSeconds: 30 }, null, 2),
    );
  });

  it("edits RDP options with fields, warns about ignoring the certificate, and saves them", async () => {
    const onSubmit = vi.fn();
    render(<DeviceForm groups={[]} credentials={[]} onSubmit={onSubmit} />);
    await userEvent.type(screen.getByLabelText("Name"), "win11");
    await userEvent.type(screen.getByLabelText("Host"), "192.168.77.50");
    const row = screen.getByTestId("connection-row");
    await userEvent.selectOptions(within(row).getByLabelText("Protocol 1"), "rdp");
    await userEvent.type(within(row).getByLabelText("Domain"), "CORP");
    await userEvent.selectOptions(within(row).getByLabelText("Security"), "nla");
    expect(screen.queryByRole("note")).not.toBeInTheDocument();
    await userEvent.click(within(row).getByLabelText(/Ignore the server certificate/));
    expect(screen.getByRole("note")).toHaveTextContent("certificate checks are off");
    await userEvent.click(within(row).getByLabelText(/File transfer drive/));
    await userEvent.click(screen.getByRole("button", { name: "Create device" }));
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        connections: [
          {
            protocol: "rdp",
            credentialId: null,
            options: { domain: "CORP", security: "nla", ignoreCert: true, driveRedirection: true },
          },
        ],
      }),
    );
  });

  it("shows VNC and Telnet option fields", async () => {
    const onSubmit = vi.fn();
    render(<DeviceForm groups={[]} credentials={[]} onSubmit={onSubmit} />);
    await userEvent.type(screen.getByLabelText("Name"), "switch");
    await userEvent.type(screen.getByLabelText("Host"), "10.0.0.2");
    const row = screen.getByTestId("connection-row");
    await userEvent.selectOptions(within(row).getByLabelText("Protocol 1"), "vnc");
    expect(within(row).getByLabelText(/View only/)).not.toBeChecked();
    await userEvent.selectOptions(within(row).getByLabelText("Protocol 1"), "telnet");
    await userEvent.type(within(row).getByLabelText("Font size"), "14");
    await userEvent.click(screen.getByRole("button", { name: "Create device" }));
    expect(onSubmit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        connections: [{ protocol: "telnet", credentialId: null, options: { fontSize: 14 } }],
      }),
    );
  });

  it("patches option JSON without losing other keys", () => {
    expect(patchOptionsText("", "domain", "CORP")).toBe(
      JSON.stringify({ domain: "CORP" }, null, 2),
    );
    expect(patchOptionsText('{"a":1,"domain":"X"}', "domain", undefined)).toBe(
      JSON.stringify({ a: 1 }, null, 2),
    );
    expect(patchOptionsText('{"domain":"X"}', "domain", undefined)).toBe("");
  });
});
