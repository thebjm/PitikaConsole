import { useCallback } from "react";
import { DockviewReact, themeDark, themeLight } from "dockview-react";
import type { DockviewReadyEvent } from "dockview-react";
import { useThemeStore } from "../../stores/theme";
import { ServerPanel, WelcomePanel } from "./panels";

const components = {
  welcome: WelcomePanel,
  server: ServerPanel,
};

/** The sub-tab area. Every session (SSH, RDP, VNC, web, services) becomes a dockview panel. */
export function Workspace() {
  const theme = useThemeStore((state) => state.theme);

  const onReady = useCallback((event: DockviewReadyEvent) => {
    event.api.addPanel({ id: "welcome", component: "welcome", title: "Welcome" });
    event.api.addPanel({
      id: "server",
      component: "server",
      title: "Server",
      inactive: true,
    });
  }, []);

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
