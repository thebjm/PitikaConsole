import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import type { ReactElement } from "react";
import type {
  MeResponse,
  Role,
  Scan,
  VulnEngineStatus,
  VulnScan,
  VulnScanDetail,
} from "@pitikaconsole/shared";
import { DEFAULT_VULN_SETTINGS } from "@pitikaconsole/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionContext } from "../../lib/session";
import { useWorkspaceStore } from "../../stores/workspace";
import { adminSession, mockApi } from "../../test/fakeApi";
import { DiscoveryPanel } from "../discovery/DiscoveryPanel";
import { VulnScanPanel } from "./VulnScanPanel";
import { VulnScanResultPanel } from "./VulnScanResultPanel";
import type { VulnScanResultPanelParams } from "./VulnScanResultPanel";
import type { IDockviewPanelProps } from "dockview-react";
import { useVulnDraftStore } from "./vulnDraft";

const USER = "0190a0a0-0000-7000-8000-0000000000aa";
const VSCAN = "0190a0a0-0000-7000-8000-000000000e01";
const DEVICE = "0190a0a0-0000-7000-8000-000000000301";

const as = (role: Role): MeResponse => ({
  ...adminSession,
  user: { ...adminSession.user, role, username: role },
});

function renderWith(ui: ReactElement, role: Role = "admin") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <StrictMode>
      <QueryClientProvider client={client}>
        <SessionContext.Provider value={as(role)}>{ui}</SessionContext.Provider>
      </QueryClientProvider>
    </StrictMode>,
  );
}

const status = (extra: Partial<VulnEngineStatus> = {}): VulnEngineStatus => ({
  available: true,
  hint: null,
  engineVersion: "3.11.1",
  templatesVersion: "10.5.3",
  templatesSource: "bundled",
  templatesInstalledAt: null,
  updating: false,
  settings: DEFAULT_VULN_SETTINGS,
  allowPublicTargets: false,
  ...extra,
});

const scan = (extra: Partial<VulnScan> = {}): VulnScan => ({
  id: VSCAN,
  userId: USER,
  username: "operator",
  profile: "quick",
  severities: ["critical", "high"],
  tags: [],
  excludeTags: ["dos"],
  includeIntrusive: false,
  rateLimit: 50,
  concurrency: 10,
  targets: [{ label: "192.168.77.1", deviceId: null, address: "192.168.77.1", ports: [80] }],
  state: "done",
  phase: "done",
  percent: 100,
  requests: 10,
  totalRequests: 10,
  counts: { critical: 1, high: 0, medium: 0, low: 0, info: 0, unknown: 0 },
  engineVersion: "3.11.1",
  templatesVersion: "10.5.3",
  startedAt: "2026-11-29T09:00:00.000Z",
  finishedAt: "2026-11-29T09:03:00.000Z",
  error: null,
  ...extra,
});

const detail: VulnScanDetail = {
  ...scan(),
  findingsTruncated: false,
  findings: [
    {
      id: "0190a0a0-0000-7000-8000-000000000f01",
      scanId: VSCAN,
      severity: "critical",
      templateId: "CVE-2021-41773",
      name: "Apache 2.4.49 - Path Traversal",
      type: "http",
      host: "192.168.77.1",
      port: 80,
      matchedAt: "http://192.168.77.1/cgi-bin/x",
      matcherName: null,
      cveIds: ["CVE-2021-41773"],
      cweIds: ["CWE-22"],
      cvssScore: 9.8,
      description: "Path traversal.",
      remediation: "Upgrade to 2.4.51.",
      references: ["https://nvd.nist.gov/vuln/detail/CVE-2021-41773"],
      tags: ["cve"],
      extracted: [],
      foundAt: "2026-11-29T09:01:00.000Z",
    },
  ],
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  useVulnDraftStore.setState({ addresses: [], version: 0 });
});

