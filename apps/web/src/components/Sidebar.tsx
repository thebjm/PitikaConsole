import type { CSSProperties, HTMLAttributes, Ref } from "react";
import { useCallback, useMemo, useRef, useState } from "react";
import type { SyntheticEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Device, Group, SidebarView } from "@pitikaconsole/shared";
import { apiClient, queryKeys } from "../lib/api";
import { useSharedCredentials } from "../lib/sharedCredentials";
import { errorMessage } from "../lib/errors";
import { useHasRole } from "../lib/session";
import { useDeviceStatusStore } from "../stores/deviceStatus";
import { useWorkspaceStore } from "../stores/workspace";
import {
  PROTOCOL_LABELS,
  connectPanelRequest,
  connectionBlockReason,
  editPanelRequest,
  webUrl,
} from "../lib/connect";
import { useLayoutMode } from "../lib/layoutMode";
import {
  connectionsOfView,
  sidebarViewCount,
  sidebarViewLabel,
  statusOfConnection,
  toggleCollapsed,
} from "../lib/sidebarViews";
import { usePreferencesStore } from "../stores/preferences";
import { ConnectChooser } from "../features/inventory/ConnectChooser";
import { STATUS_DOT, STATUS_TEXT, useServiceStatuses } from "../features/alerts/alertHelpers";
import { ServiceChips } from "../features/alerts/statusDots";

type Connection = Device["connections"][number];

interface SidebarProps {
  /** Phone/narrow screens: the device list is a drawer shown over the tabs. */
  open: boolean;
  onClose: () => void;
  /** Wide screens: the user hid the sidebar to give the tabs more room. */
  collapsed?: boolean;
  /** Width in px on desktop/tablet (the phone drawer keeps its own width). */
  width?: number;
  /**
   * Desktop/tablet only. "docked": next to the tabs (pinned). "overlay": unpinned, slides over
   * the tabs next to the icon strip and is shown only while `overlayOpen`.
   */
  mode?: "docked" | "overlay";
  overlayOpen?: boolean;
  /** The panel element (auto-hide checks focus and open menus inside it). */
  panelRef?: Ref<HTMLElement>;
  /** Pointer/focus/key handlers for auto-hide, spread on the panel. */
  panelProps?: HTMLAttributes<HTMLElement> | undefined;
}

function matches(
  device: Device,
  query: string,
  tag: string | null,
  favoritesOnly: boolean,
): boolean {
  if (favoritesOnly && !device.favorite) return false;
  if (tag !== null && !device.tags.includes(tag)) return false;
  if (query === "") return true;
  const q = query.toLowerCase();
  return (
    device.name.toLowerCase().includes(q) ||
    device.host.toLowerCase().includes(q) ||
    device.tags.some((t) => t.includes(q)) ||
    (device.notes ?? "").toLowerCase().includes(q)
  );
}

