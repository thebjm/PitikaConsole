import { useQuery } from "@tanstack/react-query";
import { POWERED_BY } from "@pitikaconsole/shared";
import { DEFAULT_HOME_ICON, displayName, logoSrc, useBranding } from "../../lib/branding";
import { apiClient, queryKeys } from "../../lib/api";
import { useControlChannelStore } from "../../stores/controlChannel";

const PROTOCOLS = [
  { name: "SSH + SFTP (available)", phase: 2 },
  { name: "RDP, VNC, Telnet through the remote engine (available)", phase: 3 },
  { name: "Device web UIs through the built-in reverse proxy (available)", phase: 4 },
  { name: "Services: systemd, Windows (OpenSSH), Docker + audit log viewer (available)", phase: 5 },
  {
    name: "Command palette, tab restore, themes, phone layout, installable app (available)",
    phase: 6,
  },
  {
    name: "Network discovery, importers, session recording + playback (available)",
    phase: 6,
  },
  { name: "Native desktop and mobile apps (Tauri; only when you ask)", phase: 7 },
];

export function WelcomePanel() {
  const branding = useBranding();
  const orgLogo = logoSrc(branding);
  return (
    <div className="h-full overflow-y-auto p-6 text-slate-700 dark:text-slate-300">
      <div className="flex items-center gap-3">
        <img
          src={orgLogo ?? DEFAULT_HOME_ICON}
          alt=""
          width={56}
          height={56}
          data-testid="welcome-logo"
          className={
            orgLogo === null ? "h-14 w-14 rounded-xl" : "h-14 w-auto max-w-[10rem] object-contain"
          }
        />
        <div>
          <h1 className="text-xl font-semibold text-slate-900 dark:text-slate-100">
            {displayName(branding)}
          </h1>
          {branding.organizationName !== null ? (
            <p className="text-xs text-slate-500">{POWERED_BY}</p>
          ) : null}
        </div>
      </div>
      <p className="mt-2 max-w-prose text-sm">
        One browser tab for every device you manage. Sessions open here as sub-tabs: drag a tab to
        split the view, or close it when you are done.
      </p>
      <h2 className="mt-6 text-sm font-semibold text-slate-900 dark:text-slate-100">
        Getting started
      </h2>
      <ul className="mt-2 list-disc space-y-1 pl-5 text-sm">
        <li>Add groups and devices from the sidebar (+ Group, + Device).</li>
        <li>User menu → Devices lists every device in one table to search, filter and manage.</li>
        <li>Save logins under Credentials in the user menu, then pick them on a connection.</li>
        <li>
          Each person unlocks the vault with their own master password from the yellow banner (again
          after sign-out, auto-lock or a server restart).
        </li>
        <li>
          Click a device in the sidebar to pick one of its connections (SSH opens a terminal). The
          pencil, or Edit device in that menu, opens the device settings. The first SSH connection
          asks you to check the host key fingerprint; Files opens the SFTP browser.
        </li>
        <li>
          Web connections open the device&apos;s own web UI (router, NAS, hypervisor…) in a sub-tab
          with its own address bar. Tick &quot;Ignore certificate errors&quot; for self-signed
          HTTPS.
        </li>
        <li>
          Services: the device menu lists &quot;Services (systemd)&quot; or &quot;Windows
          services&quot; for each SSH connection, and Docker connections open the container list.
          Start, stop and restart ask first and are written to the audit log.
        </li>
        <li>Admins manage users and read (filter, export) the audit log from the user menu.</li>
        <li>
          Press Ctrl+K (Cmd+K on a Mac), or the search button, to find a device, a tab or a page.
          Inside a terminal, use Ctrl+Shift+K: Ctrl+K belongs to the shell there.
        </li>
        <li>
          User menu → Settings: theme, accent colour (Pitika neon matches the logo), terminal
          colours and font size. Your tabs come back after a reload; connections wait for a click on
          Reconnect.
        </li>
      </ul>
      <h2 className="mt-6 text-sm font-semibold text-slate-900 dark:text-slate-100">Roadmap</h2>
      <ul className="mt-2 space-y-1 text-sm">
        {PROTOCOLS.map((item) => (
          <li key={item.name} className="flex gap-2">
            <span className="w-16 shrink-0 text-slate-500">Phase {item.phase}</span>
            <span>{item.name}</span>
          </li>
        ))}
      </ul>
      <p className="mt-6 max-w-prose text-xs text-slate-500">
        Use PitikaConsole only for devices you own or are authorized to manage.
      </p>
    </div>
  );
}

export function ServerPanel() {
  const health = useQuery({
    queryKey: queryKeys.health,
    queryFn: ({ signal }) => apiClient.getHealth(signal),
  });
  const channel = useControlChannelStore((state) => state.status);
  const latency = useControlChannelStore((state) => state.latencyMs);

  return (
    <div className="h-full overflow-y-auto p-6 text-sm text-slate-700 dark:text-slate-300">
      <h1 className="text-base font-semibold text-slate-900 dark:text-slate-100">Server</h1>
      <dl className="mt-3 grid max-w-md grid-cols-[auto_1fr] gap-x-6 gap-y-1">
        <dt className="text-slate-500">Address</dt>
        <dd>{apiClient.baseUrl === "" ? "Same origin" : apiClient.baseUrl}</dd>
        <dt className="text-slate-500">Health</dt>
        <dd>
          {health.isPending ? "Checking…" : health.isSuccess ? health.data.status : "Unreachable"}
        </dd>
        <dt className="text-slate-500">Version</dt>
        <dd>{health.data?.version ?? "—"}</dd>
        <dt className="text-slate-500">API</dt>
        <dd>{health.data?.apiVersion ?? "—"}</dd>
        <dt className="text-slate-500">Uptime</dt>
        <dd>{health.data ? `${Math.floor(health.data.uptimeSeconds)} s` : "—"}</dd>
        <dt className="text-slate-500">Live channel</dt>
        <dd>
          {channel}
          {latency !== null ? ` (${latency} ms)` : ""}
        </dd>
      </dl>
    </div>
  );
}
