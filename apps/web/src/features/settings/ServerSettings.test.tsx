import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DEFAULT_LDAP_CONFIG } from "@pitikaconsole/shared";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockApi } from "../../test/fakeApi";
import { AuditPanel } from "../admin/AuditPanel";
import { CertificateSection, LdapSection, VaultTimeoutSection } from "./ServerSettings";

afterEach(() => {
  vi.unstubAllGlobals();
});

function wrap(node: ReactNode) {
  return render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      {node}
    </QueryClientProvider>,
  );
}

const settingsBody = (vaultIdleMinutes: number | null, effective: number) => ({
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
      vaultIdleMinutes,
      loginPasswordPolicy: "moderate",
      masterPasswordPolicy: "moderate",
    },
  },
  recording: {
    sshAvailable: true,
    remoteAvailable: true,
    hint: null,
    maxRecordingMb: 100,
    maxTotalMb: 10240,
    defaultMaxRecordingMb: 100,
    defaultMaxTotalMb: 10240,
    stagingDir: "/data/recordings",
    remoteStagingDir: "/data/recordings",
    smbAvailable: true,
    smbHint: null,
    pendingTransfers: 0,
    failedTransfers: 0,
  },
  discovery: { maxHosts: 1024, defaultPorts: [22] },
  security: { vaultIdleMinutes: effective, defaultVaultIdleMinutes: 15 },
});

const bodies = (fetchMock: ReturnType<typeof mockApi>, method: string, path: string) =>
  fetchMock.mock.calls
    .filter(([input, init]) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      return (init?.method ?? "GET").toUpperCase() === method && url.includes(path);
    })
    .map(([, init]) => JSON.parse(typeof init?.body === "string" ? init.body : "null") as unknown);

describe("Vault auto-lock setting", () => {
  it("shows the server default and saves a new timeout, including never", async () => {
    const fetchMock = mockApi({
      "GET /api/v1/settings": settingsBody(null, 15),
      "PUT /api/v1/settings": (body: unknown) => {
        const minutes = (body as { security: { vaultIdleMinutes: number | null } }).security
          .vaultIdleMinutes;
        return { body: settingsBody(minutes, minutes ?? 15) };
      },
    });
    wrap(<VaultTimeoutSection />);
    const select = await screen.findByLabelText(/Lock the vault after/);
    expect(select).toHaveValue("default");
    expect(screen.getByText(/In force now: 15 min/)).toBeInTheDocument();

    await userEvent.selectOptions(select, "60");
    await waitFor(() => {
      expect(bodies(fetchMock, "PUT", "/api/v1/settings")).toEqual([
        { security: { vaultIdleMinutes: 60 } },
      ]);
    });
    expect(await screen.findByText(/In force now: 1 h/)).toBeInTheDocument();

    await userEvent.selectOptions(select, "0");
    expect(await screen.findByText(/In force now: never/)).toBeInTheDocument();
  });
});