function DeviceRow({ device, depth }: { device: Device; depth: number }) {
  const status = useDeviceStatusStore((s) => s.byId[device.id]?.status ?? "unknown");
  const services = useServiceStatuses(device.id);
  const openPanel = useWorkspaceStore((s) => s.openPanel);
  const canConnect = useHasRole("operator");
  const [choosing, setChoosing] = useState(false);
  const rowRef = useRef<HTMLButtonElement>(null);
  // Credential labels only (never secrets); the list endpoint is operator-only.
  const credentials = useSharedCredentials(choosing && canConnect);

  const close = useCallback(() => {
    setChoosing(false);
  }, []);
  const closeAndFocus = useCallback(() => {
    setChoosing(false);
    rowRef.current?.focus();
  }, []);
  const edit = () => {
    setChoosing(false);
    openPanel(editPanelRequest(device));
  };

  return (
    <li role="treeitem" aria-selected={false} className="group/row relative">
      <div className="flex items-center">
        <button
          ref={rowRef}
          type="button"
          aria-haspopup="menu"
          aria-expanded={choosing}
          onClick={() => {
            setChoosing((v) => !v);
          }}
          onContextMenu={(event) => {
            event.preventDefault();
            setChoosing(true);
          }}
          className="flex min-w-0 flex-1 items-center gap-2 rounded px-2 py-1 text-left text-sm hover:bg-slate-100 dark:hover:bg-slate-800"
          style={{ paddingLeft: `${String(0.5 + depth * 0.75)}rem` }}
          title={`${device.name} · ${device.host} · ${STATUS_TEXT[status]}`}
        >
          <span
            aria-label={status}
            role="img"
            className={`mt-1.5 inline-block h-2 w-2 shrink-0 self-start rounded-full ${STATUS_DOT[status]}`}
          />
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="flex min-w-0 items-center gap-2">
              <span className="min-w-0 truncate">{device.name}</span>
              {device.favorite ? (
                <span className="shrink-0 text-amber-500" aria-label="favorite">
                  ★
                </span>
              ) : null}
              <span className="ml-auto max-w-[45%] shrink-0 truncate pl-2 text-xs text-slate-500">
                {device.host}
              </span>
            </span>
            <ServiceChips services={services} />
          </span>
        </button>
        <button
          type="button"
          onClick={edit}
          aria-label={`${canConnect ? "Edit" : "View"} ${device.name}`}
          title={canConnect ? "Edit device" : "View details"}
          className="ml-1 shrink-0 rounded px-1.5 py-1 text-xs text-slate-400 opacity-0 hover:bg-slate-100 hover:text-slate-700 focus:opacity-100 group-hover/row:opacity-100 dark:hover:bg-slate-800 dark:hover:text-slate-200"
        >
          <svg aria-hidden="true" viewBox="0 0 16 16" className="h-3.5 w-3.5" fill="currentColor">
            <path d="M11.7 1.3a1 1 0 0 1 1.4 0l1.6 1.6a1 1 0 0 1 0 1.4l-8.4 8.4-3.3.9.9-3.3 7.8-7.8z" />
          </svg>
        </button>
      </div>
      {choosing ? (
        <ConnectChooser
          device={device}
          canConnect={canConnect}
          canEdit={canConnect}
          credentials={credentials.data}
          onConnect={(connection) => {
            setChoosing(false);
            const request = connectPanelRequest(device, connection);
            if (request) openPanel(request);
          }}
          onEdit={edit}
          onClose={close}
          onEscape={closeAndFocus}
        />
      ) : null}
    </li>
  );
}

/**
 * One connection in a protocol view (Web UI, RDP, VNC, SSH, Telnet): its own status dot, and
 * a click opens the tab straight away (no chooser).
 */
function ConnectionRow({
  device,
  connection,
  depth,
}: {
  device: Device;
  connection: Connection;
  depth: number;
}) {
  const services = useServiceStatuses(device.id);
  const openPanel = useWorkspaceStore((s) => s.openPanel);
  const canConnect = useHasRole("operator");
  const service = statusOfConnection(services, connection);
  const status = service?.status ?? "unknown";
  const blocked = connectionBlockReason(connection, canConnect);
  const address =
    (connection.protocol === "web" ? webUrl(connection, device.host) : null) ??
    `${device.host}:${String(connection.port)}`;
  const protocol = PROTOCOL_LABELS[connection.protocol];
  const statusText = status === "unknown" ? "not checked yet" : status;
  return (
    <li role="treeitem" aria-selected={false} className="group/row relative">
      <div className="flex items-center">
        <button
          type="button"
          aria-disabled={blocked !== null}
          aria-label={`Open ${protocol} on ${device.name} (${address})`}
          onClick={() => {
            if (blocked !== null) return;
            const request = connectPanelRequest(device, connection);
            if (request) openPanel(request);
          }}
          className={`flex min-w-0 flex-1 items-center gap-2 rounded px-2 py-1 text-left text-sm ${
            blocked === null
              ? "hover:bg-slate-100 dark:hover:bg-slate-800"
              : "cursor-not-allowed text-slate-400 dark:text-slate-500"
          }`}
          style={{ paddingLeft: `${String(0.5 + depth * 0.75)}rem` }}
          title={`${protocol}: ${device.name} · ${address} · ${statusText}${
            service?.alertsIgnored ? " · alerts ignored" : ""
          }${blocked === null ? "" : ` · ${blocked}`}`}
        >
          <span
            aria-label={status}
            role="img"
            className={`inline-block h-2 w-2 shrink-0 rounded-full ${STATUS_DOT[status]}`}
          />
          <span className="min-w-0 truncate">{device.name}</span>
          {device.favorite ? (
            <span className="shrink-0 text-amber-500" aria-label="favorite">
              ★
            </span>
          ) : null}
          <span className="ml-auto max-w-[50%] shrink-0 truncate pl-2 font-mono text-[11px] text-slate-500">
            {address}
          </span>
        </button>
        <button
          type="button"
          onClick={() => {
            openPanel(editPanelRequest(device));
          }}
          aria-label={`${canConnect ? "Edit" : "View"} ${device.name}`}
          title={canConnect ? "Edit device" : "View details"}
          className="ml-1 shrink-0 rounded px-1.5 py-1 text-xs text-slate-400 opacity-0 hover:bg-slate-100 hover:text-slate-700 focus:opacity-100 group-hover/row:opacity-100 dark:hover:bg-slate-800 dark:hover:text-slate-200"
        >
          <svg aria-hidden="true" viewBox="0 0 16 16" className="h-3.5 w-3.5" fill="currentColor">
            <path d="M11.7 1.3a1 1 0 0 1 1.4 0l1.6 1.6a1 1 0 0 1 0 1.4l-8.4 8.4-3.3.9.9-3.3 7.8-7.8z" />
          </svg>
        </button>
      </div>
    </li>
  );
}

