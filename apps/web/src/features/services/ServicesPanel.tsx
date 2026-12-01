import { useMemo, useRef, useState } from "react";
import type { IDockviewPanelProps } from "dockview-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SUDO_PASSWORD_ERROR_CODES } from "@pitikaconsole/shared";
import type { ServiceAction, ServiceItem, ServiceKind, ServiceStatus } from "@pitikaconsole/shared";
import { Button, Dialog, ErrorText } from "../../components/ui";
import { apiClient } from "../../lib/api";
import { errorMessage, isApiError } from "../../lib/errors";
import { loginRequiredOf, useLoginPromptStore } from "../../lib/signIn";
import { useHasRole } from "../../lib/session";
import { LogViewer } from "./LogViewer";

export interface ServicesPanelParams {
  connectionId: string;
  kind: ServiceKind;
  label?: string;
}

const STATUS_STYLES: Record<ServiceStatus, string> = {
  running: "bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300",
  stopped: "bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300",
  failed: "bg-rose-100 text-rose-800 dark:bg-rose-900/40 dark:text-rose-300",
  changing: "bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300",
  unknown: "bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400",
};

const ACTION_LABEL: Record<ServiceAction, string> = {
  start: "Start",
  stop: "Stop",
  restart: "Restart",
};

const KIND_WORD: Record<ServiceKind, string> = {
  systemd: "unit",
  windows: "service",
  docker: "container",
};

/** Error codes that need a hint on what to do next. */
function hintFor(error: unknown): string | null {
  if (isApiError(error, undefined, "hostkey_unknown")) {
    return "Open an SSH terminal to this device once (from its menu) and accept the host key, then refresh.";
  }
  if (isApiError(error, undefined, "vault_locked"))
    return "Unlock the vault from the yellow banner, then refresh.";
  if (isApiError(error, undefined, "docker_unavailable")) {
    return "On the device: sudo usermod -aG docker <ssh user>, then sign in again (or restart sshd sessions).";
  }
  return null;
}

/** True when sudo wants a password (none given yet, or the last one was not accepted). */
function isSudoPasswordError(error: unknown): boolean {
  return SUDO_PASSWORD_ERROR_CODES.some((code) => isApiError(error, undefined, code));
}

/** Which actions make sense for a row (stopping a stopped service is just noise). */
function actionsFor(item: ServiceItem): ServiceAction[] {
  if (item.status === "running") return ["restart", "stop"];
  if (item.status === "stopped" || item.status === "failed") return ["start"];
  return ["start", "stop", "restart"];
}

