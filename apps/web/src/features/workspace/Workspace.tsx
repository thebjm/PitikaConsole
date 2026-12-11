import { useCallback, useEffect, useRef } from "react";
import type { FunctionComponent } from "react";
import { DockviewReact, themeDark, themeLight } from "dockview-react";
import type { DockviewApi, DockviewReadyEvent, IDockviewPanelProps } from "dockview-react";
import { useLayoutMode } from "../../lib/layoutMode";
import { RESTORE_COMPONENT, sanitizeLayout } from "../../lib/tabRestore";
import { addWelcome, restoreTabs } from "./restore";
import { usePreferencesStore } from "../../stores/preferences";
import { useThemeStore } from "../../stores/theme";
import { useWorkspaceStore } from "../../stores/workspace";
import type { PanelKind } from "../../stores/workspace";
import { AuditPanel } from "../admin/AuditPanel";
import { UsersPanel } from "../admin/UsersPanel";
import { AccessPanel } from "../admin/AccessPanel";
import { SecurityPanel } from "../auth/SecurityPanel";
import { CredentialsPanel } from "../inventory/CredentialsPanel";
import { MyCredentialsPanel } from "../vault/MyCredentialsPanel";
import { DevicePanel } from "../inventory/DevicePanel";
import { DevicesPanel } from "../inventory/DevicesPanel";
import { RemotePanel } from "../remote/RemotePanel";
import { DisplayPanel } from "../pitikaengine/DisplayPanel";
import { ServicesPanel } from "../services/ServicesPanel";
import { SessionsPanel } from "../ssh/SessionsPanel";
import { SettingsPanel } from "../settings/SettingsPanel";
import { CertificatePanel, DirectoryPanel } from "../settings/AdminPagePanels";
import { SftpPanel } from "../ssh/SftpPanel";
import { TerminalPanel } from "../ssh/TerminalPanel";
import { WebPanel } from "../web/WebPanel";
import { DiscoveryPanel } from "../discovery/DiscoveryPanel";
import { VulnScanPanel } from "../vulnscan/VulnScanPanel";
import { VulnScanResultPanel } from "../vulnscan/VulnScanResultPanel";
import { ImportPanel } from "../import/ImportPanel";
import { RecordingPanel } from "../recordings/RecordingPanel";
import { RecordingsPanel } from "../recordings/RecordingsPanel";
import { AlertsPanel } from "../alerts/AlertsPanel";
import { ServerPanel, WelcomePanel } from "./panels";
import { RestorePanel } from "./RestorePanel";
import { EmptyWorkspace } from "./EmptyWorkspace";
import { useWelcomeShortcut } from "./welcomeShortcut";

const components: Record<
  PanelKind | typeof RESTORE_COMPONENT,
  FunctionComponent<IDockviewPanelProps>
> = {
  [RESTORE_COMPONENT]: RestorePanel as FunctionComponent<IDockviewPanelProps>,
  welcome: WelcomePanel,
  server: ServerPanel,
  device: DevicePanel,
  devices: DevicesPanel,
  credentials: CredentialsPanel,
  myCredentials: MyCredentialsPanel,
  users: UsersPanel,
  access: AccessPanel,
  audit: AuditPanel,
  alerts: AlertsPanel,
  security: SecurityPanel,
  terminal: TerminalPanel,
  remote: RemotePanel,
  display: DisplayPanel as FunctionComponent<IDockviewPanelProps>,
  web: WebPanel,
  sftp: SftpPanel,
  sessions: SessionsPanel,
  settings: SettingsPanel,
  directory: DirectoryPanel,
  certificate: CertificatePanel,
  services: ServicesPanel,
  discovery: DiscoveryPanel,
  vulnscan: VulnScanPanel,
  vulnscanResult: VulnScanResultPanel as FunctionComponent<IDockviewPanelProps>,
  import: ImportPanel,
  recordings: RecordingsPanel,
  recording: RecordingPanel,
};

const LAYOUT_SAVE_DELAY_MS = 500;

/** The sub-tab area. Every session (SSH, RDP, VNC, web, services) becomes a dockview panel. */
export function Workspace() {
  const theme = useThemeStore((state) => state.theme);
  const setApi = useWorkspaceStore((state) => state.setApi);
  const api = useWorkspaceStore((state) => state.api);
  const layoutMode = useLayoutMode();
  const phone = layoutMode === "phone";
  // Keep the dockview API in a ref so a remount (React StrictMode runs effect
  // cleanup and setup twice in development) can publish it again: dockview
  // only fires onReady once per instance.
  const apiRef = useRef<DockviewApi | null>(null);
  const phoneRef = useRef(phone);
  useEffect(() => {
    phoneRef.current = phone;
  }, [phone]);

  const onReady = useCallback(
    (event: DockviewReadyEvent) => {
      apiRef.current = event.api;
      setApi(event.api);
      if (!restoreTabs(event.api, phoneRef.current)) addWelcome(event.api);
    },
    [setApi],
  );

  useEffect(() => {
    if (apiRef.current) setApi(apiRef.current);
    return () => {
      setApi(null);
    };
  }, [setApi]);

  useWelcomeShortcut(api);

  // Save the layout (debounced) whenever tabs open, close, move or resize.
  useEffect(() => {
    if (!api) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const save = () => {
      const { prefs, saveLayout } = usePreferencesStore.getState();
      if (!prefs.restoreTabs) return;
      saveLayout(sanitizeLayout(api.toJSON(), new Date().toISOString()));
    };
    const subscription = api.onDidLayoutChange(() => {
      clearTimeout(timer);
      timer = setTimeout(save, LAYOUT_SAVE_DELAY_MS);
    });
    return () => {
      subscription.dispose();
      if (timer !== undefined) {
        clearTimeout(timer);
        save();
      }
    };
  }, [api]);

  return (
    <div className="h-full w-full" data-testid="workspace" data-layout={layoutMode}>
      <DockviewReact
        components={components}
        onReady={onReady}
        watermarkComponent={EmptyWorkspace}
        theme={theme === "dark" ? themeDark : themeLight}
        // Phone: one tab strip, no drag-to-split (a long-press would start a drag).
        disableDnd={phone}
        singleTabMode={phone ? "fullwidth" : "default"}
      />
    </div>
  );
}