interface TreeData {
  childGroups: Map<string | null, Group[]>;
  devicesByGroup: Map<string | null, Device[]>;
  knownGroupIds: Set<string>;
  view: SidebarView;
}

/** Rows a device adds to the list: one in "Devices", one per matching connection otherwise. */
function rowsOf(tree: TreeData, device: Device): number {
  return tree.view === "devices" ? 1 : connectionsOfView(device, tree.view).length;
}

function countRows(tree: TreeData, id: string): number {
  return (
    (tree.devicesByGroup.get(id) ?? []).reduce((n, d) => n + rowsOf(tree, d), 0) +
    (tree.childGroups.get(id) ?? []).reduce((n, g) => n + countRows(tree, g.id), 0)
  );
}

/** The rows for one device in the current view. */
function DeviceRows({ device, depth, view }: { device: Device; depth: number; view: SidebarView }) {
  if (view === "devices") return <DeviceRow device={device} depth={depth} />;
  return (
    <>
      {connectionsOfView(device, view).map((connection) => (
        <ConnectionRow key={connection.id} device={device} connection={connection} depth={depth} />
      ))}
    </>
  );
}

function GroupNode({
  group,
  depth,
  tree,
  filtering,
  canEdit,
}: {
  group: Group;
  depth: number;
  tree: TreeData;
  filtering: boolean;
  canEdit: boolean;
}) {
  // Remembered per user on the server, so a reload (or another browser) keeps it.
  const expanded = usePreferencesStore((s) => !s.prefs.collapsedGroups.includes(group.id));
  const toggleExpanded = () => {
    const store = usePreferencesStore.getState();
    store.update({
      collapsedGroups: toggleCollapsed(store.prefs.collapsedGroups, group.id, tree.knownGroupIds),
    });
  };
  const queryClient = useQueryClient();
  const onError = (error: unknown) => {
    window.alert(errorMessage(error));
  };
  const rename = useMutation({
    mutationFn: (name: string) => apiClient.updateGroup(group.id, { name }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.groups }),
    onError,
  });
  const remove = useMutation({
    mutationFn: () => apiClient.deleteGroup(group.id),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.groups }),
    onError,
  });

  const total = countRows(tree, group.id);
  if (filtering && total === 0) return null;

  const children = tree.childGroups.get(group.id) ?? [];
  const devices = tree.devicesByGroup.get(group.id) ?? [];
  return (
    <li role="treeitem" aria-expanded={expanded} aria-selected={false}>
      <div
        className="group flex items-center gap-1 rounded px-2 py-1 text-sm font-medium hover:bg-slate-50 dark:hover:bg-slate-800/50"
        style={{ paddingLeft: `${String(0.5 + depth * 0.75)}rem` }}
      >
        <button
          type="button"
          onClick={toggleExpanded}
          className="flex min-w-0 flex-1 items-center gap-1 text-left"
          aria-label={`${expanded ? "Collapse" : "Expand"} ${group.name}`}
        >
          <span aria-hidden="true" className="w-3 text-slate-400">
            {expanded ? "▾" : "▸"}
          </span>
          <span className="truncate">{group.name}</span>
          <span className="text-xs font-normal text-slate-400">{total}</span>
        </button>
        {canEdit ? (
          <span className="hidden gap-1 text-xs font-normal group-focus-within:flex group-hover:flex">
            <button
              type="button"
              className="text-slate-500 hover:underline"
              onClick={() => {
                const name = window.prompt("Rename group", group.name);
                if (name && name.trim() !== group.name) rename.mutate(name.trim());
              }}
            >
              Rename
            </button>
            <button
              type="button"
              className="text-slate-500 hover:underline"
              onClick={() => {
                if (window.confirm(`Delete group ${group.name}? It must be empty.`))
                  remove.mutate();
              }}
            >
              Delete
            </button>
          </span>
        ) : null}
      </div>
      {expanded ? (
        <ul role="group">
          {children.map((child) => (
            <GroupNode
              key={child.id}
              group={child}
              depth={depth + 1}
              tree={tree}
              filtering={filtering}
              canEdit={canEdit}
            />
          ))}
          {devices.map((device) => (
            <DeviceRows key={device.id} device={device} depth={depth + 1} view={tree.view} />
          ))}
        </ul>
      ) : null}
    </li>
  );
}

