import { useState } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { Button, ErrorText, TextField } from "../../components/ui";
import { apiClient, queryKeys } from "../../lib/api";

const PAGE_SIZE = 50;

/** Read-only, newest-first view of the append-only audit log. */
export function AuditPanel() {
  const [action, setAction] = useState("");
  const filter = action.trim() === "" ? {} : { action: action.trim() };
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

  return (
    <div className="h-full overflow-y-auto p-6 text-sm text-slate-800 dark:text-slate-200">
      <div className="mb-4 flex flex-wrap items-end gap-3">
        <h1 className="text-lg font-semibold">Audit log</h1>
        <TextField
          label="Filter by action"
          placeholder="login, device.create…"
          value={action}
          onChange={(e) => {
            setAction(e.target.value);
          }}
          className="ml-auto w-56"
        />
        <Button
          onClick={() => {
            void audit.refetch();
          }}
        >
          Refresh
        </Button>
      </div>
      <ErrorText error={audit.error} />
      <div className="overflow-x-auto">
        <table className="w-full min-w-[720px] text-left">
          <thead className="text-xs text-slate-500">
            <tr>
              <th className="pb-1">Time</th>
              <th>User</th>
              <th>Action</th>
              <th>Result</th>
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
                <td className="py-1.5 pr-3 font-mono text-xs break-all">
                  {entry.target ?? ""}
                  {entry.detail ? (
                    <span className="block text-slate-500">{JSON.stringify(entry.detail)}</span>
                  ) : null}
                </td>
                <td className="py-1.5 text-slate-500">{entry.clientIp ?? ""}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {entries.length === 0 && !audit.isPending ? (
        <p className="mt-3 text-slate-500">No entries.</p>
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
