import { forwardRef, useMemo } from "react";
import type { HTMLAttributes } from "react";
import { useQuery } from "@tanstack/react-query";
import type { SidebarView } from "@pitikaconsole/shared";
import { apiClient, queryKeys } from "../lib/api";
import { SIDEBAR_VIEW_LIST, sidebarViewCount, visibleSidebarViews } from "../lib/sidebarViews";

interface SidebarRailProps extends Omit<HTMLAttributes<HTMLElement>, "onSelect"> {
  view: SidebarView;
  /** The panel is visible (pinned, or the unpinned panel is open): highlight the chosen view. */
  panelShown: boolean;
  onSelect: (view: SidebarView) => void;
}

/**
 * Narrow strip left of the device panel: one button per list (Devices, Web UI, RDP, VNC, SSH,
 * Telnet, Docker) with the label written bottom-to-top and a count under it. A protocol
 * button appears only when a connection of that type exists.
 */
export const SidebarRail = forwardRef<HTMLElement, SidebarRailProps>(function SidebarRail(
  { view, panelShown, onSelect, className = "", ...rest },
  ref,
) {
  const devices = useQuery({
    queryKey: queryKeys.devices(),
    queryFn: ({ signal }) => apiClient.listDevices({}, signal),
  });
  const all = useMemo(() => devices.data ?? [], [devices.data]);
  const items = devices.isPending ? SIDEBAR_VIEW_LIST : visibleSidebarViews(all);

  return (
    <nav
      ref={ref}
      aria-label="Device list views"
      data-testid="sidebar-rail"
      className={`z-30 flex w-10 shrink-0 flex-col gap-0.5 overflow-y-auto border-r border-slate-200 bg-slate-50 py-1.5 dark:border-slate-800 dark:bg-slate-950 ${className}`}
      {...rest}
    >
      {items.map((item) => {
        const count = sidebarViewCount(all, item.view);
        const selected = item.view === view;
        const highlighted = selected && panelShown;
        return (
          <button
            key={item.view}
            type="button"
            aria-pressed={selected}
            aria-controls="device-panel"
            aria-label={`${item.label} (${String(count)})`}
            title={item.view === "devices" ? "All devices" : `${item.label} connections`}
            data-view={item.view}
            onClick={() => {
              onSelect(item.view);
            }}
            className={`flex flex-col items-center gap-1 rounded-r border-l-2 py-2.5 text-xs focus-visible:outline-2 focus-visible:outline-sky-500 ${
              highlighted
                ? "border-sky-500 bg-sky-50 font-semibold text-sky-700 dark:bg-sky-950/60 dark:text-sky-300"
                : selected
                  ? "border-slate-400 text-slate-700 hover:bg-slate-200/60 dark:border-slate-600 dark:text-slate-200 dark:hover:bg-slate-800"
                  : "border-transparent text-slate-500 hover:bg-slate-200/60 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
            }`}
          >
            <span
              aria-hidden="true"
              className="rotate-180 tracking-wide whitespace-nowrap [writing-mode:vertical-rl]"
            >
              {item.label}
            </span>
            <span aria-hidden="true" className="text-[10px] font-normal text-slate-400">
              {count}
            </span>
          </button>
        );
      })}
    </nav>
  );
});
