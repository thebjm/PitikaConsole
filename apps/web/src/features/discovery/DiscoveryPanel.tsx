import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { DISCOVERY_PORT_LABELS, suggestConnections } from "@pitikaconsole/shared";
import type { ImportCandidateInput, ImportCommitResponse, ScanHost } from "@pitikaconsole/shared";
import { Button, ErrorText, TextField } from "../../components/ui";
import { apiClient, queryKeys } from "../../lib/api";
import { useHasRole } from "../../lib/session";
import { useWorkspaceStore } from "../../stores/workspace";
import { useVulnDraftStore } from "../vulnscan/vulnDraft";

function parsePorts(text: string): number[] | null {
  const parts = text
    .split(/[\s,]+/)
    .map((p) => p.trim())
    .filter((p) => p !== "");
  if (parts.length === 0) return null;
  const ports = parts.map(Number);
  return ports.every((p) => Number.isInteger(p) && p >= 1 && p <= 65535) ? ports : null;
}

function hostCandidate(host: ScanHost, group: string): ImportCandidateInput {
  return {
    name: host.hostname ?? host.ip,
    host: host.ip,
    group: group.trim() === "" ? null : group.trim(),
    osType: host.osGuess ?? "other",
    notes:
      [
        host.sshBanner ? `SSH: ${host.sshBanner}` : "",
        host.httpTitle ? `Web: ${host.httpTitle}` : "",
        host.httpServer ? `Server: ${host.httpServer}` : "",
      ]
        .filter((line) => line !== "")
        .join("\n") || null,
    connections: suggestConnections(host).map((c) => ({
      protocol: c.protocol,
      port: c.port ?? null,
      options: c.options ?? {},
    })),
    source: "discovery",
  };
}

/** Network discovery: TCP checks from the server, then add chosen hosts as devices. */
export function DiscoveryPanel() {
  // Viewers can't scan (the server refuses too); the menu hides it, a restored tab lands here.
  if (!useHasRole("operator")) {
    return (
      <p className="p-6 text-sm text-slate-500">
        Network discovery needs the operator or admin role.
      </p>
    );
  }
  return <DiscoveryWorkspace />;
}

