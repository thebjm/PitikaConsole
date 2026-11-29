import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AppSettingsResponse, RecordingMode, Recording } from "@pitikaconsole/shared";
import { Button, ErrorText, SelectField, TextField } from "../../components/ui";
import { apiClient, queryKeys } from "../../lib/api";
import { useHasRole } from "../../lib/session";
import { useWorkspaceStore } from "../../stores/workspace";
import { formatBytes, formatClock } from "./castPlayback";
import { recordingPanelRequest } from "./links";

const MODE_LABELS: Record<RecordingMode, string> = {
  off: "Off: never record",
  "per-connection": "Per connection: only connections marked “Record sessions”",
  all: "All sessions: every SSH, RDP, VNC and Telnet session",
};

const STATUS_LABELS: Record<Recording["status"], string> = {
  recording: "recording now",
  complete: "complete",
  truncated: "size limit reached",
  missing: "file missing",
  failed: "failed",
};

function duration(r: Recording): string {
  if (r.endedAt === null) return "—";
  return formatClock((Date.parse(r.endedAt) - Date.parse(r.startedAt)) / 1000);
}

/** Recording settings (admins): global mode, retention and discovery's public-range switch. */
function RecordingSettings({ data }: { data: AppSettingsResponse }) {
  const queryClient = useQueryClient();
  const [mode, setMode] = useState<RecordingMode>(data.settings.recordings.mode);
  const [days, setDays] = useState(String(data.settings.recordings.retentionDays));
  const [allowPublic, setAllowPublic] = useState(data.settings.discovery.allowPublicRanges);
  const save = useMutation({
    mutationFn: () =>
      apiClient.updateSettings({
        recordings: { mode, retentionDays: Number(days) },
        discovery: { allowPublicRanges: allowPublic },
      }),
    onSuccess: (next) => {
      queryClient.setQueryData(queryKeys.settings, next);
      void queryClient.invalidateQueries({ queryKey: queryKeys.allRecordings });
    },
  });
  const daysValid = /^\d+$/.test(days) && Number(days) >= 1 && Number(days) <= 3650;
  return (
    <section
      aria-label="Recording settings"
      className="mb-5 rounded-lg border border-slate-200 p-4 dark:border-slate-800"
    >
      <h2 className="mb-2 font-semibold">Settings (admins)</h2>
      <div className="grid gap-3 md:grid-cols-[2fr_1fr]">
        <SelectField
          label="Record sessions"
          value={mode}
          onChange={(e) => {
            setMode(e.target.value as RecordingMode);
          }}
        >
          {(Object.keys(MODE_LABELS) as RecordingMode[]).map((m) => (
            <option key={m} value={m}>
              {MODE_LABELS[m]}
            </option>
          ))}
        </SelectField>
        <TextField
          label="Keep recordings (days)"
          inputMode="numeric"
          value={days}
          onChange={(e) => {
            setDays(e.target.value);
          }}
        />
      </div>
      <label className="mt-3 flex items-start gap-2">
        <input
          type="checkbox"
          className="mt-0.5"
          checked={allowPublic}
          onChange={(e) => {
            setAllowPublic(e.target.checked);
          }}
        />
        <span>
          Allow discovery scans of public (internet) address ranges
          <span className="block text-xs text-slate-500">
            Off by default. Scanning networks you do not own may be illegal or against your
            provider’s terms.
          </span>
        </span>
      </label>
      <p className="mt-3 text-xs text-slate-500">
        Only terminal output and the screen are recorded, never keystrokes (they can contain
        passwords). Files over {data.recording.maxRecordingMb} MB stop recording; the oldest
        recordings are removed when all of them pass {data.recording.maxTotalMb} MB.
      </p>
      <div className="mt-3 flex items-center gap-3">
        <Button
          variant="primary"
          disabled={!daysValid || save.isPending}
          onClick={() => {
            save.mutate();
          }}
        >
          Save
        </Button>
        {save.isSuccess ? <span className="text-xs text-emerald-600">Saved</span> : null}
      </div>
      <ErrorText error={save.error} />
    </section>
  );
}

/** Recorded sessions. Admins see all (and can delete), operators their own, viewers none. */
export function RecordingsPanel() {
  if (!useHasRole("operator")) {
    return (
      <p className="p-6 text-sm text-slate-500">Recordings need the operator or admin role.</p>
    );
  }
  return <RecordingsList />;
}

