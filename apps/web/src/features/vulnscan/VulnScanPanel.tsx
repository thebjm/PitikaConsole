import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  VULN_INTRUSIVE_TAGS,
  VULN_MAX_TARGETS,
  VULN_PROFILE_LABELS,
  VULN_TEMPLATES_MAX_UPLOAD_BYTES,
  ipv4ToInt,
} from "@pitikaconsole/shared";
import type {
  SelectableSeverity,
  StartVulnScanRequest,
  VulnEngineStatus,
  VulnFinding,
  VulnProfile,
  VulnScan,
  VulnSeverity,
} from "@pitikaconsole/shared";
import { Button, ErrorText, FilePicker, SelectField, TextField } from "../../components/ui";
import { formatFileSize } from "../../lib/fileSize";
import { apiClient, queryKeys } from "../../lib/api";
import { useHasRole, useSession } from "../../lib/session";
import { useWorkspaceStore } from "../../stores/workspace";
import { targetsSummary, vulnScanResultPanelRequest } from "./links";
import { useVulnDraftStore } from "./vulnDraft";
import type { VulnDraftAddress } from "./vulnDraft";

const SEVERITY_STYLES: Record<VulnSeverity, string> = {
  critical: "bg-rose-800 text-white",
  high: "bg-rose-600 text-white",
  medium: "bg-amber-500 text-slate-950",
  low: "bg-sky-600 text-white",
  info: "bg-slate-500 text-white",
  unknown: "bg-slate-400 text-slate-950",
};

const SELECTABLE: SelectableSeverity[] = ["critical", "high", "medium", "low", "info"];

function SeverityBadge({ severity }: { severity: VulnSeverity }) {
  return (
    <span
      className={`inline-block rounded px-1.5 py-0.5 text-[11px] font-semibold uppercase ${SEVERITY_STYLES[severity]}`}
    >
      {severity}
    </span>
  );
}

const parseTags = (text: string): string[] =>
  text
    .split(/[\s,]+/)
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t !== "");

const parsePorts = (text: string): number[] | null => {
  const parts = text.split(/[\s,]+/).filter((p) => p !== "");
  const ports = parts.map(Number);
  return ports.every((p) => Number.isInteger(p) && p >= 1 && p <= 65535) ? ports : null;
};

/** Vulnerability scan (Nuclei) on discovered hosts or inventory devices. */
export function VulnScanPanel() {
  if (!useHasRole("operator")) {
    return (
      <p className="p-6 text-sm text-slate-500">
        Vulnerability scans need the operator or admin role.
      </p>
    );
  }
  return <VulnScanWorkspace />;
}

function VulnScanWorkspace() {
  const isAdmin = useHasRole("admin");
  const status = useQuery({
    queryKey: queryKeys.vulnStatus,
    queryFn: ({ signal }) => apiClient.getVulnStatus(signal),
    refetchInterval: (query) => (query.state.data?.updating ? 3000 : false),
  });
  const [scanId, setScanId] = useState<string | null>(null);
  const data = status.data;

  return (
    <div className="h-full overflow-auto p-4 text-sm">
      <h2 className="mb-1 text-base font-semibold">Vulnerability scan</h2>
      <p className="mb-3 max-w-3xl text-slate-600 dark:text-slate-400">
        Checks devices for known vulnerabilities (CVEs), exposed panels and files, default logins
        and weak TLS, using the open-source Nuclei engine and its community checks. Scans run from
        this server.
      </p>
      <p
        role="note"
        className="mb-4 max-w-3xl rounded-md border border-amber-300 bg-amber-50 p-2 text-amber-900 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-200"
      >
        Only scan devices you own or are authorised to test. Scanning other people&apos;s systems
        can be illegal. Findings can include false positives — confirm before acting.
      </p>
      <ErrorText error={status.error} />
      {data ? <EngineLine status={data} /> : null}
      {data && !data.available ? (
        <div
          className="mb-4 max-w-3xl rounded-md border border-slate-300 bg-slate-50 p-3 text-slate-600 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
          data-testid="vuln-unavailable"
        >
          <p className="font-medium">Vulnerability scanning is not available on this server.</p>
          <p className="mt-1">{data.hint}</p>
        </div>
      ) : null}
      {data ? (
        <ScanForm
          status={data}
          onStarted={(scan) => {
            setScanId(scan.id);
          }}
        />
      ) : null}
      {scanId !== null ? <ScanView id={scanId} /> : null}
      <History currentId={scanId} />
      {isAdmin && data ? <AdminSection status={data} /> : null}
    </div>
  );
}

