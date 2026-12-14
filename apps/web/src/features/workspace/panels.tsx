import { useQuery } from "@tanstack/react-query";
import { POWERED_BY } from "@pitikaconsole/shared";
import {
  DEFAULT_HOME_ICON,
  DEFAULT_LOGO,
  displayName,
  logoSrc,
  useBranding,
} from "../../lib/branding";
import { apiClient, queryKeys } from "../../lib/api";
import { useControlChannelStore } from "../../stores/controlChannel";

/** What PitikaConsole does, in plain words (no roadmap: everything listed here is available). */
const FEATURES: { title: string; text: string }[] = [
  {
    title: "SSH and SFTP",
    text: "Terminals in the browser, with a file browser for uploads and downloads.",
  },
  {
    title: "RDP, VNC and Telnet",
    text: "Windows desktops, VNC screens and Telnet consoles in a tab, with clipboard (and file transfer on RDP).",
  },
  {
    title: "Device web UIs",
    text: "Routers, switches, firewalls, NAS and hypervisors open as tabs through the built-in proxy.",
  },
  {
    title: "Services",
    text: "Start, stop and restart Linux, Windows and Docker services and containers, with live logs.",
  },
  {
    title: "Encrypted vault",
    text: "Shared logins for the team, plus My credentials: a personal vault only you can open.",
  },
  {
    title: "Sign in once",
    text: "With AD sign-in, RDP and SSH can log in with your own account: no password to type.",
  },
  {
    title: "Access control",
    text: "Two-factor sign-in, roles, access per device or group, and a full audit log.",
  },
  {
    title: "Network tools",
    text: "Up/down dots for every service with bell and e-mail alerts, session recording, network discovery and vulnerability scanning.",
  },
];

export function WelcomePanel() {
  const branding = useBranding();
  const orgLogo = logoSrc(branding);
  return (
    <div className="relative h-full overflow-hidden text-slate-700 dark:text-slate-300">
      {/* Watermark: the organisation logo when the superuser set one, else the PitikaConsole
          logo, fixed behind the content (it does not scroll). Its strength is the
          --pitika-watermark-opacity value in styles.css. */}
      <div
        aria-hidden="true"
        data-testid="welcome-watermark"
        className="pointer-events-none absolute inset-0 flex items-center justify-center p-6 select-none"
      >
        <img
          src={orgLogo ?? DEFAULT_LOGO}
          alt=""
          width={720}
          height={480}
          draggable={false}
          className={`welcome-watermark h-auto max-h-full w-full max-w-3xl object-contain${
            orgLogo === null ? " welcome-watermark-default" : ""
          }`}
        />
      </div>
      <div className="relative h-full overflow-y-auto p-4 sm:p-6">
        <header className="flex items-center gap-3">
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
        </header>
        <p className="mt-3 max-w-prose text-base font-medium text-slate-800 dark:text-slate-200">
          One browser tab for every server, PC and device you manage.
        </p>
        <p className="mt-1 max-w-prose text-sm">
          Sessions open here as tabs: drag a tab to split the view, or close it when you are done.
        </p>

        <h2 className="mt-6 text-sm font-semibold text-slate-900 dark:text-slate-100">
          What you can do
        </h2>
        <ul className="mt-2 grid max-w-5xl gap-3 sm:grid-cols-2 xl:grid-cols-4">
          {FEATURES.map((feature) => (
            <li
              key={feature.title}
              className="welcome-card rounded-lg border border-slate-300 bg-slate-50/90 p-3 shadow-md shadow-slate-300/60 backdrop-blur-[1px] dark:border-slate-800 dark:bg-slate-900/70 dark:shadow-none"
            >
              <p className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                {feature.title}
              </p>
              <p className="mt-1 text-sm">{feature.text}</p>
            </li>
          ))}
        </ul>

        <h2 className="mt-6 text-sm font-semibold text-slate-900 dark:text-slate-100">
          Getting started
        </h2>
        <ol className="mt-2 max-w-prose list-decimal space-y-1 pl-5 text-sm">
          <li>Add groups and devices from the sidebar with + Group and + Device.</li>
          <li>
            Unlock the vault with your master password from the yellow banner. It locks again after
            sign-out, auto-lock or a server restart.
          </li>
          <li>
            On each connection, choose Sign in with: Shared password, AD password, My credentials or
            Ask every time. Save your own logins under My credentials in the user menu.
          </li>
          <li>
            Click a device in the sidebar and pick a connection to open it. The pencil opens the
            device settings.
          </li>
          <li>
            Press Ctrl+K (Cmd+K on a Mac) to find a device, a tab or a page. Inside a terminal, use
            Ctrl+Shift+K. Closed this Welcome tab? Press Alt+Shift+H (Option+Shift+H on a Mac) to
            bring it back.
          </li>
          <li>User menu → Settings: theme, accent colour, terminal colours and font size.</li>
        </ol>

        <p className="mt-6 max-w-prose text-xs text-slate-500">
          Use PitikaConsole only for devices you own or are authorized to manage.
        </p>
      </div>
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
