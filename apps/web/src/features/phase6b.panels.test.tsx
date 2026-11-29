import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode, useState } from "react";
import type { ReactElement } from "react";
import type { MeResponse, Recording, Role, Scan } from "@pitikaconsole/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionContext } from "../lib/session";
import { useWorkspaceStore } from "../stores/workspace";
import { adminSession, mockApi } from "../test/fakeApi";
import { AuditPanel } from "./admin/AuditPanel";
import { recordingIdOf } from "./recordings/links";
import { DiscoveryPanel } from "./discovery/DiscoveryPanel";
import { ImportPanel } from "./import/ImportPanel";
import { ProtocolOptionsFields } from "./inventory/ProtocolOptionsFields";
import { RecordingsPanel } from "./recordings/RecordingsPanel";

const USER = "0190a0a0-0000-7000-8000-0000000000aa";
const SCAN = "0190a0a0-0000-7000-8000-000000000a01";
const REC = "0190a0a0-0000-7000-8000-000000000b01";
const DEVICE = "0190a0a0-0000-7000-8000-000000000301";

const as = (role: Role): MeResponse => ({
  ...adminSession,
  user: { ...adminSession.user, role, username: role },
});

function renderWith(ui: ReactElement, role: Role = "admin") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <SessionContext.Provider value={as(role)}>{ui}</SessionContext.Provider>
    </QueryClientProvider>,
  );
}

const settingsBody = {
  settings: {
    recordings: {
      mode: "per-connection",
      retentionDays: 30,
      storage: { type: "staging" },
      maxRecordingMb: null,
      maxTotalMb: null,
    },
    discovery: { allowPublicRanges: false },
    security: {
      vaultIdleMinutes: null,
      loginPasswordPolicy: "moderate",
      masterPasswordPolicy: "moderate",
    },
  },
  recording: {
    sshAvailable: true,
    remoteAvailable: false,
    hint: "Set PITIKA_ENGINE_RECORDING_DIR and PITIKA_RECORDING_LOCAL_DIR to record RDP/VNC/Telnet.",
    maxRecordingMb: 100,
    maxTotalMb: 10240,
    defaultMaxRecordingMb: 100,
    defaultMaxTotalMb: 10240,
    stagingDir: "/srv/pitika/data/recordings",
    remoteStagingDir: null,
    smbAvailable: false,
    smbHint: "Install once on the server: sudo apt install smbclient",
    pendingTransfers: 0,
    failedTransfers: 0,
  },
  discovery: { maxHosts: 1024, defaultPorts: [22, 80, 3389] },
  security: { vaultIdleMinutes: 15, defaultVaultIdleMinutes: 15 },
};

const doneScan: Scan = {
  id: SCAN,
  target: "192.168.77.0/30",
  ports: [22, 80, 3389],
  state: "done",
  phase: "done",
  total: 2,
  scanned: 2,
  userId: USER,
  username: "admin",
  startedAt: "2026-11-29T09:00:00.000Z",
  finishedAt: "2026-11-29T09:00:05.000Z",
  error: null,
  hosts: [
    {
      ip: "192.168.77.1",
      hostname: null,
      openPorts: [80],
      alive: true,
      sshBanner: null,
      httpTitle: "Router",
      httpServer: null,
      httpScheme: "http",
      httpPort: 80,
      osGuess: null,
      existingDevices: [],
    },
    {
      ip: "192.168.77.2",
      hostname: "nmsserver.lan",
      openPorts: [22],
      alive: true,
      sshBanner: "SSH-2.0-OpenSSH_9.6p1 Ubuntu-3ubuntu13",
      httpTitle: null,
      httpServer: null,
      httpScheme: null,
      httpPort: null,
      osGuess: "linux",
      existingDevices: [{ id: DEVICE, name: "nmsserver" }],
    },
  ],
};