function DiscoveryWorkspace() {
  const queryClient = useQueryClient();
  const settings = useQuery({
    queryKey: queryKeys.settings,
    queryFn: ({ signal }) => apiClient.getSettings(signal),
  });
  const groups = useQuery({
    queryKey: queryKeys.groups,
    queryFn: ({ signal }) => apiClient.listGroups(signal),
  });
  const [target, setTarget] = useState("");
  const [portsText, setPortsText] = useState<string | null>(null);
  const [reverseDns, setReverseDns] = useState(true);
  const [hints, setHints] = useState(true);
  const [scanId, setScanId] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [group, setGroup] = useState("Discovered");
  const [result, setResult] = useState<ImportCommitResponse | null>(null);
  const openPanel = useWorkspaceStore((s) => s.openPanel);
  const setVulnDraft = useVulnDraftStore((s) => s.setAddresses);

  const defaultPorts = settings.data?.discovery.defaultPorts ?? [];
  const portsValue = portsText ?? defaultPorts.join(", ");
  const ports = parsePorts(portsValue);

  const start = useMutation({
    mutationFn: () =>
      apiClient.startScan({
        target,
        ...(ports && portsText !== null ? { ports } : {}),
        reverseDns,
        hints,
      }),
    onSuccess: (scan) => {
      setScanId(scan.id);
      setSelected(new Set());
      setResult(null);
      queryClient.setQueryData(queryKeys.scan(scan.id), scan);
    },
  });
  // Polled while running; TanStack Query stops the timer when the panel unmounts.
  const scan = useQuery({
    queryKey: queryKeys.scan(scanId ?? ""),
    queryFn: ({ signal }) => apiClient.getScan(scanId ?? "", signal),
    enabled: scanId !== null,
    refetchInterval: (query) => (query.state.data?.state === "running" ? 1000 : false),
  });
  const previous = useQuery({
    queryKey: queryKeys.scans,
    queryFn: ({ signal }) => apiClient.listScans(signal),
    refetchInterval: scan.data?.state === "running" ? 3000 : false,
  });
  const cancel = useMutation({
    mutationFn: (id: string) => apiClient.cancelScan(id),
    onSuccess: (next) => {
      queryClient.setQueryData(queryKeys.scan(next.id), next);
    },
  });
  const commit = useMutation({
    mutationFn: (hosts: ScanHost[]) =>
      apiClient.importCommit({
        source: "discovery",
        skipDuplicates: true,
        devices: hosts.map((h) => hostCandidate(h, group)),
      }),
    onSuccess: (response) => {
      setResult(response);
      setSelected(new Set());
      void queryClient.invalidateQueries({ queryKey: queryKeys.allDevices });
      void queryClient.invalidateQueries({ queryKey: queryKeys.groups });
      if (scanId) void queryClient.invalidateQueries({ queryKey: queryKeys.scan(scanId) });
    },
  });

  const data = scan.data;
  const hosts = useMemo(() => data?.hosts ?? [], [data]);
  const running = data?.state === "running";
  const chosen = hosts.filter((h) => selected.has(h.ip));
  const toggle = (ip: string) => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(ip)) next.delete(ip);
      else next.add(ip);
      return next;
    });
  };
  const percent = data && data.total > 0 ? Math.round((data.scanned / data.total) * 100) : 0;

  return (
    <div className="h-full overflow-y-auto p-6 text-sm text-slate-800 dark:text-slate-200">
      <h1 className="mb-1 text-lg font-semibold">Network discovery</h1>
      <p className="mb-4 max-w-3xl text-xs text-slate-500">
        The server tries TCP connections to common ports (no ping, no raw packets), so it finds what
        the server’s network can reach. Private ranges only
        {settings.data?.settings.discovery.allowPublicRanges
          ? " (public ranges allowed by an admin)"
          : ""}
        ; at most {settings.data?.discovery.maxHosts ?? 1024} addresses per scan. Scans are audited.
      </p>
      <div className="grid max-w-4xl gap-3 md:grid-cols-[1fr_2fr]">
        <TextField
          label="Range"
          placeholder="192.168.1.0/24 or 192.168.1.10-40"
          value={target}
          onChange={(e) => {
            setTarget(e.target.value);
          }}
        />
        <TextField
          label="Ports"
          value={portsValue}
          {...(ports ? {} : { hint: "Comma-separated port numbers (1-65535)" })}
          onChange={(e) => {
            setPortsText(e.target.value);
          }}
        />
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-4">
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={reverseDns}
            onChange={(e) => {
              setReverseDns(e.target.checked);
            }}
          />
          Reverse DNS names
        </label>
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={hints}
            onChange={(e) => {
              setHints(e.target.checked);
            }}
          />
          SSH banner and web page title
        </label>
        <Button
          variant="primary"
          disabled={target.trim() === "" || ports === null || start.isPending || running}
          onClick={() => {
            start.mutate();
          }}
        >
          {running ? "Scanning…" : "Scan"}
        </Button>
        {running ? (
          <Button
            variant="danger"
            onClick={() => {
              cancel.mutate(data.id);
            }}
          >
            Cancel
          </Button>
        ) : null}
      </div>
      <ErrorText error={start.error ?? cancel.error ?? scan.error} />

      {data ? (
        <section aria-label="Scan results" className="mt-5">
          <div className="mb-2 flex flex-wrap items-center gap-3">
            <h2 className="font-semibold">{data.target}</h2>
            <span className="text-xs text-slate-500">
              {data.state === "running"
                ? data.phase === "details"
                  ? "Reading names and banners…"
                  : `${String(data.scanned)} / ${String(data.total)} addresses (${String(percent)}%)`
                : `${data.state} · ${String(data.scanned)} addresses checked`}{" "}
              · {hosts.length} answered
            </span>
            {running ? (
              <progress
                className="h-2 w-40"
                max={data.total}
                value={data.scanned}
                aria-label="Scan progress"
              />
            ) : null}
          </div>
          {data.error ? <p className="text-rose-600">{data.error}</p> : null}
          {hosts.length > 0 ? (
            <>
              <div className="mb-2 flex flex-wrap items-end gap-3">
                <Button
                  variant="ghost"
                  onClick={() => {
                    setSelected(
                      new Set(
                        hosts
                          .filter((h) => h.existingDevices.length === 0 && h.openPorts.length > 0)
                          .map((h) => h.ip),
                      ),
                    );
                  }}
                >
                  Select new hosts with open ports
                </Button>
                <div>
                  <TextField
                    label="Add to group"
                    list="discovery-groups"
                    value={group}
                    hint="An existing group, or a new one"
                    onChange={(e) => {
                      setGroup(e.target.value);
                    }}
                  />
                  <datalist id="discovery-groups">
                    {(groups.data ?? []).map((g) => (
                      <option key={g.id} value={g.name} />
                    ))}
                  </datalist>
                </div>
                <Button
                  variant="primary"
                  disabled={chosen.length === 0 || commit.isPending}
                  onClick={() => {
                    commit.mutate(chosen);
                  }}
                >
                  Add {chosen.length} as devices
                </Button>
                <Button
                  disabled={chosen.length === 0}
                  title="Check the selected hosts for known vulnerabilities (Nuclei)"
                  onClick={() => {
                    setVulnDraft(chosen.map((h) => ({ host: h.ip, ports: [...h.openPorts] })));
                    openPanel({
                      id: "vulnscan",
                      component: "vulnscan",
                      title: "Vulnerability scan",
                    });
                  }}
                >
                  Vulnerability scan {chosen.length} selected
                </Button>
              </div>
              <ErrorText error={commit.error} />
              {result ? (
                <p className="mb-2 text-emerald-700 dark:text-emerald-400" role="status">
                  Added {result.created.length} device(s)
                  {result.skipped.length > 0
                    ? `; skipped ${String(result.skipped.length)} (${result.skipped.map((s) => `${s.host}: ${s.reason}`).join("; ")})`
                    : ""}
                  .
                </p>
              ) : null}
              <div className="overflow-x-auto">
                <table className="w-full min-w-[820px] text-left">
                  <thead className="text-xs text-slate-500">
                    <tr>
                      <th className="w-8 pb-1" />
                      <th>Address</th>
                      <th>Name</th>
                      <th>Open ports</th>
                      <th>Hints</th>
                      <th>Suggested connections</th>
                    </tr>
                  </thead>
                  <tbody>
                    {hosts.map((h) => {
                      const suggestions = suggestConnections(h);
                      return (
                        <tr
                          key={h.ip}
                          className="border-t border-slate-200 align-top dark:border-slate-800"
                        >
                          <td className="py-1.5">
                            <input
                              type="checkbox"
                              aria-label={`Select ${h.ip}`}
                              checked={selected.has(h.ip)}
                              onChange={() => {
                                toggle(h.ip);
                              }}
                            />
                          </td>
                          <td className="py-1.5 pr-3 font-mono text-xs">
                            {h.ip}
                            {h.existingDevices.length > 0 ? (
                              <span className="ml-2 rounded bg-sky-100 px-1.5 py-0.5 font-sans text-[11px] text-sky-800 dark:bg-sky-900 dark:text-sky-200">
                                In inventory: {h.existingDevices.map((d) => d.name).join(", ")}
                              </span>
                            ) : null}
                          </td>
                          <td className="py-1.5 pr-3">
                            {h.hostname ?? <span className="text-slate-400">—</span>}
                            {h.osGuess ? (
                              <span className="block text-xs text-slate-500">{h.osGuess}</span>
                            ) : null}
                          </td>
                          <td className="py-1.5 pr-3 text-xs">
                            {h.openPorts.length === 0
                              ? "none (host answered)"
                              : h.openPorts
                                  .map(
                                    (p) =>
                                      `${String(p)}${DISCOVERY_PORT_LABELS[p] ? ` ${DISCOVERY_PORT_LABELS[p]}` : ""}`,
                                  )
                                  .join(", ")}
                          </td>
                          <td className="py-1.5 pr-3 text-xs break-all text-slate-600 dark:text-slate-300">
                            {h.sshBanner ? <span className="block">{h.sshBanner}</span> : null}
                            {h.httpTitle ? <span className="block">“{h.httpTitle}”</span> : null}
                            {h.httpServer ? (
                              <span className="block text-slate-500">{h.httpServer}</span>
                            ) : null}
                          </td>
                          <td className="py-1.5 text-xs">
                            {suggestions.length === 0
                              ? "—"
                              : suggestions
                                  .map((c) => `${c.protocol.toUpperCase()}:${String(c.port)}`)
                                  .join(", ")}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </>
          ) : !running ? (
            <p className="text-slate-500">No host answered on these ports.</p>
          ) : null}
        </section>
      ) : null}

      {(previous.data ?? []).length > 0 ? (
        <section aria-label="Recent scans" className="mt-6">
          <h2 className="mb-1 font-semibold">Recent scans (kept for an hour)</h2>
          <ul className="space-y-1 text-xs">
            {(previous.data ?? []).map((s) => (
              <li key={s.id}>
                <button
                  type="button"
                  className="text-sky-700 hover:underline dark:text-sky-300"
                  onClick={() => {
                    setScanId(s.id);
                    setSelected(new Set());
                    setResult(null);
                  }}
                >
                  {s.target}
                </button>{" "}
                <span className="text-slate-500">
                  {s.state} · {new Date(s.startedAt).toLocaleTimeString()} · {s.username}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