describe("AD / LDAP settings", () => {
  it("never shows the bind password, sends it only when typed, and runs tests", async () => {
    const fetchMock = mockApi({
      "GET /api/v1/settings/ldap": {
        config: { ...DEFAULT_LDAP_CONFIG, url: "ldaps://dc1.corp.local", userBaseDn: "DC=corp" },
        bindPasswordSet: true,
        insecureTransport: false,
      },
      "PUT /api/v1/settings/ldap": (body: unknown) => ({
        body: {
          config: (body as { config: unknown }).config,
          bindPasswordSet: true,
          insecureTransport: false,
        },
      }),
      "POST /api/v1/settings/ldap/test": {
        ok: true,
        message: "Connected and searched",
        steps: [{ step: "bind", ok: true, message: "ok", ms: 4 }],
      },
      "POST /api/v1/settings/ldap/test-user": {
        ok: true,
        message: "alice would sign in as operator",
        steps: [],
        user: {
          dn: "CN=alice,DC=corp",
          username: "alice",
          groups: ["CN=Ops,DC=corp"],
          role: "operator",
          matchedGroup: "CN=Ops,DC=corp",
          disabled: false,
        },
      },
    });
    wrap(<LdapSection />);
    const password = await screen.findByLabelText("Bind password");
    expect(password).toHaveValue("");
    expect(password).toHaveAttribute("placeholder", "Saved (type to replace)");

    await userEvent.click(screen.getByRole("button", { name: "Add mapping" }));
    await userEvent.type(screen.getByLabelText("Group DN or name"), "Domain Admins");
    await userEvent.selectOptions(screen.getByLabelText("Role"), "admin");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(bodies(fetchMock, "PUT", "/api/v1/settings/ldap")).toHaveLength(1);
    });
    const saved = bodies(fetchMock, "PUT", "/api/v1/settings/ldap")[0] as {
      config: { groupMappings: unknown[] };
      bindPassword?: string;
    };
    expect(saved.bindPassword).toBeUndefined();
    expect(saved.config.groupMappings).toEqual([{ group: "Domain Admins", role: "admin" }]);

    await userEvent.click(screen.getByRole("button", { name: "Test connection" }));
    expect(await screen.findByText("Connected and searched")).toBeInTheDocument();

    await userEvent.type(screen.getByLabelText("Username"), "alice");
    await userEvent.type(screen.getByLabelText("Password"), "pw");
    await userEvent.click(screen.getByRole("button", { name: "Test user login" }));
    expect(await screen.findByText("alice would sign in as operator")).toBeInTheDocument();
  });

  it("warns about clear-text ldap:// without StartTLS", async () => {
    mockApi({
      "GET /api/v1/settings/ldap": {
        config: { ...DEFAULT_LDAP_CONFIG, url: "ldap://dc1.corp.local" },
        bindPasswordSet: false,
        insecureTransport: true,
      },
    });
    wrap(<LdapSection />);
    expect(await screen.findByText(/sends passwords in clear text/)).toBeInTheDocument();
  });
});

describe("HTTPS certificate settings", () => {
  it("shows the current certificate and uploads a PEM pair", async () => {
    const info = {
      source: "self-signed",
      format: "pem",
      subject: "CN=PitikaConsole",
      issuer: "CN=PitikaConsole",
      sans: ["DNS:localhost", "IP:127.0.0.1"],
      validFrom: "2026-11-29T00:00:00.000Z",
      validTo: "2029-03-03T00:00:00.000Z",
      daysLeft: 825,
      expired: false,
      selfSigned: true,
      serialNumber: "01",
      fingerprintSha256: "AA:BB",
      keyType: "EC P-256",
      chainLength: 1,
    };
    const fetchMock = mockApi({
      "GET /api/v1/settings/tls": {
        enabled: true,
        certificate: info,
        configuredSans: ["192.168.77.129"],
        httpRedirectPort: null,
      },
      "PUT /api/v1/settings/tls/certificate": {
        enabled: true,
        certificate: { ...info, source: "uploaded", subject: "CN=pitika.lan" },
        configuredSans: ["192.168.77.129"],
        httpRedirectPort: null,
      },
    });
    wrap(<CertificateSection />);
    expect(await screen.findByText(/Self-signed \(made by PitikaConsole\)/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Download current certificate" })).toHaveAttribute(
      "href",
      "/api/v1/tls/certificate.pem",
    );
    await userEvent.type(
      screen.getByLabelText(/Certificate \(PEM/),
      "-----BEGIN CERTIFICATE-----x",
    );
    await userEvent.type(
      screen.getByLabelText("Private key (PEM)"),
      "-----BEGIN PRIVATE KEY-----y",
    );
    await userEvent.click(screen.getByRole("button", { name: "Check and use this certificate" }));
    expect(await screen.findByText("CN=pitika.lan")).toBeInTheDocument();
    const sent = bodies(fetchMock, "PUT", "/api/v1/settings/tls/certificate")[0] as {
      kind: string;
    };
    expect(sent.kind).toBe("pem");
  });
});

describe("Audit export", () => {
  it("links to a server-side export of all filtered rows in the chosen format", async () => {
    mockApi({
      "GET /api/v1/users": { items: [] },
      "GET /api/v1/devices": { items: [] },
      "GET /api/v1/audit": { items: [], nextCursor: null },
    });
    wrap(<AuditPanel />);
    await userEvent.type(await screen.findByLabelText("Action"), "login");
    await userEvent.selectOptions(screen.getByLabelText("Export format"), "xlsx");
    const link = screen.getByRole("link", { name: "Export" });
    const url = new URL(link.getAttribute("href") ?? "", "http://x");
    expect(url.pathname).toBe("/api/v1/audit/export");
    expect(url.searchParams.get("format")).toBe("xlsx");
    expect(url.searchParams.get("action")).toBe("login");
  });
});