describe("Vulnerability scan panel", () => {
  it("greys the form out with the server's hint when the engine is missing", async () => {
    mockApi({
      "GET /api/v1/vulnscan/status": status({
        available: false,
        engineVersion: null,
        templatesVersion: null,
        templatesSource: null,
        hint: "Install nuclei and set PITIKA_NUCLEI_PATH",
      }),
      "GET /api/v1/vulnscan/scans": { items: [] },
      "GET /api/v1/devices": { items: [] },
    });
    renderWith(<VulnScanPanel />, "operator");
    const box = await screen.findByTestId("vuln-unavailable");
    expect(box).toHaveTextContent("PITIKA_NUCLEI_PATH");
    expect(screen.getByRole("button", { name: /Start scan/ })).toBeDisabled();
    // Operators don't see the admin settings.
    expect(screen.queryByRole("region", { name: "Vulnerability scan settings" })).toBeNull();
  });

  it("takes hosts from discovery, needs the authorisation tick, starts and shows findings", async () => {
    let startBody: unknown;
    mockApi({
      "GET /api/v1/vulnscan/status": status(),
      "GET /api/v1/vulnscan/scans": { items: [] },
      "GET /api/v1/devices": {
        items: [
          {
            id: DEVICE,
            name: "nmsserver",
            host: "192.168.77.129",
            tags: [],
            groupId: null,
            osType: "linux",
            notes: null,
            favorite: false,
            createdAt: "2026-11-29T09:00:00.000Z",
            updatedAt: "2026-11-29T09:00:00.000Z",
            connections: [],
          },
        ],
      },
      "POST /api/v1/vulnscan/scans": (body: unknown) => {
        startBody = body;
        return { status: 201, body: scan({ state: "running", phase: "loading", percent: 0 }) };
      },
      [`GET /api/v1/vulnscan/scans/${VSCAN}`]: detail,
    });
    useVulnDraftStore.getState().setAddresses([{ host: "192.168.77.1", ports: [80] }]);
    renderWith(<VulnScanPanel />, "operator");
    expect(await screen.findByTestId("vuln-engine")).toHaveTextContent("nuclei-templates 10.5.3");
    const addresses = screen.getByRole("list", { name: "Addresses to scan" });
    expect(within(addresses).getByText("192.168.77.1")).toBeInTheDocument();
    await userEvent.click(await screen.findByRole("checkbox", { name: /nmsserver/ }));
    const start = screen.getByRole("button", { name: "Start scan of 2 targets" });
    expect(start).toBeDisabled();
    await userEvent.click(screen.getByRole("checkbox", { name: /authorised to test/ }));
    expect(start).toBeEnabled();
    await userEvent.click(start);
    await waitFor(() => {
      expect(startBody).toMatchObject({
        targets: [
          { kind: "device", deviceId: DEVICE },
          { kind: "address", host: "192.168.77.1", ports: [80] },
        ],
        profile: "quick",
        includeIntrusive: false,
        rateLimit: 50,
        concurrency: 10,
        authorised: true,
      });
    });
    const results = await screen.findByRole("region", { name: "Scan results" });
    expect(await within(results).findByText("Apache 2.4.49 - Path Traversal")).toBeInTheDocument();
    expect(within(results).getByText("CVE-2021-41773", { selector: "td" })).toBeInTheDocument();
    expect(within(results).getByRole("link", { name: "Export HTML" })).toHaveAttribute(
      "href",
      `/api/v1/vulnscan/scans/${VSCAN}/export?format=html`,
    );
    // No intrusive option unless an admin allowed it.
    expect(screen.queryByText(/Include intrusive checks/)).toBeNull();
  });

  it("shows admin settings and the intrusive option once allowed", async () => {
    let saved: unknown;
    mockApi({
      "GET /api/v1/vulnscan/status": status({
        settings: { ...DEFAULT_VULN_SETTINGS, allowIntrusive: true },
      }),
      "GET /api/v1/vulnscan/scans": { items: [scan()] },
      "GET /api/v1/devices": { items: [] },
      "PUT /api/v1/vulnscan/settings": (body: unknown) => {
        saved = body;
        return { body: status({ settings: { ...DEFAULT_VULN_SETTINGS, onlineUpdates: true } }) };
      },
    });
    renderWith(<VulnScanPanel />, "admin");
    const section = await screen.findByRole("region", { name: "Vulnerability scan settings" });
    expect(screen.getByText(/Include intrusive checks/)).toBeInTheDocument();
    expect(within(section).getByRole("button", { name: "Update checks" })).toBeDisabled();
    await userEvent.click(within(section).getByRole("checkbox", { name: /online updates/ }));
    expect(saved).toEqual({ onlineUpdates: true });
    await waitFor(() => {
      expect(within(section).getByRole("button", { name: "Update checks" })).toBeEnabled();
    });
    expect(screen.getByRole("region", { name: "Scan history" })).toHaveTextContent("192.168.77.1");
  });

  it("uploads a templates archive through a Choose file button, then an explicit Upload", async () => {
    let uploads = 0;
    mockApi({
      "GET /api/v1/vulnscan/status": status(),
      "GET /api/v1/vulnscan/scans": { items: [] },
      "GET /api/v1/devices": { items: [] },
      "POST /api/v1/vulnscan/templates/upload": () => {
        uploads += 1;
        return { body: status({ templatesSource: "uploaded", templatesVersion: "10.6.0" }) };
      },
    });
    renderWith(<VulnScanPanel />, "admin");
    const section = await screen.findByRole("region", { name: "Vulnerability scan settings" });
    const choose = within(section).getByRole("button", {
      name: "Choose file: Upload templates archive",
    });
    expect(choose).toBeEnabled();
    expect(within(section).getByTestId("vuln-templates-file-selected")).toHaveTextContent(
      "No file chosen",
    );
    const input = within(section).getByLabelText("Upload templates archive");
    const click = vi.spyOn(input, "click");
    await userEvent.click(choose);
    expect(click).toHaveBeenCalled();

    await userEvent.upload(input, new File(["x"], "notes.txt"), { applyAccept: false });
    expect(within(section).getByRole("alert")).toHaveTextContent(/\.tar\.gz or \.tgz/);
    expect(within(section).queryByRole("button", { name: "Upload" })).toBeNull();

    await userEvent.upload(
      input,
      new File([new Uint8Array(2048)], "nuclei-templates-10.6.0.tar.gz"),
    );
    expect(within(section).getByTestId("vuln-templates-file-selected")).toHaveTextContent(
      "nuclei-templates-10.6.0.tar.gz (2.0 KB)",
    );
    expect(uploads).toBe(0);
    await userEvent.click(within(section).getByRole("button", { name: "Remove" }));
    expect(within(section).getByTestId("vuln-templates-file-selected")).toHaveTextContent(
      "No file chosen",
    );

    await userEvent.upload(input, new File([new Uint8Array(10)], "templates.tgz"));
    await userEvent.click(within(section).getByRole("button", { name: "Upload" }));
    expect(await within(section).findByRole("status")).toHaveTextContent("Templates uploaded");
    expect(uploads).toBe(1);
    expect(within(section).getByTestId("vuln-templates-file-selected")).toHaveTextContent(
      "No file chosen",
    );
  });

  it("opens a finished scan from History in its own results tab (button and row)", async () => {
    const many = Array.from({ length: 25 }, (_, i) => ({
      label: `192.168.77.${String(i + 10)}`,
      deviceId: null,
      address: `192.168.77.${String(i + 10)}`,
      ports: [80],
    }));
    mockApi({
      "GET /api/v1/vulnscan/status": status(),
      "GET /api/v1/vulnscan/scans": { items: [scan({ targets: many })] },
      "GET /api/v1/devices": { items: [] },
    });
    const openPanel = vi.fn();
    useWorkspaceStore.setState({ openPanel });
    renderWith(<VulnScanPanel />, "operator");
    const history = await screen.findByRole("region", { name: "Scan history" });
    // Long target lists are shortened, with the full list in the tooltip.
    const cell = await within(history).findByText("192.168.77.10, 192.168.77.11 +23 more");
    expect(cell).toHaveAttribute("title", expect.stringContaining("192.168.77.34"));
    const open = within(history).getByRole("button", { name: /Open results of/ });
    await userEvent.click(open);
    expect(openPanel).toHaveBeenCalledWith({
      id: `vulnscan-result:${VSCAN}`,
      component: "vulnscanResult",
      title: "Scan results · 192.168.77.10, 192.168.77.11 +23 more",
      params: { scanId: VSCAN, label: "192.168.77.10, 192.168.77.11 +23 more" },
    });
    openPanel.mockClear();
    await userEvent.click(within(history).getByText("quick"));
    expect(openPanel).toHaveBeenCalledWith(
      expect.objectContaining({ component: "vulnscanResult" }),
    );
  });

  it("shows why the history could not load instead of hiding it", async () => {
    mockApi({
      "GET /api/v1/vulnscan/status": status(),
      "GET /api/v1/vulnscan/scans": () => ({
        status: 500,
        body: { error: "internal", message: "History unavailable" },
      }),
      "GET /api/v1/devices": { items: [] },
    });
    renderWith(<VulnScanPanel />, "operator");
    const history = await screen.findByRole("region", { name: "Scan history" });
    expect(await within(history).findByRole("alert")).toBeInTheDocument();
  });

  it("is closed to viewers", () => {
    mockApi({});
    renderWith(<VulnScanPanel />, "viewer");
    expect(screen.getByText(/need the operator or admin role/)).toBeInTheDocument();
  });
});