const recording = (extra: Partial<Recording> = {}): Recording => ({
  id: REC,
  sessionId: "0190a0a0-0000-7000-8000-000000000c01",
  protocol: "ssh",
  format: "asciicast",
  userId: USER,
  username: "operator",
  deviceId: DEVICE,
  deviceName: "nmsserver",
  connectionId: null,
  host: "192.168.77.129",
  startedAt: "2026-11-29T09:00:00.000Z",
  endedAt: "2026-11-29T09:01:00.000Z",
  sizeBytes: 2048,
  status: "complete",
  storageType: "staging",
  storageLabel: "Built-in folder",
  transfer: "stored",
  transferError: null,
  ...extra,
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Discovery panel", () => {
  it("scans, marks hosts already in inventory and adds the chosen ones", async () => {
    let startBody: unknown;
    let commitBody: unknown;
    mockApi({
      "GET /api/v1/settings": settingsBody,
      "GET /api/v1/groups": { items: [] },
      "GET /api/v1/discovery/scans": { items: [] },
      "POST /api/v1/discovery/scans": (body: unknown) => {
        startBody = body;
        return { status: 201, body: doneScan };
      },
      [`GET /api/v1/discovery/scans/${SCAN}`]: doneScan,
      "POST /api/v1/import/commit": (body: unknown) => {
        commitBody = body;
        return {
          body: {
            dryRun: false,
            created: [{ id: DEVICE, name: "192.168.77.1", host: "192.168.77.1" }],
            skipped: [],
            groupsCreated: ["Discovered"],
          },
        };
      },
    });
    renderWith(<DiscoveryPanel />, "operator");
    await waitFor(() => {
      expect(screen.getByLabelText("Ports")).toHaveValue("22, 80, 3389");
    });
    await userEvent.type(screen.getByLabelText("Range"), "192.168.77.0/30");
    await userEvent.click(screen.getByRole("button", { name: "Scan" }));
    const results = await screen.findByRole("region", { name: "Scan results" });
    expect(startBody).toMatchObject({ target: "192.168.77.0/30", reverseDns: true, hints: true });
    // Default ports are the server's; they are not sent back.
    expect(startBody).not.toHaveProperty("ports");
    expect(within(results).getByText(/Router/)).toBeInTheDocument();
    expect(within(results).getByText(/In inventory/)).toBeInTheDocument();

    await userEvent.click(within(results).getByRole("checkbox", { name: "Select 192.168.77.1" }));
    await userEvent.click(within(results).getByRole("button", { name: "Add 1 as devices" }));
    await screen.findByText(/Added 1 device/);
    expect(commitBody).toMatchObject({
      source: "discovery",
      skipDuplicates: true,
      devices: [
        {
          name: "192.168.77.1",
          host: "192.168.77.1",
          group: "Discovered",
          connections: [{ protocol: "web", port: 80 }],
        },
      ],
    });
  });

  it("is closed to viewers", () => {
    mockApi({});
    renderWith(<DiscoveryPanel />, "viewer");
    expect(screen.getByText(/needs the operator or admin role/)).toBeInTheDocument();
    expect(screen.queryByLabelText("Range")).not.toBeInTheDocument();
  });
});

