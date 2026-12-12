import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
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
    await userEvent.type(screen.getByLabelText("Host"), "192.168.1.10");
    await userEvent.selectOptions(screen.getByLabelText("Group"), "Homelab / Rack 1");
    await userEvent.type(screen.getByLabelText(/Tags/), "Proxmox, lab");
    await userEvent.click(screen.getByLabelText("Favorite"));

    const row = screen.getByTestId("connection-row");
    expect(within(row).getByLabelText("Port")).toHaveAttribute("placeholder", "22");
    await userEvent.selectOptions(
      within(row).getByLabelText("Shared credential"),
      "root@pve (root)",
    );
    await userEvent.click(screen.getByRole("button", { name: "Create device" }));

    expect(onSubmit).toHaveBeenCalledWith({
      fields: {
        name: "pve-01",
        host: "192.168.1.10",
        tags: ["proxmox", "lab"],
        groupId: "0190a0a0-0000-7000-8000-000000000102",
        osType: "linux",
        notes: null,
        favorite: true,
      },
      connections: [
        {
          protocol: "ssh",
          credentialId: "0190a0a0-0000-7000-8000-000000000301",
          signIn: "shared",
          adUsernameFormat: null,
          adDomain: null,
          options: {},
        },
      ],
    });
  });

  it("has an Add connection button below the last connection that focuses the new one", async () => {
    // StrictMode runs effects twice in development; the new row must still get focus.
    render(
      <StrictMode>
        <DeviceForm groups={[]} credentials={[]} onSubmit={vi.fn()} />
      </StrictMode>,
    );
    const section = screen.getByRole("region", { name: "Connections" });
    const bottom = screen.getByRole("button", { name: "Add connection below" });
    // The bottom button comes after the last connection card.
    const rows = screen.getAllByTestId("connection-row");
    const last = rows[rows.length - 1];
    if (!last) throw new Error("no row");
    expect(last.compareDocumentPosition(bottom) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(section).toContainElement(bottom);
    await userEvent.click(bottom);
    const after = screen.getAllByTestId("connection-row");
    expect(after).toHaveLength(2);
    expect(within(after[1] as HTMLElement).getByLabelText("Protocol 2")).toHaveFocus();
  });

  it("read-only forms have no Add connection buttons", () => {
    render(<DeviceForm groups={[]} credentials={[]} onSubmit={vi.fn()} readOnly />);
    expect(screen.queryByRole("button", { name: /Add connection/ })).toBeNull();
  });

  it("validates host, ports, web start page and JSON options before submitting", async () => {
    const onSubmit = vi.fn();
    render(<DeviceForm groups={[]} credentials={[]} onSubmit={onSubmit} />);
    await userEvent.type(screen.getByLabelText("Name"), "router");
    await userEvent.type(screen.getByLabelText("Host"), "not a host!");
    const row = screen.getByTestId("connection-row");
    await userEvent.selectOptions(within(row).getByLabelText("Protocol 1"), "Web UI");
    await userEvent.type(within(row).getByLabelText("Start page"), "//evil.example");
    await userEvent.click(screen.getByRole("button", { name: "Add connection" }));
    const second = screen.getAllByTestId("connection-row")[1];
    if (!second) throw new Error("no second row");
    await userEvent.type(within(second).getByLabelText("Port"), "70000");
    await userEvent.click(screen.getByRole("button", { name: "Create device" }));

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Host must be an IP address or a hostname.");
    expect(alert).toHaveTextContent("Connection 1 (Web UI): start page must be a path");
    expect(alert).toHaveTextContent("Connection 2 (SSH): port must be 1–65535.");
    expect(onSubmit).not.toHaveBeenCalled();

    await userEvent.clear(screen.getByLabelText("Host"));
    await userEvent.type(screen.getByLabelText("Host"), "192.168.1.1");
    await userEvent.clear(within(row).getByLabelText("Start page"));
    await userEvent.type(within(row).getByLabelText("Start page"), "login");
    await userEvent.clear(within(second).getByLabelText("Port"));
    await userEvent.type(within(second).getByLabelText(/Advanced options/), "[[1]");
    await userEvent.click(screen.getByRole("button", { name: "Create device" }));
    expect(screen.getByRole("alert")).toHaveTextContent("options must be a JSON object");

    await userEvent.clear(within(second).getByLabelText(/Advanced options/));
    await userEvent.click(screen.getByRole("button", { name: "Create device" }));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({
      connections: [
        { protocol: "web", port: 443, options: { scheme: "https", startPage: "/login" } },
        { protocol: "ssh", options: {} },
      ],
    });
  });

  it("web address: paste a URL to fill scheme, host, port and start page; preview follows", async () => {
    const onSubmit = vi.fn();
    render(<DeviceForm groups={[]} credentials={[]} onSubmit={onSubmit} />);
    await userEvent.type(screen.getByLabelText("Name"), "dash");
    await userEvent.type(screen.getByLabelText("Host"), "10.10.9.175");
    const row = screen.getByTestId("connection-row");
    await userEvent.selectOptions(within(row).getByLabelText("Protocol 1"), "Web UI");
    // Defaults: https, device host, port placeholder 443.
    expect(within(row).getByLabelText("Port")).toHaveAttribute("placeholder", "443");
    expect(within(row).getByTestId("web-start-preview")).toHaveTextContent(
      "Opens: https://10.10.9.175/",
    );

    await userEvent.type(
      within(row).getByLabelText("Or paste a full URL"),
      "http://10.10.9.175:3001/ui/#/dashboard{Enter}",
    );
    expect(within(row).getByLabelText("Scheme")).toHaveValue("http");
    expect(within(row).getByLabelText("Port")).toHaveValue("3001");
    // Same host as the device: the override stays empty.
    expect(within(row).getByLabelText("Host (optional)")).toHaveValue("");
    expect(within(row).getByLabelText("Start page")).toHaveValue("/ui/#/dashboard");
    expect(within(row).getByTestId("web-start-preview")).toHaveTextContent(
      "Opens: http://10.10.9.175:3001/ui/#/dashboard",
    );
    // The advanced JSON shows the same values (one source of truth).
    expect(within(row).getByLabelText(/Advanced options/)).toHaveValue(
      JSON.stringify({ scheme: "http", startPage: "/ui/#/dashboard" }, null, 2),
    );

    await userEvent.click(screen.getByRole("button", { name: "Create device" }));
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({
      connections: [
        { protocol: "web", port: 3001, options: { scheme: "http", startPage: "/ui/#/dashboard" } },
      ],
    });
  });

  it("web address: switching scheme moves a default port between 80 and 443 but keeps a chosen one", async () => {
    render(<DeviceForm groups={[]} credentials={[]} onSubmit={vi.fn()} />);
    await userEvent.type(screen.getByLabelText("Host"), "router.lan");
    const row = screen.getByTestId("connection-row");
    await userEvent.selectOptions(within(row).getByLabelText("Protocol 1"), "Web UI");
    await userEvent.type(within(row).getByLabelText("Port"), "443");
    await userEvent.selectOptions(within(row).getByLabelText("Scheme"), "http://");
    expect(within(row).getByLabelText("Port")).toHaveValue("");
    expect(within(row).getByLabelText("Port")).toHaveAttribute("placeholder", "80");
    expect(within(row).getByTestId("web-start-preview")).toHaveTextContent(
      "Opens: http://router.lan/",
    );
    await userEvent.type(within(row).getByLabelText("Port"), "8080");
    await userEvent.selectOptions(within(row).getByLabelText("Scheme"), "https://");
    expect(within(row).getByLabelText("Port")).toHaveValue("8080");
    expect(within(row).getByTestId("web-start-preview")).toHaveTextContent(
      "Opens: https://router.lan:8080/",
    );
    await userEvent.type(within(row).getByLabelText("Or paste a full URL"), "ftp://x/");
    await userEvent.click(within(row).getByRole("button", { name: "Fill in" }));
    expect(within(row).getByRole("status")).toHaveTextContent("not an http:// or https://");
  });

  it("web address: an older single-URL connection opens split into the fields", () => {
    const device: Device = {
      id: "0190a0a0-0000-7000-8000-000000000221",
      name: "dash",
      host: "10.10.9.175",
      tags: [],
      groupId: null,
      osType: "linux",
      notes: null,
      favorite: false,
      createdAt: "2026-11-01T00:00:00.000Z",
      updatedAt: "2026-11-01T00:00:00.000Z",
      connections: [
        {
          id: "0190a0a0-0000-7000-8000-000000000222",
          deviceId: "0190a0a0-0000-7000-8000-000000000221",
          protocol: "web",
          port: 443,
          credentialId: null,
          signIn: "shared",
          adUsernameFormat: null,
          adDomain: null,
          options: { url: "http://10.10.9.175:3001/login", hostHeader: "dashboard" },
          createdAt: "2026-11-01T00:00:00.000Z",
        },
      ],
    };
    render(<DeviceForm initial={device} groups={[]} credentials={[]} onSubmit={vi.fn()} />);
    const row = screen.getByTestId("connection-row");
    expect(within(row).getByLabelText("Port")).toHaveValue("3001");
    expect(within(row).getByLabelText("Scheme")).toHaveValue("http");
    expect(within(row).getByLabelText("Start page")).toHaveValue("/login");
    expect(within(row).getByLabelText<HTMLTextAreaElement>(/Advanced options/).value).not.toContain(
      '"url"',
    );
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
          signIn: "shared",
          adUsernameFormat: null,
          adDomain: null,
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
          signIn: "shared",
          adUsernameFormat: null,
          adDomain: null,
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
    await userEvent.type(screen.getByLabelText("Host"), "192.168.1.50");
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
            signIn: "shared",
            adUsernameFormat: null,
            adDomain: null,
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
        connections: [
          {
            protocol: "telnet",
            credentialId: null,
            signIn: "shared",
            adUsernameFormat: null,
            adDomain: null,
            options: { fontSize: 14 },
          },
        ],
      }),
    );
  });

  it("saves a new RDP/VNC/Telnet connection with the default engine shown in the form", async () => {
    const onSubmit = vi.fn();
    render(
      <StrictMode>
        <DeviceForm groups={[]} credentials={[]} onSubmit={onSubmit} defaultEngine="pitika" />
      </StrictMode>,
    );
    await userEvent.type(screen.getByLabelText("Name"), "testPC");
    await userEvent.type(screen.getByLabelText("Host"), "10.10.9.220");
    const row = screen.getByTestId("connection-row");
    await userEvent.selectOptions(within(row).getByLabelText("Protocol 1"), "rdp");
    expect(within(row).getByLabelText("Engine")).toHaveValue("pitika");
    await userEvent.click(screen.getByRole("button", { name: "Create device" }));
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({
      connections: [{ protocol: "rdp", options: { engine: "pitika" } }],
    });
  });

  it("uses Classic for new connections when that is the default, and leaves SSH alone", async () => {
    const onSubmit = vi.fn();
    render(<DeviceForm groups={[]} credentials={[]} onSubmit={onSubmit} defaultEngine="classic" />);
    await userEvent.type(screen.getByLabelText("Name"), "sw");
    await userEvent.type(screen.getByLabelText("Host"), "10.0.0.3");
    await userEvent.click(screen.getByRole("button", { name: "Add connection" }));
    const rows = screen.getAllByTestId("connection-row");
    await userEvent.selectOptions(
      within(rows[1] as HTMLElement).getByLabelText("Protocol 2"),
      "vnc",
    );
    expect(within(rows[1] as HTMLElement).getByLabelText("Engine")).toHaveValue("classic");
    await userEvent.click(screen.getByRole("button", { name: "Create device" }));
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({
      connections: [
        { protocol: "ssh", options: {} },
        { protocol: "vnc", options: { engine: "classic" } },
      ],
    });
  });

  it("keeps an existing connection without the Engine option on Classic when saved", async () => {
    const device: Device = {
      id: "0190a0a0-0000-7000-8000-000000000202",
      name: "old-rdp",
      host: "10.0.0.9",
      tags: [],
      groupId: null,
      osType: "windows",
      notes: null,
      favorite: false,
      createdAt: "2026-11-28T10:00:00.000Z",
      updatedAt: "2026-11-28T10:00:00.000Z",
      connections: [
        {
          id: "0190a0a0-0000-7000-8000-000000000402",
          deviceId: "0190a0a0-0000-7000-8000-000000000202",
          protocol: "rdp",
          port: 3389,
          credentialId: null,
          signIn: "shared",
          adUsernameFormat: null,
          adDomain: null,
          options: {},
          createdAt: "2026-11-28T10:00:00.000Z",
        },
      ],
    };
    const onSubmit = vi.fn();
    render(
      <DeviceForm
        initial={device}
        groups={[]}
        credentials={[]}
        onSubmit={onSubmit}
        defaultEngine="pitika"
      />,
    );
    expect(screen.getByLabelText("Engine")).toHaveValue("classic");
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
    const saved = onSubmit.mock.calls[0]?.[0] as { connections: { options: object }[] };
    expect(saved.connections[0]?.options).not.toHaveProperty("engine");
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
