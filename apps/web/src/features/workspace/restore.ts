import type { DockviewApi, SerializedDockview } from "dockview-react";
import { layoutForRestore } from "../../lib/tabRestore";
import { usePreferencesStore } from "../../stores/preferences";

export function addWelcome(api: DockviewApi): void {
  if (!api.getPanel("welcome")) {
    api.addPanel({ id: "welcome", component: "welcome", title: "Welcome" });
  }
}

/** Put back the user's saved tabs (connections as "click to reconnect"); false if none. */
export function restoreTabs(api: DockviewApi, phone: boolean): boolean {
  const { prefs } = usePreferencesStore.getState();
  if (!prefs.restoreTabs) return false;
  const layout = layoutForRestore(prefs.layout, { phone });
  if (layout === null) return false;
  try {
    api.fromJSON(layout as unknown as SerializedDockview);
    return api.panels.length > 0;
  } catch {
    // A layout this dockview version can't read: start fresh rather than fail.
    api.clear();
    return false;
  }
}