describe("Import panel", () => {
  it("previews pasted text, lets a credential be picked, dry-runs and imports", async () => {
    const bodies: unknown[] = [];
    const CRED = "0190a0a0-0000-7000-8000-000000000d01";
    mockApi({
      "GET /api/v1/groups": { items: [] },
      "GET /api/v1/credentials": {
        items: [
          {
            id: CRED,
            label: "nms login",
            username: "nmsadmin",
            secretType: "password",
            hasPassphrase: false,
            createdAt: "2026-11-28T10:00:00.000Z",
            updatedAt: "2026-11-28T10:00:00.000Z",
          },
        ],
      },
      "POST /api/v1/import/preview": (body: unknown) => {
        bodies.push(body);
        return {
          body: {
            format: "ssh-config",
            skippedPasswords: 0,
            notices: ["Ignored 1 wildcard Host pattern(s)."],
            rows: [
              {
                key: "r1",
                name: "nms",
                host: "192.168.77.129",
                group: null,
                osType: "linux",
                tags: [],
                favorite: false,
                notes: null,
                source: "pasted text line 1",
                connections: [
                  {
                    protocol: "ssh",
                    port: 22,
                    options: {},
                    username: "nmsadmin",
                    credentialId: null,
                  },
                ],
                errors: [],
                warnings: [],
                duplicateOf: null,
                duplicateInImport: false,
              },
              {
                key: "r2",
                name: "broken",
                host: "",
                group: null,
                osType: "other",
                tags: [],
                favorite: false,
                notes: null,
                source: "pasted text line 5",
                connections: [],
                errors: ["Host is missing"],
                warnings: [],
                duplicateOf: null,
                duplicateInImport: false,
              },
            ],
          },
        };
      },
      "POST /api/v1/import/commit": (body: unknown) => {
        bodies.push(body);
        const dryRun = (body as { dryRun: boolean }).dryRun;
        return {
          body: {
            dryRun,
            created: [{ id: dryRun ? null : DEVICE, name: "nms", host: "192.168.77.129" }],
            skipped: [],
            groupsCreated: [],
          },
        };
      },
    });
    renderWith(<ImportPanel />, "operator");
    await userEvent.selectOptions(screen.getByLabelText("Format"), "ssh-config");
    await userEvent.type(screen.getByLabelText("…or paste the text"), "Host nms");
    await userEvent.click(screen.getByRole("button", { name: "Preview" }));
    await screen.findByText(/Preview: 2 device/);
    expect(bodies[0]).toEqual({
      format: "ssh-config",
      files: [{ name: "pasted text", text: "Host nms" }],
    });
    expect(screen.getByText("Host is missing")).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "Include broken" })).toBeDisabled();
    expect(screen.getByText(/wildcard Host/)).toBeInTheDocument();

    await waitFor(() => {
      expect(screen.getByRole("option", { name: "nms login (nmsadmin)" })).toBeInTheDocument();
    });
    await userEvent.selectOptions(
      screen.getByRole("combobox", { name: "Credential for nms ssh" }),
      CRED,
    );
    await userEvent.click(screen.getByRole("button", { name: "Dry run" }));
    await screen.findByText(/Dry run \(nothing written\)/);
    await userEvent.click(screen.getByRole("button", { name: "Import 1" }));
    await screen.findByText(/^Added/);
    const commit = bodies[2] as { dryRun: boolean; devices: Record<string, unknown>[] };
    expect(commit.dryRun).toBe(false);
    expect(commit.devices).toHaveLength(1);
    const device = commit.devices[0] as Record<string, unknown>;
    // Preview-only fields are stripped before the commit.
    expect(device).not.toHaveProperty("key");
    expect(device).not.toHaveProperty("errors");
    expect(device).not.toHaveProperty("duplicateOf");
    expect(device.connections).toEqual([
      { protocol: "ssh", port: 22, options: {}, username: "nmsadmin", credentialId: CRED },
    ]);
  });

  it("offers the CSV template and is closed to viewers", async () => {
    mockApi({ "GET /api/v1/groups": { items: [] }, "GET /api/v1/credentials": { items: [] } });
    const createUrl = vi.fn(() => "blob:template");
    vi.stubGlobal(
      "URL",
      Object.assign(URL, { createObjectURL: createUrl, revokeObjectURL: vi.fn() }),
    );
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => undefined);
    const { unmount } = renderWith(<ImportPanel />, "admin");
    expect(screen.getByRole("link", { name: "Export inventory CSV" })).toHaveAttribute(
      "href",
      "/api/v1/export?format=csv",
    );
    await userEvent.click(screen.getByRole("button", { name: "CSV template" }));
    expect(createUrl).toHaveBeenCalledOnce();
    expect(click).toHaveBeenCalledOnce();
    unmount();
    renderWith(<ImportPanel />, "viewer");
    expect(screen.getByText(/needs the operator or admin role/)).toBeInTheDocument();
  });
});

