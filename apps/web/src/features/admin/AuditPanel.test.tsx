import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { AuditEntry } from "@pitikaconsole/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockApi } from "../../test/fakeApi";
import { AuditPanel } from "./AuditPanel";
import { auditToCsv, localToIso } from "./auditCsv";

const USER = "0190a0a0-0000-7000-8000-0000000000aa";
const DEVICE = "0190a0a0-0000-7000-8000-000000000301";
const entry = (id: string, action: string, extra: Partial<AuditEntry> = {}): AuditEntry => ({
  id: `0190a0a0-0000-7000-8000-00000000090${id}`,
  ts: "2026-11-29T05:00:00.000Z",
  userId: USER,
  username: "admin",
  deviceId: DEVICE,
  protocol: "ssh",
  action,
  result: "success",
  target: "systemd:nginx.service",
  detail: { kind: "systemd" },
  clientIp: "127.0.0.1",
  ...extra,
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("audit CSV", () => {
  it("quotes cells and neutralises formulas", () => {
    const csv = auditToCsv(
      [entry("1", "service.restart", { target: '=HYPERLINK("x")', detail: null })],
      () => "pitika-host",
    );
    const lines = csv.trim().split("\r\n");
    expect(lines[0]).toBe(
      '"time","user","action","result","device","protocol","target","detail","client_ip"',
    );
    expect(lines[1]).toContain('"pitika-host"');
    expect(lines[1]).toContain(`"'=HYPERLINK(""x"")"`);
  });

  it("converts datetime-local values to ISO", () => {
    expect(localToIso("")).toBeUndefined();
    expect(localToIso("nope")).toBeUndefined();
    expect(localToIso("2026-11-29T10:30")).toBe(new Date("2026-11-29T10:30").toISOString());
  });
});

describe("Audit panel", () => {
  it("filters by user, device, action, result and date range", async () => {
    const fetchMock = mockApi({
      "GET /api/v1/users": {
        items: [
          {
            id: USER,
            username: "admin",
            role: "admin",
            mfaEnabled: true,
            disabled: false,
            createdAt: "2026-11-28T10:00:00.000Z",
            lastLoginAt: null,
          },
        ],
      },
      "GET /api/v1/devices": {
        items: [
          {
            id: DEVICE,
            name: "pitika-host",
            host: "192.168.1.129",
            tags: [],
            groupId: null,
            osType: "linux",
            notes: null,
            favorite: false,
            createdAt: "2026-11-28T10:00:00.000Z",
            updatedAt: "2026-11-28T10:00:00.000Z",
            connections: [],
          },
        ],
      },
      "GET /api/v1/audit": { items: [entry("1", "service.restart")], nextCursor: null },
    });
    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <AuditPanel />
      </QueryClientProvider>,
    );
    expect(await screen.findByText("service.restart")).toBeInTheDocument();
    expect(await screen.findAllByText("pitika-host")).not.toHaveLength(0);

    await userEvent.selectOptions(await screen.findByLabelText("User"), USER);
    await userEvent.selectOptions(screen.getByLabelText("Device"), DEVICE);
    await userEvent.selectOptions(screen.getByLabelText("Result"), "failure");
    await userEvent.type(screen.getByLabelText("Action"), "service.*");
    await userEvent.type(screen.getByLabelText("From"), "2026-11-29T10:00");

    await waitFor(() => {
      const urls = fetchMock.mock.calls.map(([input]) =>
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      const last = urls.filter((u) => u.includes("/api/v1/audit")).at(-1) ?? "";
      const query = new URL(last, "http://x").searchParams;
      expect(query.get("user")).toBe(USER);
      expect(query.get("device")).toBe(DEVICE);
      expect(query.get("result")).toBe("failure");
      expect(query.get("action")).toBe("service.*");
      expect(query.get("from")).toBe(new Date("2026-11-29T10:00").toISOString());
    });
    await userEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(screen.getByLabelText("Action")).toHaveValue("");
  });
});