function NewGroupForm({ groups, onDone }: { groups: Group[]; onDone: () => void }) {
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [parentId, setParentId] = useState("");
  const create = useMutation({
    mutationFn: () =>
      apiClient.createGroup({ name: name.trim(), parentId: parentId === "" ? null : parentId }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.groups });
      onDone();
    },
  });
  const submit = (event: SyntheticEvent) => {
    event.preventDefault();
    if (name.trim() !== "") create.mutate();
  };
  return (
    <form
      onSubmit={submit}
      className="mb-2 space-y-1.5 rounded-md border border-slate-200 p-2 dark:border-slate-700"
      aria-label="New group"
    >
      <input
        aria-label="Group name"
        value={name}
        onChange={(e) => {
          setName(e.target.value);
        }}
        placeholder="Group name"
        className="w-full rounded border border-slate-300 bg-transparent px-2 py-1 text-sm dark:border-slate-700"
      />
      <select
        aria-label="Parent group"
        value={parentId}
        onChange={(e) => {
          setParentId(e.target.value);
        }}
        className="w-full rounded border border-slate-300 bg-transparent px-1 py-1 text-sm dark:border-slate-700"
      >
        <option value="">Top level</option>
        {groups.map((g) => (
          <option key={g.id} value={g.id}>
            {g.name}
          </option>
        ))}
      </select>
      {create.error ? (
        <p role="alert" className="text-xs text-rose-600">
          {errorMessage(create.error)}
        </p>
      ) : null}
      <div className="flex gap-2 text-sm">
        <button type="submit" className="font-medium text-sky-600 dark:text-sky-400">
          Add
        </button>
        <button type="button" onClick={onDone} className="text-slate-500">
          Cancel
        </button>
      </div>
    </form>
  );
}

const CHIP = "rounded-full border px-2 py-0.5 text-xs";
const CHIP_OFF = "border-slate-300 text-slate-600 dark:border-slate-700 dark:text-slate-300";

