import { useQuery } from "@tanstack/react-query";
import { apiClient, queryKeys } from "../lib/api";
import { useControlChannelStore } from "../stores/controlChannel";
import { countActive, useTerminalsStore } from "../stores/terminals";
import type { ControlChannelStatus } from "../stores/controlChannel";

const CHANNEL_LABEL: Record<ControlChannelStatus, string> = {
  connecting: "Connecting",
  open: "Live",
  reconnecting: "Reconnecting",
  closed: "Disconnected",
};

function Dot({ ok }: { ok: boolean | null }) {
  const color = ok === null ? "bg-amber-400" : ok ? "bg-emerald-500" : "bg-rose-500";
  return <span aria-hidden="true" className={`inline-block h-2 w-2 rounded-full ${color}`} />;
}

export function StatusBar() {
  const health = useQuery({
    queryKey: queryKeys.health,
    queryFn: ({ signal }) => apiClient.getHealth(signal),
    refetchInterval: 30_000,
    retry: 1,
  });
  const channel = useControlChannelStore((state) => state.status);
  const latency = useControlChannelStore((state) => state.latencyMs);
  const active = useTerminalsStore((state) => countActive(state.byPanel));

  const serverOk = health.isPending ? null : health.isSuccess;
  const serverText = health.isPending
    ? "Checking server"
    : health.isSuccess
      ? `Server v${health.data.version}`
      : "Server unreachable";

  return (
    <footer
      role="status"
      aria-live="polite"
      className="flex h-7 shrink-0 items-center gap-4 overflow-x-auto border-t border-slate-200 bg-slate-50 px-3 text-xs whitespace-nowrap text-slate-600 dark:border-slate-800 dark:bg-slate-950 dark:text-slate-400"
    >
      <span className="inline-flex items-center gap-1.5" data-testid="server-status">
        <Dot ok={serverOk} />
        {serverText}
      </span>
      <span className="inline-flex items-center gap-1.5" data-testid="channel-status">
        <Dot ok={channel === "open" ? true : channel === "closed" ? false : null} />
        {CHANNEL_LABEL[channel]}
        {channel === "open" && latency !== null ? ` · ${latency} ms` : ""}
      </span>
      <span className="ml-auto" data-testid="session-count">
        {active === 0
          ? "No active sessions"
          : `${String(active)} active SSH session${active === 1 ? "" : "s"}`}
      </span>
    </footer>
  );
}