function EngineLine({ status }: { status: VulnEngineStatus }) {
  if (!status.engineVersion && !status.templatesVersion) return null;
  const source =
    status.templatesSource === "bundled"
      ? "built in"
      : status.templatesSource === "downloaded"
        ? "downloaded"
        : status.templatesSource === "uploaded"
          ? "uploaded"
          : "";
  return (
    <p className="mb-3 text-xs text-slate-500 dark:text-slate-400" data-testid="vuln-engine">
      Engine Nuclei {status.engineVersion ?? "not found"} · checks nuclei-templates{" "}
      {status.templatesVersion ?? (status.templatesSource ? "(version unknown)" : "not installed")}
      {source ? ` (${source})` : ""}
    </p>
  );
}

function ScanForm({
  status,
  onStarted,
}: {
  status: VulnEngineStatus;
  onStarted: (scan: VulnScan) => void;
}) {
  const queryClient = useQueryClient();
  const draft = useVulnDraftStore((s) => s.addresses);
  const draftVersion = useVulnDraftStore((s) => s.version);
  const devices = useQuery({
    queryKey: queryKeys.devices({}),
    queryFn: ({ signal }) => apiClient.listDevices({}, signal),
  });
  const [addresses, setAddresses] = useState<VulnDraftAddress[]>(draft);
  // A new hand-over from Discovery replaces the address list (the tab may already be open).
  const [seenVersion, setSeenVersion] = useState(draftVersion);
  if (seenVersion !== draftVersion) {
    setSeenVersion(draftVersion);
    setAddresses(draft);
  }
  const [deviceIds, setDeviceIds] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState("");
  const [newHost, setNewHost] = useState("");
  const [newPorts, setNewPorts] = useState("");
  const [profile, setProfile] = useState<VulnProfile>("quick");
  const [severities, setSeverities] = useState<Set<SelectableSeverity>>(
    new Set(["critical", "high", "medium"]),
  );
  const [tagsText, setTagsText] = useState("");
  const [excludeText, setExcludeText] = useState("");
  const [intrusive, setIntrusive] = useState(false);
  const [rateLimit, setRateLimit] = useState<string>("");
  const [concurrency, setConcurrency] = useState<string>("");
  const [authorised, setAuthorised] = useState(false);

  const visibleDevices = useMemo(() => {
    const term = filter.trim().toLowerCase();
    return (devices.data ?? []).filter(
      (d) =>
        term === "" || d.name.toLowerCase().includes(term) || d.host.toLowerCase().includes(term),
    );
  }, [devices.data, filter]);

  const settings = status.settings;
  const rate = rateLimit === "" ? settings.defaultRateLimit : Number(rateLimit);
  const conc = concurrency === "" ? settings.defaultConcurrency : Number(concurrency);
  const count = addresses.length + deviceIds.size;
  const hostValid = ipv4ToInt(newHost.trim()) !== null;
  const portsValid = parsePorts(newPorts);

  const start = useMutation({
    mutationFn: () => {
      const body: StartVulnScanRequest = {
        targets: [
          ...[...deviceIds].map((id) => ({ kind: "device" as const, deviceId: id })),
          ...addresses.map((a) => ({ kind: "address" as const, host: a.host, ports: a.ports })),
        ],
        profile,
        ...(profile === "custom"
          ? { severities: SELECTABLE.filter((s) => severities.has(s)), tags: parseTags(tagsText) }
          : {}),
        excludeTags: parseTags(excludeText),
        includeIntrusive: intrusive && settings.allowIntrusive,
        rateLimit: rate,
        concurrency: conc,
        authorised: true,
      };
      return apiClient.startVulnScan(body);
    },
    onSuccess: (scan) => {
      queryClient.setQueryData(queryKeys.vulnScan(scan.id), {
        ...scan,
        findings: [],
        findingsTruncated: false,
      });
      void queryClient.invalidateQueries({ queryKey: queryKeys.vulnScans });
      onStarted(scan);
    },
  });

  const valid =
    status.available &&
    count > 0 &&
    count <= VULN_MAX_TARGETS &&
    authorised &&
    Number.isInteger(rate) &&
    rate >= 1 &&
    rate <= 500 &&
    Number.isInteger(conc) &&
    conc >= 1 &&
    conc <= 50 &&
    (profile !== "custom" || severities.size > 0);

  return (
    <fieldset
      disabled={!status.available}
      className="mb-6 max-w-5xl rounded-lg border border-slate-200 p-3 disabled:opacity-60 dark:border-slate-800"
    >
      <legend className="px-1 text-sm font-semibold">New scan</legend>
      <div className="grid gap-4 lg:grid-cols-2">
        <div>
          <h3 className="mb-1 text-xs font-semibold uppercase text-slate-500">Addresses</h3>
          {addresses.length === 0 ? (
            <p className="mb-2 text-xs text-slate-500">
              None yet. Pick hosts in Network discovery and choose &quot;Vulnerability scan
              selected&quot;, or add one here.
            </p>
          ) : (
            <ul className="mb-2 space-y-1" aria-label="Addresses to scan">
              {addresses.map((a) => (
                <li key={a.host} className="flex items-center gap-2">
                  <span className="font-mono">{a.host}</span>
                  <span className="text-xs text-slate-500">
                    {a.ports.length > 0 ? `ports ${a.ports.join(", ")}` : "default ports"}
                  </span>
                  <Button
                    variant="ghost"
                    aria-label={`Remove ${a.host}`}
                    onClick={() => {
                      setAddresses((list) => list.filter((x) => x.host !== a.host));
                    }}
                  >
                    Remove
                  </Button>
                </li>
              ))}
            </ul>
          )}
          <div className="flex flex-wrap items-end gap-2">
            <TextField
              label="IPv4 address"
              value={newHost}
              placeholder="192.168.1.20"
              onChange={(e) => {
                setNewHost(e.target.value);
              }}
            />
            <TextField
              label="Ports (optional)"
              value={newPorts}
              placeholder="80, 443"
              onChange={(e) => {
                setNewPorts(e.target.value);
              }}
            />
            <Button
              disabled={!hostValid || portsValid === null}
              onClick={() => {
                const host = newHost.trim();
                setAddresses((list) => [
                  ...list.filter((x) => x.host !== host),
                  { host, ports: portsValid ?? [] },
                ]);
                setNewHost("");
                setNewPorts("");
              }}
            >
              Add
            </Button>
          </div>
        </div>
        <div>
          <h3 className="mb-1 text-xs font-semibold uppercase text-slate-500">Inventory devices</h3>
          <TextField
            label="Filter devices"
            value={filter}
            onChange={(e) => {
              setFilter(e.target.value);
            }}
          />
          <ul className="mt-2 max-h-48 space-y-0.5 overflow-auto" aria-label="Devices">
            {visibleDevices.map((d) => (
              <li key={d.id}>
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={deviceIds.has(d.id)}
                    onChange={() => {
                      setDeviceIds((current) => {
                        const next = new Set(current);
                        if (next.has(d.id)) next.delete(d.id);
                        else next.add(d.id);
                        return next;
                      });
                    }}
                  />
                  <span>{d.name}</span>
                  <span className="font-mono text-xs text-slate-500">{d.host}</span>
                </label>
              </li>
            ))}
            {visibleDevices.length === 0 ? (
              <li className="text-xs text-slate-500">No devices you can access.</li>
            ) : null}
          </ul>
        </div>
      </div>

      <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <SelectField
          label="Profile"
          value={profile}
          onChange={(e) => {
            setProfile(e.target.value as VulnProfile);
          }}
        >
          {(Object.keys(VULN_PROFILE_LABELS) as VulnProfile[]).map((p) => (
            <option key={p} value={p}>
              {VULN_PROFILE_LABELS[p]}
            </option>
          ))}
        </SelectField>
        <TextField
          label="Requests per second"
          type="number"
          min={1}
          max={500}
          value={rateLimit === "" ? String(settings.defaultRateLimit) : rateLimit}
          onChange={(e) => {
            setRateLimit(e.target.value);
          }}
        />
        <TextField
          label="Checks in parallel"
          type="number"
          min={1}
          max={50}
          value={concurrency === "" ? String(settings.defaultConcurrency) : concurrency}
          onChange={(e) => {
            setConcurrency(e.target.value);
          }}
        />
        <TextField
          label="Leave out tags"
          value={excludeText}
          placeholder="e.g. wordpress, tech"
          hint="DoS, fuzzing and brute-force checks are always left out"
          onChange={(e) => {
            setExcludeText(e.target.value);
          }}
        />
      </div>
      {profile === "custom" ? (
        <div className="mt-3 flex flex-wrap items-end gap-4">
          <fieldset>
            <legend className="mb-1 text-xs font-medium text-slate-600 dark:text-slate-300">
              Severities
            </legend>
            <div className="flex flex-wrap gap-3">
              {SELECTABLE.map((s) => (
                <label key={s} className="flex items-center gap-1">
                  <input
                    type="checkbox"
                    checked={severities.has(s)}
                    onChange={() => {
                      setSeverities((current) => {
                        const next = new Set(current);
                        if (next.has(s)) next.delete(s);
                        else next.add(s);
                        return next;
                      });
                    }}
                  />
                  {s}
                </label>
              ))}
            </div>
          </fieldset>
          <TextField
            label="Only these tags (optional)"
            value={tagsText}
            placeholder="cve, default-login, exposure"
            onChange={(e) => {
              setTagsText(e.target.value);
            }}
          />
        </div>
      ) : null}
      {settings.allowIntrusive ? (
        <label className="mt-3 flex items-start gap-2 text-rose-700 dark:text-rose-400">
          <input
            type="checkbox"
            checked={intrusive}
            onChange={(e) => {
              setIntrusive(e.target.checked);
            }}
          />
          <span>
            Include intrusive checks ({VULN_INTRUSIVE_TAGS.join(", ")}). These can crash services,
            lock accounts or fill logs. Use only in a maintenance window.
          </span>
        </label>
      ) : null}
      <label className="mt-3 flex items-start gap-2">
        <input
          type="checkbox"
          checked={authorised}
          onChange={(e) => {
            setAuthorised(e.target.checked);
          }}
        />
        <span>I own these devices or am authorised to test them.</span>
      </label>
      <div className="mt-3 flex items-center gap-3">
        <Button
          variant="primary"
          disabled={!valid || start.isPending}
          onClick={() => {
            start.mutate();
          }}
        >
          Start scan of {count} target{count === 1 ? "" : "s"}
        </Button>
        {status.allowPublicTargets ? null : (
          <span className="text-xs text-slate-500">
            Private addresses only (an admin can allow public ranges in Settings).
          </span>
        )}
      </div>
      <ErrorText error={start.error} />
    </fieldset>
  );
}

