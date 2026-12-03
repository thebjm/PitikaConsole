import { useCallback, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Device, DeviceStatusValue, Group, OsType, Protocol } from "@pitikaconsole/shared";
import { apiClient, queryKeys } from "../../lib/api";
import { useSharedCredentials } from "../../lib/sharedCredentials";
import { groupPaths } from "../../lib/inventory";
import { STATUS_DOT } from "../alerts/alertHelpers";
import { ServiceChips } from "../alerts/statusDots";
import { PROTOCOL_LABELS, editPanelRequest, connectPanelRequest, webUrl } from "../../lib/connect";
import { useHasRole } from "../../lib/session";
import { useDeviceStatusStore } from "../../stores/deviceStatus";
import { useWorkspaceStore } from "../../stores/workspace";
import { Button, Dialog, ErrorText } from "../../components/ui";
import { ConnectChooser } from "./ConnectChooser";

type SortKey = "name" | "host" | "group" | "status";
type Connection = Device["connections"][number];

const DOT: Record<DeviceStatusValue, string> = STATUS_DOT;
const STATUS_ORDER: Record<DeviceStatusValue, number> = {
  online: 0,
  degraded: 1,
  offline: 2,
  unknown: 3,
};
const OS_TYPES: OsType[] = ["linux", "windows", "macos", "bsd", "network", "iot", "other"];
const PROTOCOLS = Object.keys(PROTOCOL_LABELS) as Protocol[];

const SELECT =
  "rounded-md border border-slate-300 bg-white px-2 py-1.5 text-sm text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100";
const INPUT = `${SELECT} placeholder:text-slate-400`;

/** "SSH:22", or "Web" for web connections (their URL is shown as the title). */
function badgeLabel(connection: Connection): string {
  if (connection.protocol === "web") return PROTOCOL_LABELS.web;
  return `${PROTOCOL_LABELS[connection.protocol]}:${String(connection.port)}`;
}

/** Copy of a device for "Duplicate": same fields and connections, new name, not a favorite. */
function duplicateRequest(device: Device) {
  return {
    name: `${device.name} (copy)`.slice(0, 128),
    host: device.host,
    tags: device.tags,
    groupId: device.groupId,
    osType: device.osType,
    notes: device.notes,
    favorite: false,
    connections: device.connections.map((c) => ({
      protocol: c.protocol,
      port: c.port,
      credentialId: c.credentialId,
      signIn: c.signIn,
      adUsernameFormat: c.adUsernameFormat,
      adDomain: c.adDomain,
      options: c.options,
    })),
  };
}

function SortHeader({
  label,
  column,
  sort,
  onSort,
}: {
  label: string;
  column: SortKey;
  sort: { key: SortKey; dir: 1 | -1 };
  onSort: (key: SortKey) => void;
}) {
  const active = sort.key === column;
  return (
    <th
      scope="col"
      aria-sort={active ? (sort.dir === 1 ? "ascending" : "descending") : "none"}
      className="px-2 py-2 text-left font-medium"
    >
      <button
        type="button"
        onClick={() => {
          onSort(column);
        }}
        className="inline-flex items-center gap-1 hover:underline"
      >
        {label}
        <span aria-hidden="true" className="text-xs text-slate-400">
          {active ? (sort.dir === 1 ? "▲" : "▼") : "↕"}
        </span>
      </button>
    </th>
  );
}

