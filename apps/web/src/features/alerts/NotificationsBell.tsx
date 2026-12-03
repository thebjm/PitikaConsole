import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Notification, NotificationList } from "@pitikaconsole/shared";
import { apiClient, queryKeys } from "../../lib/api";
import { errorMessage } from "../../lib/errors";
import { useHasRole } from "../../lib/session";
import { useWorkspaceStore } from "../../stores/workspace";
import { formatWhen } from "./alertHelpers";

function BellIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      aria-hidden="true"
      className="h-4 w-4"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
      <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
    </svg>
  );
}

function Row({
  item,
  canIgnore,
  onRead,
  onIgnore,
  ignoring,
}: {
  item: Notification;
  canIgnore: boolean;
  onRead: (id: string) => void;
  onIgnore: (item: Notification) => void;
  ignoring: boolean;
}) {
  const down = item.kind === "down";
  return (
    <li
      data-testid="notification"
      data-read={item.read ? "true" : "false"}
      className={`flex items-start gap-2 border-t border-slate-100 px-3 py-2 first:border-t-0 dark:border-slate-800 ${
        item.read ? "" : "bg-sky-50/70 dark:bg-sky-950/30"
      }`}
    >
      <span
        aria-hidden="true"
        className={`mt-1.5 inline-block h-2 w-2 shrink-0 rounded-full ${
          down ? "bg-rose-500" : "bg-emerald-500"
        }`}
      />
      <button
        type="button"
        onClick={() => {
          if (!item.read) onRead(item.id);
        }}
        className="min-w-0 flex-1 text-left"
        title={item.read ? undefined : "Mark as read"}
      >
        <span
          className={`block text-sm ${
            item.read ? "text-slate-700 dark:text-slate-300" : "font-medium"
          }`}
        >
          {item.message}
        </span>
        <span className="block text-xs text-slate-500">
          {down ? "Down" : "Back up"} · {formatWhen(item.createdAt)}
          {item.ignored ? " · alerts ignored" : ""}
        </span>
      </button>
      {canIgnore && !item.ignored ? (
        <button
          type="button"
          disabled={ignoring}
          onClick={() => {
            onIgnore(item);
          }}
          title={
            item.connectionId === null
              ? `Stop alerts for ${item.deviceName} (an admin can resume them)`
              : `Stop alerts for ${item.serviceLabel ?? "this service"} on ${item.deviceName} (an admin can resume them)`
          }
          className="shrink-0 rounded border border-slate-300 px-1.5 py-0.5 text-xs text-slate-600 hover:bg-slate-100 disabled:opacity-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
        >
          Ignore
        </button>
      ) : null}
    </li>
  );
}

/**
 * The bell in the top bar: device / service down and up alerts for the devices you can see.
 * In-app alerts are always on; "Ignore" stops them for that device or service until an admin
 * resumes them (Alerts page).
 */
export function NotificationsBell() {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const queryClient = useQueryClient();
  const canIgnore = useHasRole("operator");
  const isAdmin = useHasRole("admin");
  const openPanel = useWorkspaceStore((s) => s.openPanel);
  const list = useQuery({
    queryKey: queryKeys.notifications,
    queryFn: ({ signal }) => apiClient.listNotifications(signal),
    // The control channel says when to refresh; this is only a safety net.
    refetchInterval: 5 * 60_000,
  });
  const save = (data: NotificationList) => {
    queryClient.setQueryData(queryKeys.notifications, data);
  };
  const markRead = useMutation({
    mutationFn: (ids: string[] | "all") =>
      apiClient.markNotificationsRead(ids === "all" ? { all: true } : { ids }),
    onSuccess: save,
  });
  const ignore = useMutation({
    mutationFn: (item: Notification) =>
      apiClient.ignoreAlert({ deviceId: item.deviceId, connectionId: item.connectionId }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.notifications });
      void queryClient.invalidateQueries({ queryKey: queryKeys.alertIgnores });
    },
  });

  useEffect(() => {
    if (!open) return;
    const onDown = (event: PointerEvent) => {
      if (!wrapRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const unread = list.data?.unread ?? 0;
  const items = list.data?.items ?? [];
  const badge = unread > 99 ? "99+" : String(unread);

  return (
    <div ref={wrapRef} className="relative">
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={unread > 0 ? `Notifications, ${String(unread)} unread` : "Notifications"}
        title="Notifications"
        onClick={() => {
          setOpen((v) => !v);
        }}
        className="relative inline-flex h-9 w-9 items-center justify-center rounded-md text-slate-600 hover:bg-slate-100 focus-visible:outline-2 focus-visible:outline-sky-500 dark:text-slate-300 dark:hover:bg-slate-800"
      >
        <BellIcon />
        {unread > 0 ? (
          <span
            data-testid="unread-badge"
            className="absolute -right-0.5 -top-0.5 min-w-4 rounded-full bg-rose-600 px-1 text-center text-[10px] font-semibold leading-4 text-white"
          >
            {badge}
          </span>
        ) : null}
      </button>
      {open ? (
        <div
          role="dialog"
          aria-label="Notifications"
          className="absolute right-0 z-30 mt-1 flex max-h-[calc(100dvh-4rem)] w-[min(24rem,calc(100vw-1rem))] flex-col overflow-hidden rounded-md border border-slate-200 bg-white shadow-lg dark:border-slate-700 dark:bg-slate-900"
        >
          <div className="flex items-center gap-2 border-b border-slate-200 px-3 py-2 dark:border-slate-700">
            <h2 className="text-sm font-semibold">Notifications</h2>
            {unread > 0 ? <span className="text-xs text-slate-500">{unread} unread</span> : null}
            <button
              type="button"
              disabled={unread === 0 || markRead.isPending}
              onClick={() => {
                markRead.mutate("all");
              }}
              className="ml-auto text-xs text-sky-700 hover:underline disabled:text-slate-400 disabled:no-underline dark:text-sky-400 dark:disabled:text-slate-600"
            >
              Mark all read
            </button>
          </div>
          {list.isError ? (
            <p role="alert" className="px-3 py-3 text-sm text-rose-600">
              {errorMessage(list.error)}
            </p>
          ) : items.length === 0 ? (
            <p className="px-3 py-6 text-center text-sm text-slate-500">
              {list.isPending
                ? "Loading…"
                : "No alerts. When a device or one of its services goes down or comes back, it shows here."}
            </p>
          ) : (
            <ul className="min-h-0 flex-1 overflow-y-auto">
              {items.map((item) => (
                <Row
                  key={item.id}
                  item={item}
                  canIgnore={canIgnore}
                  ignoring={ignore.isPending}
                  onRead={(id) => {
                    markRead.mutate([id]);
                  }}
                  onIgnore={(target) => {
                    ignore.mutate(target);
                  }}
                />
              ))}
            </ul>
          )}
          {ignore.isError ? (
            <p
              role="alert"
              className="border-t border-slate-200 px-3 py-2 text-xs text-rose-600 dark:border-slate-700"
            >
              {errorMessage(ignore.error)}
            </p>
          ) : null}
          {isAdmin ? (
            <div className="border-t border-slate-200 px-3 py-2 text-right dark:border-slate-700">
              <button
                type="button"
                onClick={() => {
                  setOpen(false);
                  openPanel({ id: "alerts", component: "alerts", title: "Alerts" });
                }}
                className="text-xs text-sky-700 hover:underline dark:text-sky-400"
              >
                Alert settings and ignored alerts
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