const STATE_LABELS: Record<VulnScan["state"], string> = {
  running: "Running",
  done: "Finished",
  cancelled: "Cancelled",
  failed: "Failed",
  interrupted: "Interrupted (the server restarted during the scan)",
};

/**
 * One scan's progress and findings. Inline under the form for the scan just started, or on its
 * own in a "Scan results" tab (`standalone`). Always shows something: loading, an error with a
 * retry, or the results — also for failed, cancelled and interrupted scans.
 */
export function ScanView({ id, standalone = false }: { id: string; standalone?: boolean }) {
  const queryClient = useQueryClient();
  const openPanel = useWorkspaceStore((state) => state.openPanel);
  const scan = useQuery({
    queryKey: queryKeys.vulnScan(id),
    queryFn: ({ signal }) => apiClient.getVulnScan(id, signal),
    refetchInterval: (query) => (query.state.data?.state === "running" ? 2000 : false),
  });
  const cancel = useMutation({
    mutationFn: () => apiClient.cancelVulnScan(id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.vulnScan(id) });
    },
  });
  const [minimum, setMinimum] = useState<VulnSeverity>("info");
  const data = scan.data;
  const sectionRef = useRef<HTMLElement | null>(null);
  const loaded = data !== undefined;
  // Bring the inline results into view when they appear (they sit above the history).
  useEffect(() => {
    if (!standalone && loaded) sectionRef.current?.scrollIntoView({ block: "start" });
  }, [standalone, loaded, id]);
  if (!data) {
    if (scan.isError) {
      return (
        <section className="mb-6 max-w-6xl" aria-label="Scan results">
          <ErrorText error={scan.error} />
          <Button
            className="mt-2"
            onClick={() => {
              void scan.refetch();
            }}
          >
            Try again
          </Button>
        </section>
      );
    }
    return (
      <section className="mb-6 max-w-6xl" aria-label="Scan results" aria-busy="true">
        <p className="text-slate-500">Loading scan results…</p>
      </section>
    );
  }
  const running = data.state === "running";
  const order: VulnSeverity[] = ["critical", "high", "medium", "low", "info", "unknown"];
  const findings = data.findings.filter(
    (f) => order.indexOf(f.severity) <= order.indexOf(minimum) || minimum === "unknown",
  );
  return (
    <section ref={sectionRef} className="mb-6 max-w-6xl scroll-mt-2" aria-label="Scan results">
      <div className="mb-2 flex flex-wrap items-center gap-3">
        <h3 className="text-sm font-semibold" title={data.targets.map((t) => t.label).join(", ")}>
          Scan of {targetsSummary(data.targets)}
        </h3>
        <span className="text-xs text-slate-500">
          {new Date(data.startedAt).toLocaleString()} · {data.profile} · by {data.username}
        </span>
        <span className="text-xs text-slate-500" data-testid="vuln-state">
          {running
            ? data.phase === "loading"
              ? "Loading checks… (this takes a minute or two)"
              : `Scanning… ${String(data.percent)}%`
            : STATE_LABELS[data.state]}
        </span>
        {running ? (
          <Button
            variant="danger"
            disabled={cancel.isPending}
            onClick={() => {
              cancel.mutate();
            }}
          >
            Cancel
          </Button>
        ) : (
          <span className="flex gap-2">
            {(["html", "csv", "json"] as const).map((format) => (
              <a
                key={format}
                className="text-sky-700 underline dark:text-sky-400"
                href={apiClient.vulnScanExportUrl(id, format)}
                download
              >
                Export {format.toUpperCase()}
              </a>
            ))}
          </span>
        )}
        {standalone ? null : (
          <Button
            variant="ghost"
            onClick={() => {
              openPanel(vulnScanResultPanelRequest(data));
            }}
          >
            {running ? "Open in its own tab" : "View results"}
          </Button>
        )}
      </div>
      {running ? (
        <progress
          className="mb-2 h-2 w-full max-w-md"
          max={100}
          value={data.phase === "loading" ? undefined : data.percent}
          aria-label="Scan progress"
        />
      ) : null}
      {data.error ? <p className="mb-2 text-amber-700 dark:text-amber-400">{data.error}</p> : null}
      <p className="mb-2 flex flex-wrap gap-2">
        {order.map((s) =>
          data.counts[s] > 0 ? (
            <span key={s} className="flex items-center gap-1">
              <SeverityBadge severity={s} /> {data.counts[s]}
            </span>
          ) : null,
        )}
        {Object.values(data.counts).every((n) => n === 0) && !running ? (
          <span className="text-slate-500">No findings.</span>
        ) : null}
      </p>
      <ErrorText error={cancel.error} />
      {data.findings.length > 0 ? (
        <>
          <SelectField
            className="mb-2 w-48"
            label="Show at least"
            value={minimum}
            onChange={(e) => {
              setMinimum(e.target.value as VulnSeverity);
            }}
          >
            {order.slice(0, 5).map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </SelectField>
          <FindingsTable findings={findings} />
          {data.findingsTruncated ? (
            <p className="mt-1 text-xs text-slate-500">
              Showing the first findings only; the export has all of them.
            </p>
          ) : null}
        </>
      ) : null}
    </section>
  );
}