describe("Recordings panel", () => {
  it("lets admins delete and change settings; operators only play and download", async () => {
    const deleted: string[] = [];
    mockApi({
      "GET /api/v1/settings": settingsBody,
      "GET /api/v1/recordings": { items: [recording()] },
      "GET /api/v1/devices": { items: [] },
      "GET /api/v1/users": { items: [] },
      [`DELETE /api/v1/recordings/${REC}`]: () => {
        deleted.push(REC);
        return { status: 204 };
      },
    });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const { unmount } = renderWith(<RecordingsPanel />, "admin");
    await screen.findByText("nmsserver");
    expect(screen.getByRole("region", { name: "Recording settings" })).toBeInTheDocument();
    expect(screen.getByText(/PITIKA_ENGINE_RECORDING_DIR/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => {
      expect(deleted).toEqual([REC]);
    });
    unmount();

    renderWith(<RecordingsPanel />, "operator");
    await screen.findByText("nmsserver");
    expect(screen.queryByRole("button", { name: "Delete" })).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Recording settings" })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Download" })).toHaveAttribute(
      "href",
      `/api/v1/recordings/${REC}/file`,
    );
    const openPanel = vi.fn();
    useWorkspaceStore.setState({ openPanel });
    await userEvent.click(screen.getByRole("button", { name: "Play" }));
    expect(openPanel).toHaveBeenCalledWith(
      expect.objectContaining({ id: `recording:${REC}`, component: "recording" }),
    );
  });

  it("chooses a folder, creates it, saves it, and retries a failed move", async () => {
    const bodies: unknown[] = [];
    const retried: string[] = [];
    let saved: unknown;
    mockApi({
      "GET /api/v1/settings": settingsBody,
      "GET /api/v1/recordings": {
        items: [
          recording({
            storageType: "smb",
            storageLabel: "\\\\nas\\rec",
            transfer: "failed",
            transferError: "The SMB server refused the login",
          }),
        ],
      },
      "GET /api/v1/devices": { items: [] },
      "GET /api/v1/users": { items: [] },
      "POST /api/v1/recording-storage/browse": (body: unknown) => {
        bodies.push(body);
        return {
          body: {
            path: "/srv",
            parent: "/",
            entries: [{ name: "pitika", path: "/srv/pitika" }],
            truncated: false,
          },
        };
      },
      "POST /api/v1/recording-storage/mkdir": (body: unknown) => {
        bodies.push(body);
        return {
          body: {
            ok: true,
            exists: true,
            writable: true,
            freeBytes: 5 * 1024 ** 3,
            message: "Ready: the folder exists and PitikaConsole can write to it.",
            code: null,
            location: "Folder /srv/pitika",
            hostKey: null,
          },
        };
      },
      "PUT /api/v1/settings": (body: unknown) => {
        saved = body;
        return { body: settingsBody };
      },
      [`POST /api/v1/recordings/${REC}/retry`]: () => {
        retried.push(REC);
        return { body: recording({ transfer: "pending" }) };
      },
    });
    renderWith(<RecordingsPanel />, "admin");
    await screen.findByText("nmsserver");
    const section = screen.getByRole("region", { name: "Recording storage" });
    expect(within(section).getByText(/sudo apt install smbclient/)).toBeInTheDocument();
    expect(screen.getByText(/move failed: The SMB server refused the login/)).toBeInTheDocument();
    await userEvent.selectOptions(
      within(section).getByLabelText("Keep finished recordings in"),
      "local",
    );
    await userEvent.click(within(section).getByRole("button", { name: "Browse…" }));
    await userEvent.click(await screen.findByRole("button", { name: "pitika/" }));
    await userEvent.click(screen.getByRole("button", { name: "Use this folder" }));
    expect(within(section).getByLabelText("Folder (full path on the server)")).toHaveValue("/srv");
    const field = within(section).getByLabelText("Folder (full path on the server)");
    await userEvent.clear(field);
    await userEvent.type(field, "/srv/pitika");
    await userEvent.click(within(section).getByRole("button", { name: "Create folder" }));
    expect(await within(section).findByRole("status")).toHaveTextContent(/Free space: 5/);
    expect(bodies).toContainEqual({ target: { type: "local", path: "/srv/pitika" } });
    await userEvent.click(within(section).getByRole("button", { name: "Save location" }));
    await waitFor(() => {
      expect(saved).toEqual({ recordings: { storage: { type: "local", path: "/srv/pitika" } } });
    });
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => {
      expect(retried).toEqual([REC]);
    });
  });

  it("shows the SFTP host key and trusts it on request", async () => {
    const trusted: unknown[] = [];
    let checks = 0;
    const CONN = "0190a0a0-0000-7000-8000-000000000401";
    mockApi({
      "GET /api/v1/settings": settingsBody,
      "GET /api/v1/recordings": { items: [] },
      "GET /api/v1/users": { items: [] },
      "GET /api/v1/devices": {
        items: [
          {
            id: DEVICE,
            name: "backup",
            host: "192.168.77.30",
            osType: "linux",
            groupId: null,
            tags: [],
            notes: null,
            favorite: false,
            createdAt: "2026-11-29T09:00:00.000Z",
            updatedAt: "2026-11-29T09:00:00.000Z",
            connections: [
              {
                id: CONN,
                deviceId: DEVICE,
                protocol: "ssh",
                port: 22,
                credentialId: null,
                options: {},
                createdAt: "2026-11-29T09:00:00.000Z",
              },
            ],
          },
        ],
      },
      "POST /api/v1/recording-storage/check": () => {
        checks += 1;
        return {
          body:
            checks === 1
              ? {
                  ok: false,
                  exists: false,
                  writable: false,
                  freeBytes: null,
                  message: "This server's host key isn't trusted yet.",
                  code: "hostkey_unknown",
                  location: "SFTP backup:/srv/rec",
                  hostKey: {
                    host: "192.168.77.30",
                    port: 22,
                    algorithm: "ssh-ed25519",
                    fingerprint: "SHA256:abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG",
                  },
                }
              : {
                  ok: true,
                  exists: true,
                  writable: true,
                  freeBytes: null,
                  message: "Ready.",
                  code: null,
                  location: "SFTP backup:/srv/rec",
                  hostKey: null,
                },
        };
      },
      "POST /api/v1/recording-storage/trust-host-key": (body: unknown) => {
        trusted.push(body);
        return { body: { ok: true } };
      },
    });
    renderWith(<RecordingsPanel />, "admin");
    const section = await screen.findByRole("region", { name: "Recording storage" });
    await userEvent.selectOptions(
      within(section).getByLabelText("Keep finished recordings in"),
      "sftp",
    );
    await userEvent.selectOptions(
      await within(section).findByLabelText("SSH connection"),
      await within(section).findByRole("option", { name: /backup/ }),
    );
    const folder = within(section).getByLabelText("Folder on that server");
    await userEvent.clear(folder);
    await userEvent.type(folder, "/srv/rec");
    await userEvent.click(within(section).getByRole("button", { name: "Test" }));
    expect(await within(section).findByText(/SHA256:abcdefghij/)).toBeInTheDocument();
    await userEvent.click(within(section).getByRole("button", { name: "Trust this key" }));
    await waitFor(() => {
      expect(trusted).toEqual([
        { connectionId: CONN, fingerprint: "SHA256:abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG" },
      ]);
    });
    expect(await within(section).findByRole("status")).toHaveTextContent("Ready.");
  });

  it("shows nothing to viewers", () => {
    mockApi({});
    renderWith(<RecordingsPanel />, "viewer");
    expect(screen.getByText(/need the operator or admin role/)).toBeInTheDocument();
  });
});