function RecordingsList() {
  const isAdmin = useHasRole("admin");
  const openPanel = useWorkspaceStore((s) => s.openPanel);
  const queryClient = useQueryClient();
  const [device, setDevice] = useState("");
  const [user, setUser] = useState("");
  const settings = useQuery({
    queryKey: queryKeys.settings,
    queryFn: ({ signal }) => apiClient.getSettings(signal),
  });
  const filter = useMemo(() => {
    const f: Record<string, string> = {};
    if (device !== "") f.device = device;
    if (user !== "") f.user = user;
    return f;
  }, [device, user]);
  const recordings = useQuery({
    queryKey: queryKeys.recordings(filter),
    queryFn: ({ signal }) => apiClient.listRecordings(filter, signal),
    // Live recordings change state when their session ends.
    refetchInterval: (query) =>
      query.state.data?.some((r) => r.status === "recording") === true ? 5000 : false,
  });
  const devices = useQuery({
    queryKey: queryKeys.devices(),
    queryFn: ({ signal }) => apiClient.listDevices({}, signal),
  });
  const users = useQuery({
    queryKey: queryKeys.users,
    queryFn: ({ signal }) => apiClient.listUsers(signal),
    enabled: isAdmin,
  });
  const remove = useMutation({
    mutationFn: (id: string) => apiClient.deleteRecording(id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.allRecordings });
    },
  });
  const items = recordings.data ?? [];
  const availability = settings.data?.recording;

  return (
    <div className="h-full overflow-y-auto p-6 text-sm text-slate-800 dark:text-slate-200">
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <h1 className="text-lg font-semibold">Recordings</h1>
        <span className="text-xs text-slate-500">{items.length} shown</span>
        <Button
          className="ml-auto"
          onClick={() => {
            void recordings.refetch();
          }}
        >
          Refresh
        </Button>
      </div>
      {availability?.hint ? (
        <p className="mb-3 rounded-md border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200">
          {availability.hint}
        </p>
      ) : null}
      {isAdmin && settings.data ? (
        // Keyed by the saved values so the form starts over when they change elsewhere.
        <RecordingSettings key={JSON.stringify(settings.data.settings)} data={settings.data} />
      ) : null}
      <ErrorText error={settings.error} />
      <fieldset aria-label="Recording filters" className="mb-3 grid gap-3 sm:grid-cols-3">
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
        {isAdmin ? (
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
        ) : null}
      </fieldset>
      <ErrorText error={recordings.error ?? remove.error} />
      <div className="overflow-x-auto">
        <table className="w-full min-w-[760px] text-left">
          <thead className="text-xs text-slate-500">
            <tr>
              <th className="pb-1">Started</th>
              <th>User</th>
              <th>Device</th>
              <th>Type</th>
              <th>Length</th>
              <th>Size</th>
              <th>Status</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {items.map((r) => (
              <tr key={r.id} className="border-t border-slate-200 dark:border-slate-800">
                <td className="py-1.5 pr-3 whitespace-nowrap">
                  {new Date(r.startedAt).toLocaleString()}
                </td>
                <td className="py-1.5 pr-3">{r.username}</td>
                <td className="py-1.5 pr-3">
                  {r.deviceName} <span className="text-xs text-slate-500">{r.host}</span>
                </td>
                <td className="py-1.5 pr-3 uppercase">{r.protocol}</td>
                <td className="py-1.5 pr-3 tabular-nums">{duration(r)}</td>
                <td className="py-1.5 pr-3 tabular-nums">{formatBytes(r.sizeBytes)}</td>
                <td
                  className={`py-1.5 pr-3 ${r.status === "recording" ? "text-rose-600 dark:text-rose-400" : r.status === "complete" ? "" : "text-amber-700 dark:text-amber-300"}`}
                >
                  {STATUS_LABELS[r.status]}
                </td>
                <td className="py-1.5 text-right whitespace-nowrap">
                  <Button
                    variant="ghost"
                    disabled={
                      r.status === "missing" || (r.status === "recording" && r.format === "guac")
                    }
                    onClick={() => {
                      openPanel(recordingPanelRequest(r));
                    }}
                  >
                    Play
                  </Button>
                  <a
                    className="px-2 text-xs text-sky-700 hover:underline dark:text-sky-300"
                    href={apiClient.recordingFileUrl(r.id)}
                    download
                  >
                    Download
                  </a>
                  {isAdmin ? (
                    <Button
                      variant="ghost"
                      className="text-rose-600 dark:text-rose-400"
                      disabled={r.status === "recording" || remove.isPending}
                      onClick={() => {
                        if (window.confirm(`Delete this recording of ${r.deviceName}?`)) {
                          remove.mutate(r.id);
                        }
                      }}
                    >
                      Delete
                    </Button>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {items.length === 0 && !recordings.isPending ? (
        <p className="mt-3 text-slate-500">
          No recordings yet. An admin turns recording on per connection (“Record sessions”) or for
          every session above.
        </p>
      ) : null}
    </div>
  );
}