function FindingsTable({ findings }: { findings: VulnFinding[] }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[900px] text-left align-top">
        <thead className="text-xs text-slate-500">
          <tr>
            <th className="pb-1">Severity</th>
            <th>Check</th>
            <th>Host</th>
            <th>Matched at</th>
            <th>CVE</th>
            <th>Details</th>
          </tr>
        </thead>
        <tbody>
          {findings.map((f) => (
            <tr key={f.id} className="border-t border-slate-200 align-top dark:border-slate-800">
              <td className="py-1.5 pr-2">
                <SeverityBadge severity={f.severity} />
              </td>
              <td className="pr-2">
                <div className="font-medium">{f.name}</div>
                <div className="font-mono text-xs text-slate-500">{f.templateId}</div>
              </td>
              <td className="pr-2 font-mono text-xs">
                {f.host}
                {f.port === null ? "" : `:${String(f.port)}`}
              </td>
              <td className="max-w-xs break-all pr-2 font-mono text-xs">{f.matchedAt}</td>
              <td className="pr-2 text-xs">
                {f.cveIds.length > 0 ? f.cveIds.join(", ") : "—"}
                {f.cvssScore === null ? null : (
                  <div className="text-slate-500">CVSS {f.cvssScore}</div>
                )}
              </td>
              <td className="max-w-md text-xs">
                {f.description ? <p>{f.description}</p> : null}
                {f.remediation ? (
                  <p className="mt-1">
                    <strong>Fix:</strong> {f.remediation}
                  </p>
                ) : null}
                {f.references.length > 0 ? (
                  <ul className="mt-1 list-disc pl-4">
                    {f.references.slice(0, 5).map((r) => (
                      <li key={r} className="break-all">
                        <a
                          href={r}
                          target="_blank"
                          rel="noreferrer noopener"
                          className="text-sky-700 underline dark:text-sky-400"
                        >
                          {r}
                        </a>
                      </li>
                    ))}
                  </ul>
                ) : null}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function History({ currentId }: { currentId: string | null }) {
  const queryClient = useQueryClient();
  const isAdmin = useHasRole("admin");
  const me = useSession();
  const openPanel = useWorkspaceStore((state) => state.openPanel);
  const scans = useQuery({
    queryKey: queryKeys.vulnScans,
    queryFn: ({ signal }) => apiClient.listVulnScans(signal),
    refetchInterval: (query) =>
      (query.state.data ?? []).some((s) => s.state === "running") ? 4000 : false,
  });
  const remove = useMutation({
    mutationFn: (id: string) => apiClient.deleteVulnScan(id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.vulnScans });
    },
  });
  const items = scans.data ?? [];
  const open = (s: VulnScan) => {
    openPanel(vulnScanResultPanelRequest(s));
  };
  return (
    <section className="mb-6 max-w-5xl" aria-label="Scan history">
      <h3 className="mb-1 text-sm font-semibold">History</h3>
      <ErrorText error={scans.error} />
      {scans.isSuccess && items.length === 0 ? (
        <p className="text-xs text-slate-500">No scans yet.</p>
      ) : null}
      {items.length > 0 ? (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[720px] text-left text-xs">
            <thead className="text-slate-500">
              <tr>
                <th className="pb-1">
                  <span className="sr-only">Actions</span>
                </th>
                <th>Started</th>
                <th>By</th>
                <th>Targets</th>
                <th>Profile</th>
                <th>State</th>
                <th>Findings</th>
              </tr>
            </thead>
            <tbody>
              {items.map((s) => {
                const allTargets = s.targets.map((t) => t.label).join(", ");
                return (
                  <tr
                    key={s.id}
                    className={`cursor-pointer border-t border-slate-200 hover:bg-slate-50 dark:border-slate-800 dark:hover:bg-slate-900 ${s.id === currentId ? "bg-sky-50 dark:bg-sky-950/30" : ""}`}
                    onClick={() => {
                      open(s);
                    }}
                  >
                    <td className="whitespace-nowrap py-1 pr-2">
                      <Button
                        variant="secondary"
                        aria-label={`Open results of ${targetsSummary(s.targets)}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          open(s);
                        }}
                      >
                        Open
                      </Button>
                      {isAdmin && s.state !== "running" ? (
                        <Button
                          variant="ghost"
                          aria-label="Delete scan"
                          onClick={(e) => {
                            e.stopPropagation();
                            if (window.confirm("Delete this scan and its findings?"))
                              remove.mutate(s.id);
                          }}
                        >
                          Delete
                        </Button>
                      ) : null}
                    </td>
                    <td className="whitespace-nowrap pr-2">
                      {new Date(s.startedAt).toLocaleString()}
                    </td>
                    <td className="pr-2">{s.userId === me.user.id ? "you" : s.username}</td>
                    <td className="max-w-[16rem] truncate pr-2" title={allTargets}>
                      {targetsSummary(s.targets)}
                    </td>
                    <td className="pr-2">{s.profile}</td>
                    <td className="pr-2">
                      {s.state === "running" ? `running ${String(s.percent)}%` : s.state}
                    </td>
                    <td className="whitespace-nowrap pr-2">
                      {s.counts.critical + s.counts.high > 0
                        ? `${String(s.counts.critical)} critical, ${String(s.counts.high)} high, `
                        : ""}
                      {Object.values(s.counts).reduce((a, b) => a + b, 0)} total
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : null}
      <ErrorText error={remove.error} />
    </section>
  );
}

function AdminSection({ status }: { status: VulnEngineStatus }) {
  const queryClient = useQueryClient();
  const settings = status.settings;
  const done = (next: VulnEngineStatus) => {
    queryClient.setQueryData(queryKeys.vulnStatus, next);
  };
  const save = useMutation({
    mutationFn: (patch: Parameters<typeof apiClient.updateVulnSettings>[0]) =>
      apiClient.updateVulnSettings(patch),
    onSuccess: done,
  });
  const update = useMutation({
    mutationFn: () => apiClient.updateVulnTemplates(),
    onSuccess: done,
  });
  const upload = useMutation({
    mutationFn: (file: File) => apiClient.uploadVulnTemplates(file, file.name),
    onSuccess: done,
  });
  const revert = useMutation({
    mutationFn: () => apiClient.revertVulnTemplates(),
    onSuccess: done,
  });
  const [retention, setRetention] = useState(String(settings.retentionDays));
  const [rate, setRate] = useState(String(settings.defaultRateLimit));
  const [conc, setConc] = useState(String(settings.defaultConcurrency));
  const busy = status.updating || update.isPending || upload.isPending || revert.isPending;
  const [archive, setArchive] = useState<File | null>(null);
  const [archiveError, setArchiveError] = useState<string | null>(null);

  return (
    <section
      className="max-w-4xl rounded-lg border border-slate-200 p-3 dark:border-slate-800"
      aria-label="Vulnerability scan settings"
    >
      <h3 className="mb-2 text-sm font-semibold">Settings (admins)</h3>
      <label className="mb-2 flex items-start gap-2">
        <input
          type="checkbox"
          checked={settings.allowIntrusive}
          onChange={(e) => {
            if (
              e.target.checked &&
              !window.confirm(
                "Allow intrusive checks? Operators will be able to tick DoS, fuzzing and brute-force checks for a scan. These can crash services or lock accounts.",
              )
            ) {
              return;
            }
            save.mutate({ allowIntrusive: e.target.checked });
          }}
        />
        <span>
          Allow intrusive checks (DoS, fuzzing, brute force) to be included per scan.{" "}
          <span className="text-rose-700 dark:text-rose-400">
            Off by default; these can disrupt devices.
          </span>
        </span>
      </label>
      <label className="mb-3 flex items-start gap-2">
        <input
          type="checkbox"
          checked={settings.onlineUpdates}
          onChange={(e) => {
            save.mutate({ onlineUpdates: e.target.checked });
          }}
        />
        <span>
          Allow online updates of the checks (downloads the newest nuclei-templates release from
          github.com when you press &quot;Update checks&quot;; nothing is downloaded on its own).
        </span>
      </label>
      <div className="mb-3 flex flex-wrap items-end gap-3">
        <TextField
          label="Default requests per second"
          type="number"
          min={1}
          max={500}
          value={rate}
          onChange={(e) => {
            setRate(e.target.value);
          }}
        />
        <TextField
          label="Default checks in parallel"
          type="number"
          min={1}
          max={50}
          value={conc}
          onChange={(e) => {
            setConc(e.target.value);
          }}
        />
        <TextField
          label="Keep scans (days)"
          type="number"
          min={1}
          max={3650}
          value={retention}
          onChange={(e) => {
            setRetention(e.target.value);
          }}
        />
        <Button
          disabled={save.isPending}
          onClick={() => {
            save.mutate({
              defaultRateLimit: Number(rate),
              defaultConcurrency: Number(conc),
              retentionDays: Number(retention),
            });
          }}
        >
          Save
        </Button>
      </div>
      <ErrorText error={save.error} />
      <h4 className="mb-1 mt-2 text-xs font-semibold uppercase text-slate-500">Checks</h4>
      <EngineLine status={status} />
      <div className="flex flex-wrap items-center gap-3">
        <Button
          disabled={!settings.onlineUpdates || busy || !status.engineVersion}
          title={settings.onlineUpdates ? undefined : "Turn on online updates first"}
          onClick={() => {
            update.mutate();
          }}
        >
          {update.isPending || status.updating ? "Updating…" : "Update checks"}
        </Button>
        {status.templatesSource === "downloaded" || status.templatesSource === "uploaded" ? (
          <Button
            variant="ghost"
            disabled={busy}
            onClick={() => {
              revert.mutate();
            }}
          >
            Use built-in checks
          </Button>
        ) : null}
      </div>
      <div className="mt-3 rounded-md border border-slate-200 p-3 dark:border-slate-800">
        <FilePicker
          label="Upload templates archive (.tar.gz)"
          inputLabel="Upload templates archive"
          accept=".tar.gz,.tgz,application/gzip"
          disabled={busy}
          testId="vuln-templates-file"
          selected={archive ? `${archive.name} (${formatFileSize(archive.size)})` : undefined}
          onFiles={(files) => {
            const file = files[0];
            if (!file) return;
            setArchiveError(null);
            if (!/\.(tar\.gz|tgz)$/i.test(file.name)) {
              setArchive(null);
              setArchiveError("Choose a .tar.gz or .tgz file (nuclei-templates-<version>.tar.gz).");
              return;
            }
            if (file.size > VULN_TEMPLATES_MAX_UPLOAD_BYTES) {
              setArchive(null);
              setArchiveError(
                `That file is ${formatFileSize(file.size)}; the limit is ${formatFileSize(VULN_TEMPLATES_MAX_UPLOAD_BYTES)}.`,
              );
              return;
            }
            upload.reset();
            setArchive(file);
          }}
        />
        {archiveError !== null ? (
          <p role="alert" className="mt-1 text-sm text-rose-600 dark:text-rose-400">
            {archiveError}
          </p>
        ) : null}
        {archive ? (
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <Button
              variant="primary"
              disabled={busy}
              onClick={() => {
                upload.mutate(archive, {
                  onSuccess: () => {
                    setArchive(null);
                  },
                });
              }}
            >
              {upload.isPending ? "Uploading…" : "Upload"}
            </Button>
            <Button
              variant="ghost"
              disabled={upload.isPending}
              onClick={() => {
                setArchive(null);
                upload.reset();
              }}
            >
              Remove
            </Button>
          </div>
        ) : null}
        {upload.isSuccess && !archive ? (
          <p className="mt-1 text-sm text-emerald-700 dark:text-emerald-400" role="status">
            Templates uploaded. New scans use them.
          </p>
        ) : null}
      </div>
      <p className="mt-1 text-xs text-slate-500">
        Offline update: download nuclei-templates-&lt;version&gt;.tar.gz from the nuclei-templates
        releases on GitHub on another computer, then upload it here.
      </p>
      <ErrorText error={update.error ?? upload.error ?? revert.error} />
    </section>
  );
}