function RecordHarness({ protocol }: { protocol: "ssh" | "rdp" | "vnc" | "telnet" }) {
  const [json, setJson] = useState("{}");
  return (
    <>
      <ProtocolOptionsFields protocol={protocol} optionsJson={json} onChange={setJson} />
      <output data-testid="json">{json}</output>
    </>
  );
}

describe("Record sessions option", () => {
  it.each(["ssh", "rdp", "vnc", "telnet"] as const)("admins can turn it on for %s", async (p) => {
    renderWith(<RecordHarness protocol={p} />, "admin");
    const box = screen.getByRole("checkbox", { name: /Record sessions/ });
    expect(box).toBeEnabled();
    await userEvent.click(box);
    expect(screen.getByTestId("json").textContent).toContain('"record": true');
    await userEvent.click(box);
    expect(screen.getByTestId("json").textContent).not.toContain("record");
  });

  it("is read-only for operators and safe without a session", () => {
    renderWith(<RecordHarness protocol="ssh" />, "operator");
    expect(screen.getByRole("checkbox", { name: /Record sessions/ })).toBeDisabled();
    expect(screen.getByText("Only admins can change this.")).toBeInTheDocument();
  });
});

describe("Audit rows with recordings", () => {
  it("finds the recording id only in a well-formed detail", () => {
    expect(recordingIdOf({ recording: REC })).toBe(REC);
    expect(recordingIdOf({ recording: "../etc/passwd" })).toBeNull();
    expect(recordingIdOf(null)).toBeNull();
    expect(recordingIdOf("x")).toBeNull();
  });

  it("opens the replay from a session.close row", async () => {
    mockApi({
      "GET /api/v1/users": { items: [] },
      "GET /api/v1/devices": { items: [] },
      "GET /api/v1/audit": {
        items: [
          {
            id: "0190a0a0-0000-7000-8000-000000000901",
            ts: "2026-11-29T05:00:00.000Z",
            userId: USER,
            username: "admin",
            deviceId: DEVICE,
            protocol: "ssh",
            action: "session.close",
            result: "success",
            target: null,
            detail: { recording: REC },
            clientIp: "127.0.0.1",
          },
        ],
        nextCursor: null,
      },
    });
    const openPanel = vi.fn();
    useWorkspaceStore.setState({ openPanel });
    renderWith(<AuditPanel />, "admin");
    await userEvent.click(await screen.findByRole("button", { name: "Play recording" }));
    expect(openPanel).toHaveBeenCalledWith(
      expect.objectContaining({ id: `recording:${REC}`, component: "recording" }),
    );
  });
});

describe("StrictMode", () => {
  it("mounts the new pages twice without errors or duplicate requests piling up", async () => {
    const fetchMock = mockApi({
      "GET /api/v1/settings": settingsBody,
      "GET /api/v1/groups": { items: [] },
      "GET /api/v1/credentials": { items: [] },
      "GET /api/v1/discovery/scans": { items: [] },
      "GET /api/v1/recordings": { items: [recording()] },
      "GET /api/v1/devices": { items: [] },
      "GET /api/v1/users": { items: [] },
    });
    const errors = vi.spyOn(console, "error");
    renderWith(
      <StrictMode>
        <DiscoveryPanel />
        <ImportPanel />
        <RecordingsPanel />
      </StrictMode>,
      "admin",
    );
    await screen.findByText("nmsserver");
    expect(screen.getByRole("heading", { name: "Network discovery" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Import devices" })).toBeInTheDocument();
    expect(errors).not.toHaveBeenCalled();
    // Both pages share one settings query (StrictMode may fetch it twice, never more).
    const settingsCalls = fetchMock.mock.calls.filter(
      ([url]) => typeof url === "string" && url.endsWith("/api/v1/settings"),
    );
    expect(settingsCalls.length).toBeLessThanOrEqual(2);
  });
});
