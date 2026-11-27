import { useState } from "react";

interface SidebarProps {
  open: boolean;
  onClose: () => void;
}

/**
 * Device tree. The inventory API lands in Phase 1; until then the tree shows its empty state
 * and the search box filters nothing, so the layout is final and only the data source changes.
 */
export function Sidebar({ open, onClose }: SidebarProps) {
  const [query, setQuery] = useState("");

  return (
    <aside
      aria-label="Devices"
      className={`${open ? "flex" : "hidden"} absolute inset-y-0 left-0 z-20 w-72 max-w-[85vw] flex-col border-r border-slate-200 bg-white md:static md:flex md:w-64 dark:border-slate-800 dark:bg-slate-900`}
    >
      <div className="flex items-center justify-between px-3 pt-3 pb-2">
        <h2 className="text-xs font-semibold tracking-wide text-slate-500 uppercase dark:text-slate-400">
          Devices
        </h2>
        <button
          type="button"
          onClick={onClose}
          className="rounded px-2 py-1 text-sm text-slate-500 hover:bg-slate-100 md:hidden dark:hover:bg-slate-800"
          aria-label="Close device list"
        >
          Close
        </button>
      </div>
      <div className="px-3 pb-3">
        <label className="sr-only" htmlFor="device-search">
          Search devices
        </label>
        <input
          id="device-search"
          type="search"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
          }}
          placeholder="Search devices, tags…"
          className="w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-900 placeholder:text-slate-400 focus-visible:outline-2 focus-visible:outline-sky-500 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
        />
      </div>
      <div role="tree" aria-label="Device tree" className="flex-1 overflow-y-auto px-3 pb-3">
        <div className="rounded-md border border-dashed border-slate-300 p-4 text-sm text-slate-500 dark:border-slate-700 dark:text-slate-400">
          <p className="font-medium text-slate-700 dark:text-slate-200">No devices yet</p>
          <p className="mt-1">
            {query.trim() === ""
              ? "Device inventory arrives in Phase 1: add servers, PCs, NAS, routers and IoT devices, grouped and tagged."
              : `No devices match “${query.trim()}”.`}
          </p>
        </div>
      </div>
    </aside>
  );
}