/** Device tree: nested groups, tag and favorite filters, search, and live online/offline dots. */
export function Sidebar({
  open,
  onClose,
  collapsed = false,
  width,
  mode = "docked",
  overlayOpen = false,
  panelRef,
  panelProps,
}: SidebarProps) {
  const canEdit = useHasRole("operator");
  const layoutMode = useLayoutMode();
  const savedView = usePreferencesStore((s) => s.prefs.sidebarView);
  const pinned = usePreferencesStore((s) => s.prefs.sidebarPinned);
  // The phone drawer keeps today's device list.
  const chosenView: SidebarView = layoutMode === "phone" ? "devices" : savedView;
  const openPanel = useWorkspaceStore((s) => s.openPanel);
  const [query, setQuery] = useState("");
  const [tag, setTag] = useState<string | null>(null);
  const [favoritesOnly, setFavoritesOnly] = useState(false);
  const [addingGroup, setAddingGroup] = useState(false);

  const groups = useQuery({
    queryKey: queryKeys.groups,
    queryFn: ({ signal }) => apiClient.listGroups(signal),
  });
  const devices = useQuery({
    queryKey: queryKeys.devices(),
    queryFn: ({ signal }) => apiClient.listDevices({}, signal),
  });

  const allDevices = useMemo(() => devices.data ?? [], [devices.data]);
  // A protocol list with no connections has no rail button; fall back to Devices.
  const view: SidebarView =
    chosenView !== "devices" && !devices.isPending && sidebarViewCount(allDevices, chosenView) === 0
      ? "devices"
      : chosenView;
  const viewLabel = sidebarViewLabel(view);
  const allGroups = useMemo(() => groups.data ?? [], [groups.data]);
  const tags = useMemo(() => [...new Set(allDevices.flatMap((d) => d.tags))].sort(), [allDevices]);
  const trimmed = query.trim();
  const filtering = trimmed !== "" || tag !== null || favoritesOnly;

  const tree = useMemo<TreeData>(() => {
    const known = new Set(allGroups.map((g) => g.id));
    const childGroups = new Map<string | null, Group[]>();
    for (const group of allGroups) {
      const parent = group.parentId !== null && known.has(group.parentId) ? group.parentId : null;
      childGroups.set(parent, [...(childGroups.get(parent) ?? []), group]);
    }
    for (const list of childGroups.values()) list.sort((a, b) => a.name.localeCompare(b.name));
    const devicesByGroup = new Map<string | null, Device[]>();
    for (const device of allDevices) {
      if (!matches(device, trimmed, tag, favoritesOnly)) continue;
      if (view !== "devices" && connectionsOfView(device, view).length === 0) {
        continue;
      }
      const key = device.groupId !== null && known.has(device.groupId) ? device.groupId : null;
      devicesByGroup.set(key, [...(devicesByGroup.get(key) ?? []), device]);
    }
    return { childGroups, devicesByGroup, knownGroupIds: known, view };
  }, [allGroups, allDevices, trimmed, tag, favoritesOnly, view]);

  const visibleCount = [...tree.devicesByGroup.values()].reduce((n, list) => n + list.length, 0);
  // Protocol views hide groups that have none of that type, like a filter does.
  const hideEmptyGroups = filtering || view !== "devices";
  const topGroups = tree.childGroups.get(null) ?? [];
  const ungrouped = tree.devicesByGroup.get(null) ?? [];

  return (
    <aside
      ref={panelRef}
      id="device-panel"
      aria-label="Devices"
      data-mode={mode}
      {...panelProps}
      style={
        width === undefined
          ? undefined
          : ({ "--pc-sidebar-width": `${String(width)}px` } as CSSProperties)
      }
      className={`${open ? "flex" : "hidden"} absolute inset-y-0 left-0 z-20 w-72 max-w-[85vw] flex-col border-r border-slate-200 bg-white shadow-xl md:w-(--pc-sidebar-width,16rem) md:max-w-none md:shrink-0 ${
        mode === "overlay" ? "md:left-10 md:z-30 md:shadow-2xl" : "md:static md:shadow-none"
      } ${collapsed || (mode === "overlay" && !overlayOpen) ? "md:hidden" : "md:flex"} dark:border-slate-800 dark:bg-slate-900`}
    >
      <div className="flex items-center justify-between gap-2 px-3 pt-3 pb-2">
        <h2 className="truncate text-xs font-semibold tracking-wide text-slate-500 uppercase dark:text-slate-400">
          {view === "devices" ? "Devices" : viewLabel}
        </h2>
        <div className="flex items-center gap-1">
          {canEdit ? (
            <>
              <button
                type="button"
                onClick={() => {
                  setAddingGroup(true);
                }}
                className="rounded px-1.5 py-0.5 text-xs text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"
              >
                + Group
              </button>
              <button
                type="button"
                onClick={() => {
                  openPanel({
                    id: "device:new",
                    component: "device",
                    title: "New device",
                    params: {},
                  });
                }}
                className="rounded px-1.5 py-0.5 text-xs font-medium text-sky-700 hover:bg-slate-100 dark:text-sky-400 dark:hover:bg-slate-800"
              >
                + Device
              </button>
            </>
          ) : null}
          <button
            type="button"
            aria-pressed={pinned}
            aria-label={pinned ? "Unpin device list" : "Pin device list"}
            title={
              pinned
                ? "Unpin: the list slides over the tabs and hides when the pointer leaves"
                : "Pin: keep the list open next to the tabs"
            }
            onClick={() => {
              usePreferencesStore.getState().update({ sidebarPinned: !pinned });
            }}
            className={`hidden h-6 w-6 items-center justify-center rounded border md:inline-flex ${
              pinned
                ? "border-sky-400 bg-sky-50 text-sky-700 dark:border-sky-500 dark:bg-sky-950/60 dark:text-sky-300"
                : "border-slate-300 text-slate-500 hover:bg-slate-100 dark:border-slate-700 dark:hover:bg-slate-800"
            }`}
          >
            <svg
              aria-hidden="true"
              viewBox="0 0 24 24"
              className={`h-3.5 w-3.5 ${pinned ? "" : "rotate-45"}`}
              fill={pinned ? "currentColor" : "none"}
              stroke="currentColor"
              strokeWidth="2"
              strokeLinejoin="round"
            >
              <path d="M12 17v5M9 3h6l-1 6 3 3v2H7v-2l3-3z" />
            </svg>
          </button>
          <button
            type="button"
            onClick={onClose}
            className="rounded px-2 py-1 text-sm text-slate-500 hover:bg-slate-100 md:hidden dark:hover:bg-slate-800"
            aria-label="Close device list"
          >
            Close
          </button>
        </div>
      </div>
      <div className="space-y-2 px-3 pb-3">
        <label className="sr-only" htmlFor="device-search">
          {view === "devices" ? "Search devices" : `Search ${viewLabel} connections`}
        </label>
        <input
          id="device-search"
          type="search"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
          }}
          placeholder={
            view === "devices" ? "Search devices, tags…" : `Search ${viewLabel} connections…`
          }
          className="w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-900 placeholder:text-slate-400 focus-visible:outline-2 focus-visible:outline-sky-500 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
        />
        <div className="flex flex-wrap gap-1" aria-label="Filters">
          <button
            type="button"
            aria-pressed={favoritesOnly}
            onClick={() => {
              setFavoritesOnly((v) => !v);
            }}
            className={`${CHIP} ${favoritesOnly ? "border-amber-400 bg-amber-50 text-amber-800 dark:bg-amber-950 dark:text-amber-200" : CHIP_OFF}`}
          >
            ★ Favorites
          </button>
          {tags.map((t) => (
            <button
              key={t}
              type="button"
              aria-pressed={tag === t}
              onClick={() => {
                setTag((current) => (current === t ? null : t));
              }}
              className={`${CHIP} ${tag === t ? "border-sky-400 bg-sky-50 text-sky-800 dark:bg-sky-950 dark:text-sky-200" : CHIP_OFF}`}
            >
              #{t}
            </button>
          ))}
        </div>
      </div>
      <div className="flex-1 overflow-y-auto px-3 pb-3">
        {addingGroup ? (
          <NewGroupForm
            groups={allGroups}
            onDone={() => {
              setAddingGroup(false);
            }}
          />
        ) : null}
        {devices.isError || groups.isError ? (
          <p role="alert" className="text-sm text-rose-600">
            {errorMessage(devices.error ?? groups.error)}
          </p>
        ) : null}
        {devices.isSuccess && allDevices.length === 0 && allGroups.length === 0 ? (
          <div className="rounded-md border border-dashed border-slate-300 p-4 text-sm text-slate-500 dark:border-slate-700 dark:text-slate-400">
            <p className="font-medium text-slate-700 dark:text-slate-200">No devices yet</p>
            <p className="mt-1">
              {canEdit
                ? "Add servers, PCs, NAS, routers and IoT devices with + Device, and organise them with groups and tags."
                : "An operator or admin can add devices."}
            </p>
          </div>
        ) : null}
        {devices.isSuccess && filtering && visibleCount === 0 ? (
          <p className="text-sm text-slate-500">
            {view === "devices"
              ? trimmed !== ""
                ? `No devices match “${trimmed}”.`
                : "No devices match these filters."
              : trimmed !== ""
                ? `No ${viewLabel} connections match “${trimmed}”.`
                : `No ${viewLabel} connections match these filters.`}
          </p>
        ) : null}
        {devices.isSuccess &&
        !filtering &&
        view !== "devices" &&
        allDevices.length > 0 &&
        visibleCount === 0 ? (
          <p className="text-sm text-slate-500">No connections of this type</p>
        ) : null}
        <ul
          role="tree"
          aria-label={view === "devices" ? "Device tree" : `${viewLabel} connections`}
        >
          {topGroups.map((group) => (
            <GroupNode
              key={group.id}
              group={group}
              depth={0}
              tree={tree}
              filtering={hideEmptyGroups}
              canEdit={canEdit}
            />
          ))}
          {ungrouped.map((device) => (
            <DeviceRows key={device.id} device={device} depth={0} view={view} />
          ))}
        </ul>
      </div>
    </aside>
  );
}
