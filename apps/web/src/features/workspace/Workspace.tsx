import { useCallback, useEffect, useRef } from "react";
import type { FunctionComponent } from "react";
import { DockviewReact, themeDark, themeLight } from "dockview-react";
import type { DockviewReadyEvent, IDockviewPanelProps } from "dockview-react";
import { useThemeStore } from "../../stores/theme";
import { useWorkspaceStore } from "../../stores/workspace";
import type { PanelKind } from "../../stores/workspace";
import { AuditPanel } from "../admin/AuditPanel";
import { UsersPanel } from "../admin/UsersPanel";
import { SecurityPanel } from "../auth/SecurityPanel";
import { CredentialsPanel } from "../inventory/CredentialsPanel";
import { DevicePanel } from "../inventory/DevicePanel";
import { DevicesPanel } from "../inventory/DevicesPanel";
import { RemotePanel } from "../remote/RemotePanel";
import { ServicesPanel } from "../services/ServicesPanel";
import { SessionsPanel } from "../ssh/SessionsPanel";
import { SftpPanel } from "../ssh/SftpPanel";
import { TerminalPanel } from "../ssh/TerminalPanel";
import { WebPanel } from "../web/WebPanel";
import { ServerPanel, WelcomePanel } from "./panels";

const components: Record<PanelKind, FunctionComponent<IDockviewPanelProps>> = {
  welcome: WelcomePanel,
  server: ServerPanel,
  device: DevicePanel,
  devices: DevicesPanel,
  credentials: CredentialsPanel,
  users: UsersPanel,
  audit: AuditPanel,
  security: SecurityPanel,
  terminal: TerminalPanel,
  remote: RemotePanel,
  web: WebPanel,
  sftp: SftpPanel,
  sessions: SessionsPanel,
  services: ServicesPanel,
};

/** The sub-tab area. Every session (SSH, RDP, VNC, web, services) becomes a dockview panel. */
export function Workspace() {
  const theme = useThemeStore((state) => state.theme);
  const setApi = useWorkspaceStore((state) => state.setApi);
  // Keep the dockview API in a ref so a remount (React StrictMode runs effect
  // cleanup and setup twice in development) can publish it again: dockview
  // only fires onReady once per instance.
  const apiRef = useRef<DockviewReadyEvent["api"] | null>(null);

  const onReady = useCallback(
    (event: DockviewReadyEvent) => {
      apiRef.current = event.api;
      setApi(event.api);
      event.api.addPanel({ id: "welcome", component: "welcome", title: "Welcome" });
    },
    [setApi],
  );

  useEffect(() => {
    if (apiRef.current) setApi(apiRef.current);
    return () => {
      setApi(null);
    };
  }, [setApi]);

  return (
    <div className="h-full w-full" data-testid="workspace">
      <DockviewReact
        components={components}
        onReady={onReady}
        theme={theme === "dark" ? themeDark : themeLight}
      />
    </div>
  );
}
