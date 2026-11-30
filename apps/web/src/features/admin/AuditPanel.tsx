import { useMemo, useState } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import {
  AUDIT_EXPORT_FORMATS,
  AUDIT_EXPORT_LABELS,
  AUDIT_EXPORT_MAX_ROWS,
} from "@pitikaconsole/shared";
import type { AuditExportFormat, AuditResult } from "@pitikaconsole/shared";
import { Button, ErrorText, SelectField, TextField } from "../../components/ui";
import type { Recording } from "@pitikaconsole/shared";
import { apiClient, queryKeys } from "../../lib/api";
import { useWorkspaceStore } from "../../stores/workspace";
import { recordingIdOf, recordingPanelRequest } from "../recordings/links";
import { localToIso } from "./auditCsv";

const PAGE_SIZE = 50;

/** Suggestions for the action box; a trailing * matches a prefix. */
const ACTION_PRESETS = [
  ["login", "Sign-ins"],
  ["service.*", "Service actions and logs"],
  ["session.*", "Sessions (SSH, RDP, VNC, Telnet)"],
  ["web.*", "Web tabs"],
  ["sftp.*", "SFTP file operations"],
  ["device.*", "Device changes"],
  ["connection.*", "Connection changes"],
  ["credential.*", "Credential changes"],
  ["hostkey.*", "Host keys"],
  ["user.*", "User changes"],
  ["vault.*", "Vault"],
  ["access.denied", "Access denied"],
  ["discovery.*", "Discovery scans"],
  ["vulnscan.*", "Vulnerability scans"],
  ["inventory.import", "Imports"],
  ["recording.*", "Recordings (views, deletes, cleanup)"],
  ["settings.*", "Server settings (vault lock, AD/LDAP, HTTPS)"],
  ["audit.export", "Audit exports"],
] as const;