function ConfirmDialog({
  open,
  title,
  children,
  confirmLabel,
  busy,
  error,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  title: string;
  children: ReactNode;
  confirmLabel: string;
  busy: boolean;
  error: unknown;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <Dialog open={open} title={title} onClose={onCancel}>
      <div className="space-y-3 text-sm">
        {children}
        {error ? <ErrorText error={error} /> : null}
        <div className="flex justify-end gap-2">
          <Button onClick={onCancel}>Cancel</Button>
          <Button variant="danger" disabled={busy} onClick={onConfirm}>
            {confirmLabel}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

function GroupNameDialog({
  open,
  title,
  initial,
  groups,
  showParent,
  busy,
  error,
  onSave,
  onCancel,
}: {
  open: boolean;
  title: string;
  initial: string;
  groups: { id: string; path: string }[];
  showParent: boolean;
  busy: boolean;
  error: unknown;
  onSave: (name: string, parentId: string | null) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState(initial);
  const [parentId, setParentId] = useState("");
  return (
    <Dialog open={open} title={title} onClose={onCancel}>
      <div className="space-y-3 text-sm">
        <label className="block">
          <span className="mb-1 block text-xs font-medium text-slate-600 dark:text-slate-300">
            Group name
          </span>
          <input
            value={name}
            onChange={(e) => {
              setName(e.target.value);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && name.trim() !== "") {
                e.preventDefault();
                onSave(name.trim(), parentId === "" ? null : parentId);
              }
            }}
            className={`${INPUT} w-full`}
            autoFocus
          />
        </label>
        {showParent ? (
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-slate-600 dark:text-slate-300">
              Parent group
            </span>
            <select
              value={parentId}
              onChange={(e) => {
                setParentId(e.target.value);
              }}
              className={`${SELECT} w-full`}
            >
              <option value="">Top level</option>
              {groups.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.path}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        {error ? <ErrorText error={error} /> : null}
        <div className="flex justify-end gap-2">
          <Button onClick={onCancel}>Cancel</Button>
          <Button
            variant="primary"
            disabled={busy || name.trim() === ""}
            onClick={() => {
              onSave(name.trim(), parentId === "" ? null : parentId);
            }}
          >
            Save
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

type GroupDialog =
  { kind: "add" } | { kind: "rename"; group: Group } | { kind: "delete"; group: Group } | null;

/** Group list with add / rename / delete, shown above the device table. */
function GroupsSection({
  groups,
  devices,
  canEdit,
}: {
  groups: Group[];
  devices: Device[];
  canEdit: boolean;
}) {
  const queryClient = useQueryClient();
  const [dialog, setDialog] = useState<GroupDialog>(null);
  const paths = useMemo(() => groupPaths(groups), [groups]);
  const count = (id: string) => devices.filter((d) => d.groupId === id).length;
  const done = () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.groups });
    setDialog(null);
  };
  const save = useMutation({
    mutationFn: ({ name, parentId }: { name: string; parentId: string | null }) =>
      dialog?.kind === "rename"
        ? apiClient.updateGroup(dialog.group.id, { name })
        : apiClient.createGroup({ name, parentId }),
    onSuccess: done,
  });
  const remove = useMutation({
    mutationFn: (id: string) => apiClient.deleteGroup(id),
    onSuccess: done,
  });
  const close = () => {
    save.reset();
    remove.reset();
    setDialog(null);
  };

  return (
    <section aria-label="Groups" className="mb-5">
      <div className="mb-2 flex items-center gap-2">
        <h2 className="text-sm font-semibold">Groups</h2>
        {canEdit ? (
          <Button
            variant="ghost"
            className="!px-2 !py-0.5 text-xs"
            onClick={() => {
              setDialog({ kind: "add" });
            }}
          >
            + Add group
          </Button>
        ) : null}
      </div>
      {paths.length === 0 ? (
        <p className="text-xs text-slate-500">No groups yet.</p>
      ) : (
        <ul className="flex flex-wrap gap-2">
          {paths.map(({ id, path }) => {
            const group = groups.find((g) => g.id === id);
            if (!group) return null;
            return (
              <li
                key={id}
                className="flex items-center gap-2 rounded-md border border-slate-200 px-2 py-1 text-xs dark:border-slate-700"
              >
                <span className="font-medium">{path}</span>
                <span className="text-slate-500">{count(id)}</span>
                {canEdit ? (
                  <>
                    <button
                      type="button"
                      className="text-slate-500 hover:underline"
                      aria-label={`Rename group ${group.name}`}
                      onClick={() => {
                        setDialog({ kind: "rename", group });
                      }}
                    >
                      Rename
                    </button>
                    <button
                      type="button"
                      className="text-rose-600 hover:underline dark:text-rose-400"
                      aria-label={`Delete group ${group.name}`}
                      onClick={() => {
                        setDialog({ kind: "delete", group });
                      }}
                    >
                      Delete
                    </button>
                  </>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      {dialog?.kind === "add" || dialog?.kind === "rename" ? (
        <GroupNameDialog
          key={dialog.kind === "rename" ? dialog.group.id : "add"}
          open
          title={dialog.kind === "rename" ? "Rename group" : "Add group"}
          initial={dialog.kind === "rename" ? dialog.group.name : ""}
          groups={paths}
          showParent={dialog.kind === "add"}
          busy={save.isPending}
          error={save.error}
          onSave={(name, parentId) => {
            save.mutate({ name, parentId });
          }}
          onCancel={close}
        />
      ) : null}
      {dialog?.kind === "delete" ? (
        <ConfirmDialog
          open
          title="Delete group"
          confirmLabel="Delete group"
          busy={remove.isPending}
          error={remove.error}
          onConfirm={() => {
            remove.mutate(dialog.group.id);
          }}
          onCancel={close}
        >
          <p>
            Delete group <strong>{dialog.group.name}</strong>? It must be empty: move its devices
            and subgroups out first.
          </p>
        </ConfirmDialog>
      ) : null}
    </section>
  );
}

function DeviceRowActions({
  device,
  canConnect,
  canEdit,
  onEdit,
  onDuplicate,
  onDelete,
}: {
  device: Device;
  canConnect: boolean;
  canEdit: boolean;
  onEdit: () => void;
  onDuplicate: () => void;
  onDelete: () => void;
}) {
  const openPanel = useWorkspaceStore((s) => s.openPanel);
  const [choosing, setChoosing] = useState(false);
  const credentials = useSharedCredentials(choosing && canConnect);
  const close = useCallback(() => {
    setChoosing(false);
  }, []);
  const action =
    "rounded px-2 py-0.5 text-xs font-medium hover:bg-slate-100 dark:hover:bg-slate-800";
  return (
    // Clicks inside the actions cell must not also open the row's edit tab.
    <div
      className="flex items-center justify-end gap-1"
      onClick={(e) => {
        e.stopPropagation();
      }}
      onKeyDown={(e) => {
        e.stopPropagation();
      }}
    >
      <div className="relative">
        <button
          type="button"
          aria-haspopup="menu"
          aria-expanded={choosing}
          aria-label={`Connect to ${device.name}`}
          onClick={() => {
            setChoosing((v) => !v);
          }}
          className={`${action} text-sky-700 dark:text-sky-400`}
        >
          Connect
        </button>
        {choosing ? (
          <ConnectChooser
            className="absolute right-0 top-full mt-1 w-72 text-left"
            device={device}
            canConnect={canConnect}
            canEdit={canEdit}
            credentials={credentials.data}
            onConnect={(connection) => {
              setChoosing(false);
              const request = connectPanelRequest(device, connection);
              if (request) openPanel(request);
            }}
            onEdit={() => {
              setChoosing(false);
              onEdit();
            }}
            onClose={close}
            onEscape={close}
          />
        ) : null}
      </div>
      <button
        type="button"
        onClick={onEdit}
        aria-label={`${canEdit ? "Edit" : "View"} ${device.name}`}
        className={`${action} text-slate-600 dark:text-slate-300`}
      >
        {canEdit ? "Edit" : "View"}
      </button>
      {canEdit ? (
        <>
          <button
            type="button"
            onClick={onDuplicate}
            aria-label={`Duplicate ${device.name}`}
            className={`${action} text-slate-600 dark:text-slate-300`}
          >
            Duplicate
          </button>
          <button
            type="button"
            onClick={onDelete}
            aria-label={`Delete ${device.name}`}
            className={`${action} text-rose-600 dark:text-rose-400`}
          >
            Delete
          </button>
        </>
      ) : null}
    </div>
  );
}

/**
 * Devices management page (user menu → Devices): every device in one sortable, filterable
 * table, with add / edit / duplicate / delete and group management. Clicking a row opens the
 * device's settings tab; the sidebar keeps its click-to-connect behaviour.
 */
export function DevicesPanel() {
  const canEdit = useHasRole("operator");
  const isAdmin = useHasRole("admin");
  const openPanel = useWorkspaceStore((s) => s.openPanel);
  const statusById = useDeviceStatusStore((s) => s.byId);
  const queryClient = useQueryClient();

  const [query, setQuery] = useState("");
  const [groupFilter, setGroupFilter] = useState("");
  const [protocolFilter, setProtocolFilter] = useState("");
  const [osFilter, setOsFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({ key: "name", dir: 1 });
  const [deleting, setDeleting] = useState<Device | null>(null);

  const groups = useQuery({
    queryKey: queryKeys.groups,
    queryFn: ({ signal }) => apiClient.listGroups(signal),
  });
  const devices = useQuery({
    queryKey: queryKeys.devices(),
    queryFn: ({ signal }) => apiClient.listDevices({}, signal),
  });
  // Credential labels only (never secrets); the list endpoint is operator-only.
  const credentials = useSharedCredentials(canEdit);

  const allDevices = useMemo(() => devices.data ?? [], [devices.data]);
  const allGroups = useMemo(() => groups.data ?? [], [groups.data]);
  const paths = useMemo(() => groupPaths(allGroups), [allGroups]);
  const groupPath = useCallback(
    (id: string | null) => (id === null ? "" : (paths.find((p) => p.id === id)?.path ?? "")),
    [paths],
  );
  const credentialLabel = (id: string) =>
    credentials.data?.find((c) => c.id === id)?.label ?? "saved credential";
  const statusOf = useCallback(
    (device: Device): DeviceStatusValue => statusById[device.id]?.status ?? "unknown",
    [statusById],
  );

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    const filtered = allDevices.filter((d) => {
      if (
        groupFilter === "none"
          ? d.groupId !== null
          : groupFilter !== "" && d.groupId !== groupFilter
      )
        return false;
      if (protocolFilter !== "" && !d.connections.some((c) => c.protocol === protocolFilter))
        return false;
      if (osFilter !== "" && d.osType !== osFilter) return false;
      if (statusFilter !== "" && statusOf(d) !== statusFilter) return false;
      if (q === "") return true;
      return (
        d.name.toLowerCase().includes(q) ||
        d.host.toLowerCase().includes(q) ||
        d.tags.some((t) => t.toLowerCase().includes(q)) ||
        (d.notes ?? "").toLowerCase().includes(q)
      );
    });
    const value = (d: Device): string | number => {
      switch (sort.key) {
        case "name":
          return d.name.toLowerCase();
        case "host":
          return d.host.toLowerCase();
        case "group":
          return groupPath(d.groupId).toLowerCase() || "\uffff";
        case "status":
          return STATUS_ORDER[statusOf(d)];
      }
    };
    return [...filtered].sort((a, b) => {
      const av = value(a);
      const bv = value(b);
      const cmp =
        typeof av === "number" && typeof bv === "number"
          ? av - bv
          : String(av).localeCompare(String(bv));
      return cmp !== 0 ? cmp * sort.dir : a.name.localeCompare(b.name);
    });
  }, [
    allDevices,
    query,
    groupFilter,
    protocolFilter,
    osFilter,
    statusFilter,
    sort,
    groupPath,
    statusOf,
  ]);

  const onSort = (key: SortKey) => {
    setSort((s) => (s.key === key ? { key, dir: s.dir === 1 ? -1 : 1 } : { key, dir: 1 }));
  };
  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.allDevices });
  };
  const duplicate = useMutation({
    mutationFn: (device: Device) => apiClient.createDevice(duplicateRequest(device)),
    onSuccess: (saved) => {
      invalidate();
      openPanel(editPanelRequest(saved));
    },
  });
  const remove = useMutation({
    mutationFn: (device: Device) => apiClient.deleteDevice(device.id),
    onSuccess: (_result, device) => {
      invalidate();
      useWorkspaceStore.getState().closePanel(`device:${device.id}`);
      setDeleting(null);
    },
  });
  const addDevice = () => {
    openPanel({ id: "device:new", component: "device", title: "New device", params: {} });
  };
  const filtering =
    query.trim() !== "" ||
    groupFilter !== "" ||
    protocolFilter !== "" ||
    osFilter !== "" ||
    statusFilter !== "";

  return (
    <div className="h-full overflow-y-auto p-6 text-sm text-slate-800 dark:text-slate-200">
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <h1 className="text-lg font-semibold">Devices</h1>
        <span className="text-xs text-slate-500">
          {devices.isSuccess ? `${String(rows.length)} of ${String(allDevices.length)}` : ""}
        </span>
        {isAdmin ? (
          <Button
            className="ml-auto"
            title="Choose which users and user groups can see which devices"
            onClick={() => {
              openPanel({ id: "access", component: "access", title: "Access" });
            }}
          >
            Device access
          </Button>
        ) : null}
        {canEdit ? (
          <Button variant="primary" className={isAdmin ? "" : "ml-auto"} onClick={addDevice}>
            Add device
          </Button>
        ) : null}
      </div>

      {groups.isSuccess ? (
        <GroupsSection groups={allGroups} devices={allDevices} canEdit={canEdit} />
      ) : null}

      <div className="mb-3 flex flex-wrap gap-2" aria-label="Device filters">
        <input
          type="search"
          aria-label="Search devices"
          placeholder="Search name, host, tag, notes…"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
          }}
          className={`${INPUT} min-w-48 flex-1`}
        />
        <select
          aria-label="Filter by group"
          value={groupFilter}
          onChange={(e) => {
            setGroupFilter(e.target.value);
          }}
          className={SELECT}
        >
          <option value="">All groups</option>
          <option value="none">No group</option>
          {paths.map((g) => (
            <option key={g.id} value={g.id}>
              {g.path}
            </option>
          ))}
        </select>
        <select
          aria-label="Filter by protocol"
          value={protocolFilter}
          onChange={(e) => {
            setProtocolFilter(e.target.value);
          }}
          className={SELECT}
        >
          <option value="">All protocols</option>
          {PROTOCOLS.map((p) => (
            <option key={p} value={p}>
              {PROTOCOL_LABELS[p]}
            </option>
          ))}
        </select>
        <select
          aria-label="Filter by OS"
          value={osFilter}
          onChange={(e) => {
            setOsFilter(e.target.value);
          }}
          className={SELECT}
        >
          <option value="">All OS types</option>
          {OS_TYPES.map((os) => (
            <option key={os} value={os}>
              {os}
            </option>
          ))}
        </select>
        <select
          aria-label="Filter by status"
          value={statusFilter}
          onChange={(e) => {
            setStatusFilter(e.target.value);
          }}
          className={SELECT}
        >
          <option value="">Any status</option>
          <option value="online">Online</option>
          <option value="offline">Offline</option>
          <option value="unknown">Unknown</option>
        </select>
      </div>

      {devices.isError || groups.isError ? (
        <ErrorText error={devices.error ?? groups.error} />
      ) : null}
      {duplicate.error ? <ErrorText error={duplicate.error} /> : null}

      {devices.isSuccess && allDevices.length === 0 ? (
        <div className="rounded-md border border-dashed border-slate-300 p-6 text-center text-slate-500 dark:border-slate-700 dark:text-slate-400">
          <p className="font-medium text-slate-700 dark:text-slate-200">No devices yet</p>
          {canEdit ? (
            <Button variant="primary" className="mt-3" onClick={addDevice}>
              Add device
            </Button>
          ) : (
            <p className="mt-1">An operator or admin can add devices.</p>
          )}
        </div>
      ) : null}

      {devices.isSuccess && allDevices.length > 0 ? (
        <div className="overflow-x-auto rounded-md border border-slate-200 dark:border-slate-800">
          <table className="w-full min-w-[56rem] border-collapse" aria-label="Devices">
            <thead className="bg-slate-50 text-xs text-slate-600 dark:bg-slate-900 dark:text-slate-400">
              <tr>
                <SortHeader label="Status" column="status" sort={sort} onSort={onSort} />
                <SortHeader label="Name" column="name" sort={sort} onSort={onSort} />
                <SortHeader label="Host" column="host" sort={sort} onSort={onSort} />
                <SortHeader label="Group" column="group" sort={sort} onSort={onSort} />
                <th scope="col" className="px-2 py-2 text-left font-medium">
                  OS
                </th>
                <th scope="col" className="px-2 py-2 text-left font-medium">
                  Connections
                </th>
                <th scope="col" className="px-2 py-2 text-left font-medium">
                  Credentials
                </th>
                <th scope="col" className="px-2 py-2 text-left font-medium">
                  Tags
                </th>
                <th scope="col" className="px-2 py-2 text-right font-medium">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((device) => {
                const status = statusOf(device);
                const credIds = [
                  ...new Set(
                    device.connections.flatMap((c) => (c.credentialId ? [c.credentialId] : [])),
                  ),
                ];
                const edit = () => {
                  openPanel(editPanelRequest(device));
                };
                return (
                  <tr
                    key={device.id}
                    tabIndex={0}
                    aria-label={`${device.name} ${device.host}`}
                    onClick={edit}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && e.target === e.currentTarget) edit();
                    }}
                    className="cursor-pointer border-t border-slate-200 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-sky-500 dark:border-slate-800 dark:hover:bg-slate-900/60"
                  >
                    <td className="px-2 py-2">
                      <span className="inline-flex items-center gap-1.5 text-xs text-slate-500">
                        <span
                          role="img"
                          aria-label={status}
                          className={`inline-block h-2 w-2 rounded-full ${DOT[status]}`}
                        />
                        {status}
                      </span>
                      <ServiceChips
                        services={statusById[device.id]?.services ?? []}
                        className="mt-0.5"
                      />
                    </td>
                    <td className="px-2 py-2 font-medium">
                      {device.favorite ? (
                        <span className="mr-1 text-amber-500" aria-label="favorite">
                          ★
                        </span>
                      ) : null}
                      {device.name}
                    </td>
                    <td className="px-2 py-2 font-mono text-xs">{device.host}</td>
                    <td className="px-2 py-2 text-xs">{groupPath(device.groupId) || "—"}</td>
                    <td className="px-2 py-2 text-xs">{device.osType}</td>
                    <td className="px-2 py-2">
                      {device.connections.length === 0 ? (
                        <span className="text-xs text-slate-400">none</span>
                      ) : (
                        <span className="flex flex-wrap gap-1">
                          {device.connections.map((c) => (
                            <span
                              key={c.id}
                              title={webUrl(c, device.host) ?? undefined}
                              className="rounded border border-slate-300 px-1.5 py-0.5 font-mono text-[11px] dark:border-slate-700"
                            >
                              {badgeLabel(c)}
                            </span>
                          ))}
                        </span>
                      )}
                    </td>
                    <td className="px-2 py-2 text-xs">
                      {credIds.length === 0
                        ? "—"
                        : canEdit
                          ? credIds.map(credentialLabel).join(", ")
                          : `${String(credIds.length)} saved`}
                    </td>
                    <td className="px-2 py-2 text-xs text-slate-500">
                      {device.tags.length ? device.tags.map((t) => `#${t}`).join(" ") : "—"}
                    </td>
                    <td className="px-2 py-2">
                      <DeviceRowActions
                        device={device}
                        canConnect={canEdit}
                        canEdit={canEdit}
                        onEdit={edit}
                        onDuplicate={() => {
                          duplicate.mutate(device);
                        }}
                        onDelete={() => {
                          remove.reset();
                          setDeleting(device);
                        }}
                      />
                    </td>
                  </tr>
                );
              })}
              {rows.length === 0 && filtering ? (
                <tr>
                  <td colSpan={9} className="px-2 py-4 text-center text-slate-500">
                    No devices match these filters.
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      ) : null}

      {deleting ? (
        <ConfirmDialog
          open
          title="Delete device"
          confirmLabel="Delete device"
          busy={remove.isPending}
          error={remove.error}
          onConfirm={() => {
            remove.mutate(deleting);
          }}
          onCancel={() => {
            setDeleting(null);
          }}
        >
          <p>
            Delete <strong>{deleting.name}</strong> ({deleting.host}) and its{" "}
            {String(deleting.connections.length)} connection
            {deleting.connections.length === 1 ? "" : "s"}? Saved credentials are kept.
          </p>
        </ConfirmDialog>
      ) : null}
    </div>
  );
}
