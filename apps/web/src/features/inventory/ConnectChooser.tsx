import { useEffect, useRef } from "react";
import type { KeyboardEvent } from "react";
import { serviceSources } from "@pitikaconsole/shared";
import type { Credential, Device } from "@pitikaconsole/shared";
import {
  PROTOCOL_LABELS,
  connectionBlockReason,
  servicesPanelRequest,
  webUrl,
} from "../../lib/connect";
import { useWorkspaceStore } from "../../stores/workspace";
import { useServiceStatuses } from "../alerts/alertHelpers";
import { ServiceDot } from "../alerts/statusDots";

type Connection = Device["connections"][number];

interface ConnectChooserProps {
  device: Device;
  /** Operators and admins may open sessions; viewers only see the list. */
  canConnect: boolean;
  /** Operators and admins edit; viewers get a read-only details tab. */
  canEdit: boolean;
  credentials: Credential[] | undefined;
  onConnect: (connection: Connection) => void;
  onEdit: () => void;
  /** Click outside or Tab: just close. */
  onClose: () => void;
  /** Esc: close and return focus to the device row. */
  onEscape: () => void;
  /** Positioning classes; defaults to a dropdown under the sidebar row. */
  className?: string;
}

interface Entry {
  connection: Connection;
  disabledReason: string | null;
}

function entryFor(connection: Connection, canConnect: boolean): Entry {
  return { connection, disabledReason: connectionBlockReason(connection, canConnect) };
}

/**
 * Menu shown when a device is clicked in the sidebar: one entry per configured connection,
 * plus "Edit device…". Arrow keys move, Enter picks, Esc or a click outside closes.
 */
export function ConnectChooser({
  device,
  canConnect,
  canEdit,
  credentials,
  onConnect,
  onEdit,
  onClose,
  onEscape,
  className = "absolute left-2 right-2 top-full mt-1",
}: ConnectChooserProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const openPanel = useWorkspaceStore((state) => state.openPanel);
  const entries = device.connections.map((c) => entryFor(c, canConnect));
  const serviceStatuses = useServiceStatuses(device.id);
  // Services over SSH (systemd / Windows). Docker and WinRM connections are listed as
  // connections above (they open the Services panel themselves).
  // Viewers may open the panel read-only (list and status; no actions, no logs).
  const sshIds = new Set(device.connections.filter((c) => c.protocol === "ssh").map((c) => c.id));
  const services = serviceSources(device).filter(
    (s) => (s.kind === "systemd" || s.kind === "windows") && sshIds.has(s.connectionId),
  );
  const SIGN_IN_SHORT = {
    ad: "your AD login",
    personal: "your own login",
    ask: "asks for a login",
  } as const;
  const credentialLabel = (id: string | null): string | null => {
    if (id === null) return null;
    return credentials?.find((c) => c.id === id)?.label ?? "saved credential";
  };

  const items = (): HTMLElement[] =>
    Array.from(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []);

  useEffect(() => {
    // Focus the first usable entry (or the first entry) when the menu opens.
    const all = Array.from(
      menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [],
    );
    (all.find((el) => el.getAttribute("aria-disabled") !== "true") ?? all[0])?.focus();
  }, []);

  useEffect(() => {
    const onPointer = (event: MouseEvent) => {
      const anchor = menuRef.current?.parentElement;
      if (anchor && event.target instanceof Node && !anchor.contains(event.target)) onClose();
    };
    document.addEventListener("mousedown", onPointer);
    return () => {
      document.removeEventListener("mousedown", onPointer);
    };
  }, [onClose]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const all = items();
    const index = all.findIndex((el) => el === document.activeElement);
    const move = (to: number) => {
      event.preventDefault();
      all[(to + all.length) % all.length]?.focus();
    };
    switch (event.key) {
      case "Escape":
        event.preventDefault();
        event.stopPropagation();
        onEscape();
        break;
      case "ArrowDown":
        move(index + 1);
        break;
      case "ArrowUp":
        move(index - 1);
        break;
      case "Home":
        move(0);
        break;
      case "End":
        move(all.length - 1);
        break;
      case "Tab":
        onClose();
        break;
    }
  };

  const itemClass =
    "flex w-full flex-col items-start rounded px-2 py-1.5 text-left text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-500";

  return (
    <div
      ref={menuRef}
      role="menu"
      aria-label={`Connect to ${device.name}`}
      onKeyDown={onKeyDown}
      className={`${className} z-30 rounded-md border border-slate-200 bg-white p-1 shadow-lg dark:border-slate-700 dark:bg-slate-900`}
    >
      <p className="px-2 pb-1 pt-0.5 text-xs text-slate-500">
        {device.name} · {device.host}
      </p>
      {entries.length === 0 ? (
        <p className="px-2 py-1.5 text-sm text-slate-500">No connections yet</p>
      ) : (
        entries.map(({ connection, disabledReason }) => {
          const url = connection.protocol === "web" ? webUrl(connection, device.host) : null;
          const credential =
            connection.signIn === "shared"
              ? credentialLabel(connection.credentialId)
              : SIGN_IN_SHORT[connection.signIn];
          const detail = [
            url ?? `port ${String(connection.port)}`,
            credential,
            connection.options.jumpHost ? "via jump host" : null,
          ]
            .filter(Boolean)
            .join(" · ");
          const disabled = disabledReason !== null;
          return (
            <button
              key={connection.id}
              type="button"
              role="menuitem"
              aria-disabled={disabled}
              title={disabledReason ?? undefined}
              onClick={() => {
                if (disabled) return;
                onConnect(connection);
              }}
              className={`${itemClass} ${
                disabled
                  ? "cursor-not-allowed text-slate-400 dark:text-slate-500"
                  : "hover:bg-slate-100 dark:hover:bg-slate-800"
              }`}
            >
              <span className="flex items-center gap-1.5 font-medium">
                <ServiceDot
                  service={serviceStatuses.find((s) => s.connectionId === connection.id)}
                />
                {PROTOCOL_LABELS[connection.protocol]}
              </span>
              <span className="truncate text-xs text-slate-500">{detail}</span>
              {disabledReason ? (
                <span className="text-xs italic text-slate-400">{disabledReason}</span>
              ) : null}
            </button>
          );
        })
      )}
      {services.map((source) => {
        const disabled = source.disabledReason !== null;
        return (
          <button
            key={`services:${source.connectionId}`}
            type="button"
            role="menuitem"
            aria-disabled={disabled}
            title={source.disabledReason ?? undefined}
            onClick={() => {
              if (disabled || source.kind === null) return;
              openPanel(servicesPanelRequest(device, source.connectionId, source.kind));
              onClose();
            }}
            className={`${itemClass} ${
              disabled
                ? "cursor-not-allowed text-slate-400 dark:text-slate-500"
                : "hover:bg-slate-100 dark:hover:bg-slate-800"
            }`}
          >
            <span className="font-medium">{source.label}</span>
            <span className="truncate text-xs text-slate-500">
              {canConnect ? "list, start/stop/restart, logs" : "read-only list"}
            </span>
            {source.disabledReason ? (
              <span className="text-xs italic text-slate-400">{source.disabledReason}</span>
            ) : null}
          </button>
        );
      })}
      <div className="my-1 border-t border-slate-200 dark:border-slate-700" />
      <button
        type="button"
        role="menuitem"
        onClick={onEdit}
        className={`${itemClass} hover:bg-slate-100 dark:hover:bg-slate-800`}
      >
        {entries.length === 0 && canEdit
          ? "Add connection…"
          : canEdit
            ? "Edit device…"
            : "View details…"}
      </button>
    </div>
  );
}
