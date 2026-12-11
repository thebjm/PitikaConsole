import { useQuery } from "@tanstack/react-query";
import { Button } from "../../components/ui";
import { apiClient, queryKeys } from "../../lib/api";
import { useWorkspaceStore } from "../../stores/workspace";

const SECTION = "rounded-lg border border-slate-200 p-4 dark:border-slate-800";
const HINT = "mt-1 text-xs text-slate-500 dark:text-slate-400";

/**
 * Settings → PitikaEngine (beta), admins only: is our own engine installed, what can it carry,
 * and a button for the built-in test display.
 */
export function EngineSection() {
  const openPanel = useWorkspaceStore((s) => s.openPanel);
  const info = useQuery({
    queryKey: queryKeys.engineInfo,
    queryFn: ({ signal }) => apiClient.engineInfo(signal),
  });
  const data = info.data;
  return (
    <section className={SECTION} aria-labelledby="settings-pitikaengine">
      <h2 id="settings-pitikaengine" className="mb-1 text-sm font-semibold">
        PitikaEngine (beta)
      </h2>
      <p className={HINT}>
        PitikaConsole&apos;s own remote display engine. Connections keep using the Classic engine
        unless their Engine option is set to PitikaEngine (beta).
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
      <Button
        className="mt-3"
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
    </section>
  );
}