describe("Discovery → vulnerability scan hand-over", () => {
  it("passes the selected hosts and their open ports and opens the tab", async () => {
    const doneScan: Scan = {
      id: "0190a0a0-0000-7000-8000-000000000a01",
      target: "192.168.77.0/30",
      ports: [22, 80],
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
          openPorts: [22, 80],
          alive: true,
          sshBanner: null,
          httpTitle: null,
          httpServer: null,
          httpScheme: null,
          httpPort: null,
          osGuess: null,
          existingDevices: [],
        },
      ],
    };
    mockApi({
      "GET /api/v1/settings": {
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
      },
      "GET /api/v1/groups": { items: [] },
      "GET /api/v1/discovery/scans": { items: [] },
      "POST /api/v1/discovery/scans": () => ({ status: 201, body: doneScan }),
      [`GET /api/v1/discovery/scans/${doneScan.id}`]: doneScan,
    });
    const openPanel = vi.fn();
    useWorkspaceStore.setState({ openPanel });
    renderWith(<DiscoveryPanel />, "operator");
    await userEvent.type(await screen.findByLabelText("Range"), "192.168.77.0/30");
    await userEvent.click(screen.getByRole("button", { name: "Scan" }));
    const results = await screen.findByRole("region", { name: "Scan results" });
    await userEvent.click(within(results).getByRole("checkbox", { name: "Select 192.168.77.1" }));
    await userEvent.click(
      within(results).getByRole("button", { name: "Vulnerability scan 1 selected" }),
    );
    expect(useVulnDraftStore.getState().addresses).toEqual([
      { host: "192.168.77.1", ports: [22, 80] },
    ]);
    expect(openPanel).toHaveBeenCalledWith(expect.objectContaining({ component: "vulnscan" }));
  });
});

