import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiClient, queryKeys } from "../lib/api";
import { useHasRole, useSession, useSharedVaultAccess } from "../lib/session";
import { useAboutStore } from "../stores/about";
import { usePreferencesStore } from "../stores/preferences";
import { useWorkspaceStore } from "../stores/workspace";
import type { OpenPanelRequest } from "../stores/workspace";

/** Account menu: admin pages, vault lock, account security and sign out. */
export function UserMenu() {
  const session = useSession();
  const isAdmin = useHasRole("admin");
  const isOperator = useHasRole("operator");
  const sharedVaultAccess = useSharedVaultAccess();
  const openPanel = useWorkspaceStore((s) => s.openPanel);
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const showAbout = useAboutStore((s) => s.show);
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
      // Forget this user's settings in memory (the saved copy stays on the server).
      usePreferencesStore.getState().reset();
      // Reset every cached response from this session; AuthGate then shows the sign-in page.
      await queryClient.resetQueries();
    },
  });

  const item = (label: string, request: OpenPanelRequest) => (
    <button
      type="button"
      role="menuitem"
      className="block w-full px-3 py-1.5 text-left text-sm pointer-coarse:py-3 hover:bg-slate-100 dark:hover:bg-slate-800"
      onClick={() => {
        setOpen(false);
        openPanel(request);
      }}
    >
      {label}
    </button>
  );

  return (
    <div className="relative">
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => {
          setOpen((v) => !v);
        }}
        className="rounded-md px-2 py-1 text-sm hover:bg-slate-100 dark:hover:bg-slate-800"
      >
        {session.user.username}{" "}
        <span className="text-xs text-slate-500">({session.user.role})</span>
      </button>
      {open ? (
        <div
          role="menu"
          className="absolute right-0 z-30 mt-1 max-h-[calc(100dvh-4rem)] w-56 overflow-y-auto rounded-md border border-slate-200 bg-white py-1 shadow-lg dark:border-slate-700 dark:bg-slate-900"
        >
          {item("Devices", { id: "devices", component: "devices", title: "Devices" })}
          {item("My credentials", {
            id: "myCredentials",
            component: "myCredentials",
            title: "My credentials",
          })}
          {isOperator && sharedVaultAccess
            ? item("Shared credentials", {
                id: "credentials",
                component: "credentials",
                title: "Shared credentials",
              })
            : null}
          {isOperator
            ? item("Sessions & host keys", {
                id: "sessions",
                component: "sessions",
                title: "Sessions",
              })
            : null}
          {isOperator
            ? item("Network discovery", {
                id: "discovery",
                component: "discovery",
                title: "Discovery",
              })
            : null}
          {isOperator
            ? item("Vulnerability scan", {
                id: "vulnscan",
                component: "vulnscan",
                title: "Vulnerability scan",
              })
            : null}
          {isOperator
            ? item("Import devices", { id: "import", component: "import", title: "Import" })
            : null}
          {isOperator
            ? item("Recordings", { id: "recordings", component: "recordings", title: "Recordings" })
            : null}
          {isAdmin ? item("Users", { id: "users", component: "users", title: "Users" }) : null}
          {isAdmin
            ? item("Groups & device access", {
                id: "access",
                component: "access",
                title: "Access",
              })
            : null}
          {isAdmin
            ? item("Audit log", { id: "audit", component: "audit", title: "Audit log" })
            : null}
          {isAdmin ? item("Alerts", { id: "alerts", component: "alerts", title: "Alerts" }) : null}
          {isAdmin
            ? item("Directory (AD / LDAP)", {
                id: "directory",
                component: "directory",
                title: "Directory",
              })
            : null}
          {isAdmin
            ? item("HTTPS certificate", {
                id: "certificate",
                component: "certificate",
                title: "HTTPS certificate",
              })
            : null}
          {item("Settings", { id: "settings", component: "settings", title: "Settings" })}
          {item("Account security", { id: "security", component: "security", title: "Security" })}
          {item("Server", { id: "server", component: "server", title: "Server" })}
          {isAdmin ? (
            <a
              role="menuitem"
              href={`${apiClient.baseUrl}/api/v1/export`}
              download
              className="block px-3 py-1.5 text-sm pointer-coarse:py-3 hover:bg-slate-100 dark:hover:bg-slate-800"
            >
              Export inventory (JSON, no secrets)
            </a>
          ) : null}
          {isAdmin ? (
            <a
              role="menuitem"
              href={apiClient.inventoryCsvUrl()}
              download
              className="block px-3 py-1.5 text-sm pointer-coarse:py-3 hover:bg-slate-100 dark:hover:bg-slate-800"
            >
              Export inventory (CSV, no secrets)
            </a>
          ) : null}
          {isAdmin && vault.data && !vault.data.locked ? (
            <button
              type="button"
              role="menuitem"
              className="block w-full px-3 py-1.5 text-left text-sm pointer-coarse:py-3 hover:bg-slate-100 dark:hover:bg-slate-800"
              onClick={() => {
                setOpen(false);
                lock.mutate();
              }}
            >
              Lock vault now
            </button>
          ) : null}
          <button
            type="button"
            role="menuitem"
            className="block w-full px-3 py-1.5 text-left text-sm pointer-coarse:py-3 hover:bg-slate-100 dark:hover:bg-slate-800"
            onClick={() => {
              setOpen(false);
              showAbout();
            }}
          >
            Help &amp; About
          </button>
          <hr className="my-1 border-slate-200 dark:border-slate-700" />
          <button
            type="button"
            role="menuitem"
            className="block w-full px-3 py-1.5 text-left text-sm text-rose-600 hover:bg-slate-100 dark:text-rose-400 dark:hover:bg-slate-800"
            onClick={() => {
              setOpen(false);
              logout.mutate();
            }}
          >
            Sign out
          </button>
        </div>
      ) : null}
    </div>
  );
}