/** Read-only, newest-first view of the append-only audit log (admins). */
export function AuditPanel() {
  const openPanel = useWorkspaceStore((s) => s.openPanel);
  const [action, setAction] = useState("");
  const [user, setUser] = useState("");
  const [device, setDevice] = useState("");
  const [result, setResult] = useState<AuditResult | "">("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [exportFormat, setExportFormat] = useState<AuditExportFormat>("csv");

  const users = useQuery({
    queryKey: queryKeys.users,
    queryFn: ({ signal }) => apiClient.listUsers(signal),
  });
  const devices = useQuery({
    queryKey: queryKeys.devices(),
    queryFn: ({ signal }) => apiClient.listDevices({}, signal),
  });

  const filter = useMemo(() => {
    const f: Record<string, string> = {};
    if (action.trim() !== "") f.action = action.trim();
    if (user !== "") f.user = user;
    if (device !== "") f.device = device;
    if (result !== "") f.result = result;
    const fromIso = localToIso(from);
    const toIso = localToIso(to);
    if (fromIso) f.from = fromIso;
    if (toIso) f.to = toIso;
    return f;
  }, [action, user, device, result, from, to]);

  const audit = useInfiniteQuery({
    queryKey: queryKeys.audit(filter),
    queryFn: ({ pageParam, signal }) =>
      apiClient.listAudit(
        { limit: PAGE_SIZE, ...filter, ...(pageParam ? { cursor: pageParam } : {}) },
        signal,
      ),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor,
  });
  const entries = audit.data?.pages.flatMap((page) => page.items) ?? [];
  const deviceNames = useMemo(
    () => new Map((devices.data ?? []).map((d) => [d.id, d.name])),
    [devices.data],
  );
  const deviceName = (id: string) => deviceNames.get(id) ?? id.slice(0, 8);
  const filtered = Object.keys(filter).length > 0;

  return (
    <div className="h-full overflow-y-auto p-6 text-sm text-slate-800 dark:text-slate-200">
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <h1 className="text-lg font-semibold">Audit log</h1>
        <span className="text-xs text-slate-500">
          {entries.length} loaded{audit.hasNextPage ? " (more available)" : ""}
        </span>
        <div className="ml-auto flex gap-2">
          <Button
            onClick={() => {
              void audit.refetch();
            }}
          >
            Refresh
          </Button>
          <select
            aria-label="Export format"
            className="rounded-md border border-slate-300 bg-transparent px-2 py-1 text-sm dark:border-slate-700"
            value={exportFormat}
            onChange={(event) => {
              setExportFormat(event.target.value as AuditExportFormat);
            }}
          >
            {AUDIT_EXPORT_FORMATS.map((format) => (
              <option key={format} value={format}>
                {AUDIT_EXPORT_LABELS[format]}
              </option>
            ))}
          </select>
          <a
            className="inline-flex items-center rounded-md border border-slate-300 px-3 py-1.5 text-sm font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
            href={apiClient.auditExportUrl(exportFormat, filter)}
            download
            title={`Exports every entry matching the filters (up to ${AUDIT_EXPORT_MAX_ROWS.toLocaleString()}), not just the loaded ones`}
          >
            Export
          </a>
        </div>
      </div>
      <fieldset
        aria-label="Audit filters"
        className="mb-3 grid gap-3 sm:grid-cols-3 lg:grid-cols-6"
      >
        <SelectField
          label="User"
          value={user}
          onChange={(e) => {
            setUser(e.target.value);
          }}
        >
          <option value="">Anyone</option>
          {(users.data ?? []).map((u) => (
            <option key={u.id} value={u.id}>
              {u.username}
            </option>
          ))}
        </SelectField>
        <SelectField
          label="Device"
          value={device}
          onChange={(e) => {
            setDevice(e.target.value);
          }}
        >
          <option value="">Any device</option>
          {(devices.data ?? []).map((d) => (
            <option key={d.id} value={d.id}>
              {d.name}
            </option>
          ))}
        </SelectField>
        <div>
          <TextField
            label="Action"
            placeholder="service.*, login…"
            list="audit-action-presets"
            value={action}
            onChange={(e) => {
              setAction(e.target.value);
            }}
          />
          <datalist id="audit-action-presets">
            {ACTION_PRESETS.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </datalist>
        </div>
        <SelectField
          label="Result"
          value={result}
          onChange={(e) => {
            setResult(e.target.value as AuditResult | "");
          }}
        >
          <option value="">Any result</option>
          <option value="success">Success</option>
          <option value="failure">Failure</option>
          <option value="denied">Denied</option>
        </SelectField>
        <TextField
          label="From"
          type="datetime-local"
          value={from}
          onChange={(e) => {
            setFrom(e.target.value);
          }}
        />
        <TextField
          label="Until"
          type="datetime-local"
          value={to}
          onChange={(e) => {
            setTo(e.target.value);
          }}
        />
      </fieldset>
      {filtered ? (
        <Button
          variant="ghost"
          className="mb-2 text-xs"
          onClick={() => {
            setAction("");
            setUser("");
            setDevice("");
            setResult("");
            setFrom("");
            setTo("");
          }}
        >
          Clear filters
        </Button>
      ) : null}
      <ErrorText error={audit.error} />
      <div className="overflow-x-auto">
        <table className="w-full min-w-[820px] text-left">
          <thead className="text-xs text-slate-500">
            <tr>
              <th className="pb-1">Time</th>
              <th>User</th>
              <th>Action</th>
              <th>Result</th>
              <th>Device</th>
              <th>Target</th>
              <th>Client</th>
            </tr>
          </thead>
          <tbody>
            {entries.map((entry) => (
              <tr
                key={entry.id}
                className="border-t border-slate-200 align-top dark:border-slate-800"
              >
                <td className="py-1.5 pr-3 whitespace-nowrap">
                  {new Date(entry.ts).toLocaleString()}
                </td>
                <td className="py-1.5 pr-3">{entry.username ?? "—"}</td>
                <td className="py-1.5 pr-3 font-mono text-xs">{entry.action}</td>
                <td
                  className={`py-1.5 pr-3 ${entry.result === "success" ? "text-emerald-600 dark:text-emerald-400" : "text-rose-600 dark:text-rose-400"}`}
                >
                  {entry.result}
                </td>
                <td className="py-1.5 pr-3 text-xs">
                  {entry.deviceId ? deviceName(entry.deviceId) : ""}
                  {entry.protocol ? (
                    <span className="block text-slate-500">{entry.protocol}</span>
                  ) : null}
                </td>
                <td className="py-1.5 pr-3 font-mono text-xs break-all">
                  {entry.target ?? ""}
                  {entry.detail ? (
                    <span className="block text-slate-500">{JSON.stringify(entry.detail)}</span>
                  ) : null}
                  {(() => {
                    const recordingId =
                      recordingIdOf(entry.detail) ??
                      (entry.target?.startsWith("recording:") === true &&
                      entry.action !== "recording.delete"
                        ? recordingIdOf({ recording: entry.target.slice("recording:".length) })
                        : null);
                    return recordingId ? (
                      <Button
                        variant="ghost"
                        className="mt-1 !px-2 !py-0.5 font-sans text-xs"
                        onClick={() => {
                          openPanel(
                            recordingPanelRequest({
                              id: recordingId,
                              deviceName: entry.deviceId ? deviceName(entry.deviceId) : "session",
                              protocol: (entry.protocol ?? "session") as Recording["protocol"],
                            }),
                          );
                        }}
                      >
                        Play recording
                      </Button>
                    ) : null;
                  })()}
                </td>
                <td className="py-1.5 text-slate-500">{entry.clientIp ?? ""}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {entries.length === 0 && !audit.isPending ? (
        <p className="mt-3 text-slate-500">
          {filtered ? "No entries match the filters." : "No entries."}
        </p>
      ) : null}
      {audit.hasNextPage ? (
        <Button
          className="mt-3"
          onClick={() => {
            void audit.fetchNextPage();
          }}
          disabled={audit.isFetchingNextPage}
        >
          {audit.isFetchingNextPage ? "Loading…" : "Load older entries"}
        </Button>
      ) : null}
    </div>
  );
}
