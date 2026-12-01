import { useAboutStore } from "../../stores/about";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiClient, queryKeys } from "../../lib/api";
import { useHasRole, useSharedVaultAccess } from "../../lib/session";
import { usePreferencesStore } from "../../stores/preferences";
import { useSessionViewStore } from "../../stores/sessionView";
import { useThemeStore } from "../../stores/theme";
import { useWorkspaceStore } from "../../stores/workspace";
import { buildPaletteItems, filterPaletteItems } from "./paletteItems";
import type { OpenTab, PaletteItem } from "./paletteItems";

function readTabs(): { tabs: OpenTab[]; active: OpenTab | null } {
  const api = useWorkspaceStore.getState().api;
  if (!api) return { tabs: [], active: null };
  const tabs = api.panels.map((panel) => ({
    id: panel.id,
    title: panel.title ?? panel.id,
    component: panel.api.component,
  }));
  const activeId = api.activePanel?.id;
  return { tabs, active: tabs.find((tab) => tab.id === activeId) ?? null };
}

export function CommandPalette({ onClose }: { onClose: () => void }) {
  const isOperator = useHasRole("operator");
  const isAdmin = useHasRole("admin");
  const sharedVaultAccess = useSharedVaultAccess();
  const themeMode = useThemeStore((s) => s.mode);
  const setMode = useThemeStore((s) => s.setMode);
  const recent = usePreferencesStore((s) => s.prefs.recent);
  const pushRecent = usePreferencesStore((s) => s.pushRecent);
  const openPanel = useWorkspaceStore((s) => s.openPanel);
  const queryClient = useQueryClient();
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const [{ tabs, active }] = useState(readTabs);
  const listId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);

  const devices = useQuery({
    queryKey: queryKeys.devices(),
    queryFn: ({ signal }) => apiClient.listDevices({}, signal),
  });
  const vault = useQuery({
    queryKey: queryKeys.vault,
    queryFn: ({ signal }) => apiClient.getVaultStatus(signal),
  });
  const lock = useMutation({
    mutationFn: () => apiClient.lockVault(),
    onSuccess: (status) => {
      queryClient.setQueryData(queryKeys.vault, status);
    },
  });
  const logout = useMutation({
    mutationFn: () => apiClient.logout(),
    onSettled: async () => {
      usePreferencesStore.getState().reset();
      await queryClient.resetQueries();
    },
  });

  const items = useMemo(
    () =>
      buildPaletteItems({
        devices: devices.data ?? [],
        isOperator,
        isAdmin,
        sharedVaultAccess,
        vaultLocked: vault.data ? vault.data.locked : null,
        themeMode,
        tabs,
        activeTab: active,
      }),
    [devices.data, isOperator, isAdmin, sharedVaultAccess, vault.data, themeMode, tabs, active],
  );
  const results = useMemo(() => filterPaletteItems(items, query, recent), [items, query, recent]);
  const selected = Math.min(index, Math.max(results.length - 1, 0));

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) {
      if (typeof dialog.showModal === "function") dialog.showModal();
      else dialog.setAttribute("open", "");
    }
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    document.getElementById(`${listId}-${String(selected)}`)?.scrollIntoView({ block: "nearest" });
  }, [listId, selected]);

  const run = (item: PaletteItem | undefined) => {
    if (!item || item.disabledReason) return;
    onClose();
    if (item.group !== "Open tabs" && !item.id.startsWith("action:")) pushRecent(item.id);
    const action = item.action;
    switch (action.kind) {
      case "open":
        openPanel(action.request);
        break;
      case "activate":
        useWorkspaceStore.getState().api?.getPanel(action.panelId)?.api.setActive();
        break;
      case "focus": {
        const panel = useWorkspaceStore.getState().api?.getPanel(action.panelId);
        panel?.api.setActive();
        useSessionViewStore.getState().setFocusPanel(action.panelId);
        break;
      }
      case "theme":
        setMode(action.mode);
        break;
      case "lock-vault":
        lock.mutate();
        break;
      case "about":
        useAboutStore.getState().show();
        break;
      case "sign-out":
        logout.mutate();
        break;
    }
  };

  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setIndex((selected + 1) % Math.max(results.length, 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setIndex((selected - 1 + results.length) % Math.max(results.length, 1));
    } else if (event.key === "Home") {
      event.preventDefault();
      setIndex(0);
    } else if (event.key === "End") {
      event.preventDefault();
      setIndex(results.length - 1);
    } else if (event.key === "Enter") {
      event.preventDefault();
      run(results[selected]);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      aria-label="Command palette"
      onClose={onClose}
      onCancel={onClose}
      onClick={(event) => {
        if (event.target === dialogRef.current) onClose();
      }}
      className="mx-auto mt-[10vh] w-[calc(100vw-1.5rem)] max-w-xl overflow-hidden rounded-xl border border-slate-200 bg-white p-0 text-slate-900 shadow-2xl backdrop:bg-slate-950/50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
    >
      <div className="border-b border-slate-200 p-2 dark:border-slate-700">
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-expanded="true"
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={results.length > 0 ? `${listId}-${String(selected)}` : undefined}
          aria-label="Search devices, tabs, pages and actions"
          placeholder="Search devices, tabs, pages, actions…"
          autoComplete="off"
          spellCheck={false}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setIndex(0);
          }}
          onKeyDown={onKeyDown}
          className="w-full rounded-md bg-transparent px-2 py-2 text-base outline-none placeholder:text-slate-400"
        />
      </div>
      <ul id={listId} role="listbox" className="max-h-[60vh] overflow-y-auto py-1">
        {results.length === 0 ? (
          <li className="px-4 py-6 text-center text-sm text-slate-500">
            {devices.isPending ? "Loading devices…" : "Nothing matches."}
          </li>
        ) : null}
        {results.map((item, i) => {
          const header = i === 0 || results[i - 1]?.group !== item.group ? item.group : null;
          const disabled = Boolean(item.disabledReason);
          return (
            <li key={`${item.group}:${item.id}`} role="presentation">
              {header ? (
                <div
                  role="presentation"
                  className="px-4 pt-2 pb-1 text-[11px] font-semibold tracking-wide text-slate-500 uppercase"
                >
                  {header}
                </div>
              ) : null}
              <div
                id={`${listId}-${String(i)}`}
                role="option"
                aria-selected={i === selected}
                aria-disabled={disabled || undefined}
                onMouseMove={() => {
                  if (i !== selected) setIndex(i);
                }}
                onClick={() => {
                  run(item);
                }}
                className={`mx-1 flex cursor-pointer items-center gap-3 rounded-md px-3 py-2 text-sm pointer-coarse:py-3 ${
                  i === selected ? "bg-sky-50 dark:bg-sky-950/60" : ""
                } ${disabled ? "cursor-not-allowed opacity-50" : ""}`}
              >
                <span className="min-w-0 flex-1 truncate">{item.label}</span>
                <span className="shrink-0 truncate text-xs text-slate-500">
                  {item.disabledReason ?? item.hint ?? ""}
                </span>
              </div>
            </li>
          );
        })}
      </ul>
      <div className="hidden border-t border-slate-200 px-3 py-1.5 text-[11px] text-slate-500 sm:block dark:border-slate-700">
        ↑↓ to move · Enter to open · Esc to close · Ctrl+K (in a terminal: Ctrl+Shift+K)
      </div>
    </dialog>
  );
}