export function ServicesPanel({ params }: IDockviewPanelProps<ServicesPanelParams>) {
  const { connectionId, kind } = params;
  const canOperate = useHasRole("operator");
  const queryClient = useQueryClient();
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<ServiceStatus | "all">("all");
  const [pending, setPending] = useState<{ item: ServiceItem; action: ServiceAction } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [detailsFor, setDetailsFor] = useState<ServiceItem | null>(null);
  const [logsFor, setLogsFor] = useState<ServiceItem | null>(null);
  const listKey = ["services", connectionId] as const;
  /**
   * The sudo password field is uncontrolled: its value is read once when the action is sent and
   * cleared at once, so it is never kept in React or TanStack Query state (mutation variables
   * only hold the service and the action).
   */
  const sudoInput = useRef<HTMLInputElement>(null);
  const [askSudo, setAskSudo] = useState(false);

  const list = useQuery({
    queryKey: listKey,
    queryFn: ({ signal }) => apiClient.listServices(connectionId, signal),
    retry: false,
    refetchOnWindowFocus: false,
  });

  const details = useQuery({
    queryKey: ["service", connectionId, detailsFor?.id ?? ""],
    queryFn: ({ signal }) => apiClient.getService(connectionId, detailsFor?.id ?? "", signal),
    enabled: detailsFor !== null,
    retry: false,
  });

  const act = useMutation({
    mutationFn: ({ item, action }: { item: ServiceItem; action: ServiceAction }) => {
      const field = sudoInput.current;
      const sudoPassword = field && field.value !== "" ? field.value : undefined;
      if (field) field.value = "";
      return apiClient.serviceAction(connectionId, item.id, action, sudoPassword);
    },
    onError: (error) => {
      if (isSudoPasswordError(error)) {
        setAskSudo(true);
        setTimeout(() => sudoInput.current?.focus(), 0);
      }
    },
    onSuccess: (result, { item, action }) => {
      setPending(null);
      setAskSudo(false);
      setNotice(
        `${ACTION_LABEL[action]} ${item.name}: done${result.item ? ` (now ${result.item.state})` : ""}.`,
      );
      void queryClient.invalidateQueries({ queryKey: listKey });
      void queryClient.invalidateQueries({ queryKey: ["service", connectionId, item.id] });
    },
  });

  const items = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return (list.data?.items ?? []).filter(
      (item) =>
        (statusFilter === "all" || item.status === statusFilter) &&
        (needle === "" ||
          item.name.toLowerCase().includes(needle) ||
          item.description.toLowerCase().includes(needle)),
    );
  }, [list.data, search, statusFilter]);

  const counts = useMemo(() => {
    const all = list.data?.items ?? [];
    return {
      running: all.filter((i) => i.status === "running").length,
      failed: all.filter((i) => i.status === "failed").length,
      total: all.length,
    };
  }, [list.data]);

  // "Sign in with: Ask every time / AD password / My saved credential": the server needs a login
  // for this connection first. Typed logins are kept in server memory until you sign out.
  const loginNeeded = loginRequiredOf(list.error);
  const signIn = useMutation({
    mutationFn: async () => {
      if (loginNeeded === null) return;
      const answer = await useLoginPromptStore.getState().ask({
        connectionId,
        title: params.label ?? "Services",
        detail: loginNeeded,
        message: list.error instanceof Error ? list.error.message : "Enter a login.",
      });
      if (answer === null) return;
      if (answer.personalCredentialId !== undefined) {
        await apiClient.setPersonalConnectionLogin({
          connectionId,
          credentialId: answer.personalCredentialId,
        });
      } else if (answer.login !== undefined) {
        await apiClient.connectionSignIn(connectionId, answer.login);
      }
      await list.refetch();
    },
  });

  const word = KIND_WORD[kind];
  const startupHeader = kind === "systemd" ? "Enabled" : kind === "windows" ? "Startup" : "Health";

  return (
    <div className="flex h-full flex-col text-sm text-slate-800 dark:text-slate-200">
      <div className="flex flex-wrap items-end gap-3 border-b border-slate-200 px-4 py-3 dark:border-slate-800">
        <div>
          <h1 className="text-base font-semibold">{params.label ?? "Services"}</h1>
          <p className="text-xs text-slate-500">
            {list.data
              ? `${list.data.target} · ${String(counts.total)} ${word}s, ${String(counts.running)} running${
                  counts.failed > 0 ? `, ${String(counts.failed)} failed` : ""
                } · ${new Date(list.data.fetchedAt).toLocaleTimeString()}`
              : list.isPending
                ? "Loading…"
                : ""}
            {!canOperate ? " · read-only (viewer)" : ""}
          </p>
        </div>
        <input
          aria-label={`Search ${word}s`}
          placeholder={`Search ${word}s…`}
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
          }}
          className="ml-auto w-56 rounded-md border border-slate-300 bg-white px-2.5 py-1.5 dark:border-slate-700 dark:bg-slate-950"
        />
        <select
          aria-label="Filter by state"
          value={statusFilter}
          onChange={(e) => {
            setStatusFilter(e.target.value as ServiceStatus | "all");
          }}
          className="rounded-md border border-slate-300 bg-white px-2 py-1.5 dark:border-slate-700 dark:bg-slate-950"
        >
          <option value="all">All states</option>
          <option value="running">Running</option>
          <option value="stopped">Stopped</option>
          <option value="failed">Failed</option>
          <option value="changing">Changing</option>
          <option value="unknown">Unknown</option>
        </select>
        <Button
          onClick={() => {
            setNotice(null);
            void list.refetch();
          }}
          disabled={list.isFetching}
        >
          {list.isFetching ? "Refreshing…" : "Refresh"}
        </Button>
      </div>

      {list.error ? (
        <div className="px-4 py-3">
          <ErrorText error={list.error} />
          {hintFor(list.error) ? (
            <p className="mt-1 text-xs text-slate-500">{hintFor(list.error)}</p>
          ) : null}
          {loginNeeded !== null ? (
            <div className="mt-2">
              <Button
                variant="primary"
                disabled={signIn.isPending}
                onClick={() => {
                  signIn.mutate();
                }}
              >
                Sign in to this connection
              </Button>
              <ErrorText error={signIn.error} />
            </div>
          ) : null}
        </div>
      ) : null}
      {notice ? (
        <p role="status" className="px-4 pt-2 text-xs text-emerald-700 dark:text-emerald-400">
          {notice}
        </p>
      ) : null}
      {list.data?.truncated ? (
        <p className="px-4 pt-2 text-xs text-amber-700 dark:text-amber-400">
          Only the first {list.data.items.length} are shown.
        </p>
      ) : null}

      <div className="relative flex min-h-0 flex-1">
        <div className="min-h-0 flex-1 overflow-auto px-4 py-2">
          <table className="w-full min-w-[640px] text-left">
            <thead className="sticky top-0 bg-white text-xs text-slate-500 dark:bg-slate-950">
              <tr>
                <th className="py-1 pr-3">Name</th>
                <th className="pr-3">{kind === "docker" ? "Image" : "Description"}</th>
                <th className="pr-3">State</th>
                <th className="pr-3">{startupHeader}</th>
                <th className="text-right">Actions</th>
              </tr>
            </thead>
            <tbody>
              {items.map((item) => (
                <tr
                  key={item.id}
                  className={`border-t border-slate-200 align-top dark:border-slate-800 ${
                    detailsFor?.id === item.id ? "bg-sky-50 dark:bg-sky-950/30" : ""
                  }`}
                >
                  <td className="py-1.5 pr-3 font-mono text-xs break-all">
                    <button
                      type="button"
                      className="text-left hover:underline"
                      onClick={() => {
                        setDetailsFor(item);
                      }}
                    >
                      {item.name}
                    </button>
                  </td>
                  <td className="py-1.5 pr-3 text-xs text-slate-600 dark:text-slate-400">
                    {item.description}
                  </td>
                  <td className="py-1.5 pr-3 whitespace-nowrap">
                    <span className={`rounded px-1.5 py-0.5 text-xs ${STATUS_STYLES[item.status]}`}>
                      {item.state}
                    </span>
                    {item.subState && item.subState !== item.state ? (
                      <span className="ml-1 text-xs text-slate-500">{item.subState}</span>
                    ) : null}
                  </td>
                  <td className="py-1.5 pr-3 text-xs">
                    {kind === "docker" ? (item.health ?? "—") : (item.startup ?? "—")}
                  </td>
                  <td className="py-1.5 text-right whitespace-nowrap">
                    {canOperate
                      ? actionsFor(item).map((action) => (
                          <button
                            key={action}
                            type="button"
                            onClick={() => {
                              act.reset();
                              setAskSudo(false);
                              setPending({ item, action });
                            }}
                            className={`ml-1 rounded px-2 py-0.5 text-xs font-medium hover:bg-slate-100 dark:hover:bg-slate-800 ${
                              action === "stop"
                                ? "text-rose-700 dark:text-rose-400"
                                : "text-sky-700 dark:text-sky-400"
                            }`}
                          >
                            {ACTION_LABEL[action]}
                          </button>
                        ))
                      : null}
                    {canOperate ? (
                      <button
                        type="button"
                        onClick={() => {
                          setLogsFor(item);
                        }}
                        className="ml-1 rounded px-2 py-0.5 text-xs font-medium text-slate-700 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"
                      >
                        Logs
                      </button>
                    ) : null}
                    <button
                      type="button"
                      onClick={() => {
                        setDetailsFor(item);
                      }}
                      className="ml-1 rounded px-2 py-0.5 text-xs font-medium text-slate-700 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"
                    >
                      Details
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {list.data && items.length === 0 ? (
            <p className="mt-3 text-slate-500">No {word}s match.</p>
          ) : null}
        </div>

        {detailsFor ? (
          <aside
            aria-label={`Details of ${detailsFor.name}`}
            className="absolute inset-y-0 right-0 z-10 w-[min(20rem,100%)] shrink-0 overflow-auto border-l border-slate-200 bg-white p-3 text-xs shadow-xl md:static md:w-80 md:shadow-none dark:border-slate-800 dark:bg-slate-900"
          >
            <div className="mb-2 flex items-center gap-2">
              <h2 className="font-mono text-sm font-semibold break-all">{detailsFor.name}</h2>
              <Button
                variant="ghost"
                className="ml-auto !px-2 !py-0.5 text-xs"
                aria-label="Close details"
                onClick={() => {
                  setDetailsFor(null);
                }}
              >
                Close
              </Button>
            </div>
            {details.isPending ? <p className="text-slate-500">Loading…</p> : null}
            <ErrorText error={details.error} />
            {details.data ? (
              <>
                <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
                  {Object.entries(details.data.properties).map(([key, value]) => (
                    <div key={key} className="contents">
                      <dt className="text-slate-500">{key}</dt>
                      <dd className="break-all">{value}</dd>
                    </div>
                  ))}
                </dl>
                {details.data.statusText ? (
                  <pre className="mt-3 overflow-auto rounded bg-slate-100 p-2 whitespace-pre-wrap dark:bg-slate-900">
                    {details.data.statusText}
                  </pre>
                ) : null}
              </>
            ) : null}
          </aside>
        ) : null}
      </div>

      {logsFor ? (
        <div className="flex h-2/5 min-h-[12rem] flex-col">
          <LogViewer
            key={logsFor.id}
            connectionId={connectionId}
            item={logsFor}
            onClose={() => {
              setLogsFor(null);
            }}
          />
        </div>
      ) : null}

      <Dialog
        open={pending !== null}
        title={pending ? `${ACTION_LABEL[pending.action]} ${pending.item.name}?` : "Confirm"}
        onClose={() => {
          if (!act.isPending) setPending(null);
        }}
      >
        {pending ? (
          <div className="space-y-3 text-sm">
            <p>
              {ACTION_LABEL[pending.action]} the {word}{" "}
              <span className="font-mono">{pending.item.name}</span> on{" "}
              {list.data?.target ?? "this device"}? This is written to the audit log.
            </p>
            {pending.action !== "start" && kind !== "docker" ? (
              <p className="text-xs text-amber-700 dark:text-amber-400">
                If this is the service you are connected through (for example sshd), you may lose
                access.
              </p>
            ) : null}
            {act.error ? (
              <div>
                <p role="alert" className="text-sm text-rose-600 dark:text-rose-400">
                  {errorMessage(act.error)}
                </p>
              </div>
            ) : null}
            {askSudo ? (
              <label className="block text-sm">
                <span className="font-medium">sudo password</span>
                <input
                  ref={sudoInput}
                  type="password"
                  name="sudo-password"
                  autoComplete="off"
                  spellCheck={false}
                  aria-label="sudo password"
                  className="mt-1 w-full rounded border border-slate-300 bg-white px-2 py-1 dark:border-slate-700 dark:bg-slate-950"
                  disabled={act.isPending}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !act.isPending) act.mutate(pending);
                  }}
                />
                <span className="mt-1 block text-xs text-slate-500">
                  Sent once with this action and passed straight to sudo. Not saved or logged.
                </span>
              </label>
            ) : null}
            <div className="flex justify-end gap-2">
              <Button
                onClick={() => {
                  setPending(null);
                }}
                disabled={act.isPending}
              >
                Cancel
              </Button>
              <Button
                variant={pending.action === "stop" ? "danger" : "primary"}
                disabled={act.isPending}
                onClick={() => {
                  act.mutate(pending);
                }}
              >
                {act.isPending ? "Working…" : ACTION_LABEL[pending.action]}
              </Button>
            </div>
          </div>
        ) : null}
      </Dialog>
    </div>
  );
}