const panelProps = (params: VulnScanResultPanelParams) =>
  ({ params }) as unknown as IDockviewPanelProps<VulnScanResultPanelParams>;

describe("Scan results tab", () => {
  it("shows findings and exports for a finished scan", async () => {
    mockApi({ [`GET /api/v1/vulnscan/scans/${VSCAN}`]: detail });
    renderWith(<VulnScanResultPanel {...panelProps({ scanId: VSCAN })} />, "operator");
    const results = await screen.findByRole("region", { name: "Scan results" });
    expect(await within(results).findByText("Apache 2.4.49 - Path Traversal")).toBeInTheDocument();
    expect(within(results).getByTestId("vuln-state")).toHaveTextContent("Finished");
    expect(within(results).getByRole("link", { name: "Export CSV" })).toBeInTheDocument();
    // Already in its own tab: no "open in tab" button.
    expect(within(results).queryByRole("button", { name: /View results|own tab/ })).toBeNull();
  });

  it("opens a failed scan with its error message and partial findings", async () => {
    mockApi({
      [`GET /api/v1/vulnscan/scans/${VSCAN}`]: {
        ...detail,
        state: "failed",
        error: "The engine stopped (exit code 1)",
      },
    });
    renderWith(<VulnScanResultPanel {...panelProps({ scanId: VSCAN })} />, "operator");
    const results = await screen.findByRole("region", { name: "Scan results" });
    expect(
      await within(results).findByText("The engine stopped (exit code 1)"),
    ).toBeInTheDocument();
    expect(within(results).getByTestId("vuln-state")).toHaveTextContent("Failed");
    expect(within(results).getByText("Apache 2.4.49 - Path Traversal")).toBeInTheDocument();
  });

  it("shows loading, then an error with a retry instead of a blank tab", async () => {
    mockApi({});
    renderWith(<VulnScanResultPanel {...panelProps({ scanId: VSCAN })} />, "operator");
    expect(screen.getByText("Loading scan results…")).toBeInTheDocument();
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    mockApi({ [`GET /api/v1/vulnscan/scans/${VSCAN}`]: detail });
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Apache 2.4.49 - Path Traversal")).toBeInTheDocument();
  });

  it("is closed to viewers", () => {
    mockApi({});
    renderWith(<VulnScanResultPanel {...panelProps({ scanId: VSCAN })} />, "viewer");
    expect(screen.getByText(/need the operator or admin role/)).toBeInTheDocument();
  });
});
