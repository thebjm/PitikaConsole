import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { EngineChoice } from "@pitikaconsole/shared";
import { Button, SelectField } from "../../components/ui";
import { apiClient, queryKeys } from "../../lib/api";
import { useWorkspaceStore } from "../../stores/workspace";

const SECTION = "rounded-lg border border-slate-200 p-4 dark:border-slate-800";
const HINT = "mt-1 text-xs text-slate-500 dark:text-slate-400";

const RDP_SECURITY_NOTE = "Security mode “RDP”";

/**
 * Settings → PitikaEngine, admins only: is our own engine installed and what can it carry, the
 * engine new connections get, an opt-in bulk switch for existing connections, and a button for
 * the built-in test display.
 */
export function EngineSection() {
  const openPanel = useWorkspaceStore((s) => s.openPanel);
  const queryClient = useQueryClient();
  const info = useQuery({
    queryKey: queryKeys.engineInfo,
    queryFn: ({ signal }) => apiClient.engineInfo(signal),
  });
  const settings = useQuery({
    queryKey: queryKeys.settings,
    queryFn: ({ signal }) => apiClient.getSettings(signal),
  });
  const saveDefault = useMutation({
    mutationFn: (defaultEngine: EngineChoice) =>
      apiClient.updateSettings({ engine: { defaultEngine } }),
    onSuccess: (next) => {
      queryClient.setQueryData(queryKeys.settings, next);
    },
  });
  const [switchNote, setSwitchNote] = useState<string | null>(null);
  const switchExisting = useMutation({
    mutationFn: async (): Promise<{ applied: boolean; message: string | null }> => {
      const preview = await apiClient.switchExistingToPitika(false);
      if (preview.switched === 0) {
        return {
          applied: false,
          message:
            preview.skipped > 0
              ? `No connection to switch. ${String(preview.skipped)} stay on Classic (${RDP_SECURITY_NOTE}).`
              : "Every Telnet, VNC and RDP connection already uses PitikaEngine.",
        };
      }
      const skippedText =
        preview.skipped > 0
          ? ` ${String(preview.skipped)} with ${RDP_SECURITY_NOTE} stay on Classic.`
          : "";
      const ok = window.confirm(
        `Switch ${String(preview.switched)} existing Telnet/VNC/RDP connection(s) from Classic to PitikaEngine?${skippedText} You can set any connection back to Classic in Edit device.`,
      );
      if (!ok) return { applied: false, message: null };
      const done = await apiClient.switchExistingToPitika(true);
      return {
        applied: true,
        message: `Switched ${String(done.switched)} connection(s) to PitikaEngine.${
          done.skipped > 0 ? ` ${String(done.skipped)} stay on Classic (${RDP_SECURITY_NOTE}).` : ""
        }`,
      };
    },
    onSuccess: (result) => {
      setSwitchNote(result.message);
      if (result.applied) void queryClient.invalidateQueries({ queryKey: queryKeys.allDevices });
    },
  });
  const data = info.data;
  const defaultEngine = settings.data?.settings.engine.defaultEngine;
  return (
    <section className={SECTION} aria-labelledby="settings-pitikaengine">
      <h2 id="settings-pitikaengine" className="mb-1 text-sm font-semibold">
        PitikaEngine
      </h2>
      <p className={HINT}>
        PitikaConsole&apos;s own remote display engine for Telnet, VNC and RDP. Classic, the older
        bundled engine, stays available per connection as a fallback.
      </p>
      {info.isPending ? <p className="mt-2 text-sm">Checking…</p> : null}
      {info.isError ? (
        <p role="alert" className="mt-2 text-sm text-red-600">
          Could not read the PitikaEngine status.
        </p>
      ) : null}
      {data ? (
        <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
          <dt className="text-slate-500">Status</dt>
          <dd data-testid="engine-status">
            {data.available ? `Installed, version ${data.version ?? "?"}` : "Not available"}
          </dd>
          {data.problem !== null ? (
            <>
              <dt className="text-slate-500">Problem</dt>
              <dd className="text-amber-700 dark:text-amber-400">{data.problem}</dd>
            </>
          ) : null}
          <dt className="text-slate-500">Can carry</dt>
          <dd>
            {data.enabledProtocols.length > 0
              ? data.enabledProtocols.map((p) => p.toUpperCase()).join(", ")
              : "No connection types yet (test display only)"}
          </dd>
          <dt className="text-slate-500">Open sessions</dt>
          <dd>{data.running}</dd>
        </dl>
      ) : null}

      <div className="mt-3 max-w-sm">
        <SelectField
          label="Default engine for new connections"
          value={defaultEngine ?? ""}
          disabled={defaultEngine === undefined || saveDefault.isPending}
          onChange={(e) => {
            saveDefault.mutate(e.target.value === "classic" ? "classic" : "pitika");
          }}
        >
          {defaultEngine === undefined ? <option value="">Loading…</option> : null}
          <option value="pitika">PitikaEngine</option>
          <option value="classic">Classic</option>
        </SelectField>
      </div>
      <p className={HINT} data-testid="engine-default-hint">
        New Telnet, VNC and RDP connections (Add connection, imports and discovery) get this engine.
        Existing connections keep the engine they have.
      </p>
      {saveDefault.isError ? (
        <p role="alert" className="mt-1 text-sm text-red-600">
          Could not save the default engine.
        </p>
      ) : null}

      <div className="mt-3 flex flex-wrap gap-2">
        <Button
          disabled={switchExisting.isPending}
          onClick={() => {
            setSwitchNote(null);
            switchExisting.mutate();
          }}
        >
          Switch existing connections to PitikaEngine…
        </Button>
        <Button
          disabled={data?.available !== true}
          onClick={() => {
            openPanel({
              id: `display:demo:${String(Date.now())}`,
              component: "display",
              title: "PitikaEngine test display",
              params: { demo: true },
            });
          }}
        >
          Open test display
        </Button>
      </div>
      <p className={HINT}>
        The switch only runs after you confirm. It first shows how many connections it changes, and
        it is recorded in the audit log.
      </p>
      {switchNote !== null ? (
        <p role="status" className="mt-1 text-sm" data-testid="engine-switch-result">
          {switchNote}
        </p>
      ) : null}
      {switchExisting.isError ? (
        <p role="alert" className="mt-1 text-sm text-red-600">
          Could not switch the connections.
        </p>
      ) : null}
    </section>
  );
}
