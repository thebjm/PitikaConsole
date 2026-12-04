import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { SIDEBAR_WIDTH } from "@pitikaconsole/shared";
import { DEFAULT_MARK, displayName, logoSrc, useBranding } from "../lib/branding";
import { Sidebar } from "./Sidebar";
import { SidebarRail } from "./SidebarRail";
import { SidebarResizer } from "./SidebarResizer";
import { useAutoHidePanel } from "../lib/autoHidePanel";
import { clampSidebarWidth } from "../lib/sidebarWidth";
import { NotificationsBell } from "../features/alerts/NotificationsBell";
import { StatusBar } from "./StatusBar";
import { ThemeToggle } from "./ThemeToggle";
import { UserMenu } from "./UserMenu";
import { CommandPalette } from "../features/palette/CommandPalette";
import { usePaletteShortcut } from "../features/palette/shortcut";
import { VaultBanner } from "../features/vault/VaultBanner";
import { LoginPromptHost } from "../features/vault/LoginPromptHost";
import { useLayoutMode } from "../lib/layoutMode";
import { useSession } from "../lib/session";
import { useLiveEvents } from "../lib/useLiveEvents";
import { Workspace } from "../features/workspace/Workspace";
import { platform } from "../platform";
import { applyUpdate, usePwaStore } from "../platform/pwa";
import { usePreferencesStore } from "../stores/preferences";
import { useSessionViewStore } from "../stores/sessionView";
import { useWorkspaceStore } from "../stores/workspace";

/** Header logo + name: the organisation's when set (Settings → Branding), else PitikaConsole. */
function HeaderBrand() {
  const branding = useBranding();
  const src = logoSrc(branding);
  const name = displayName(branding);
  return (
    <>
      <img
        src={src ?? DEFAULT_MARK}
        alt=""
        data-testid="header-logo"
        className={src === null ? "h-6 w-6 rounded-sm" : "h-7 max-w-[7rem] object-contain"}
      />
      <span className="hidden truncate font-semibold min-[380px]:inline" title={name}>
        {name}
      </span>
    </>
  );
}

const subscribeViewport = (onChange: () => void) => platform.onViewportResize(onChange);
const viewportSnapshot = () => platform.viewportWidth();

function UpdateToast() {
  const waiting = usePwaStore((s) => s.waiting);
  const dismiss = usePwaStore((s) => s.setWaiting);
  if (!waiting) return null;
  return (
    <div
      role="status"
      className="fixed right-3 bottom-10 z-50 flex items-center gap-3 rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm shadow-lg dark:border-slate-700 dark:bg-slate-900"
    >
      <span>New version of PitikaConsole</span>
      <button
        type="button"
        className="font-medium text-sky-600 hover:underline dark:text-sky-400"
        onClick={applyUpdate}
      >
        Reload
      </button>
      <button
        type="button"
        className="text-slate-500 hover:underline"
        onClick={() => {
          dismiss(null);
        }}
      >
        Later
      </button>
    </div>
  );
}

export function AppShell() {
  const session = useSession();
  const userId = session.user.id;
  const prefsStatus = usePreferencesStore((s) => s.status);
  const prefsUser = usePreferencesStore((s) => s.userId);
  const layoutMode = useLayoutMode();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  // Devices sidebar width (desktop/tablet): saved per user, previewed live while dragging.
  const savedSidebarWidth = usePreferencesStore((s) => s.prefs.sidebarWidth);
  const [previewWidth, setPreviewWidth] = useState<number | null>(null);
  const viewportWidth = useSyncExternalStore(subscribeViewport, viewportSnapshot, viewportSnapshot);
  const sidebarWidth = clampSidebarWidth(
    previewWidth ?? savedSidebarWidth ?? SIDEBAR_WIDTH.default,
    viewportWidth,
  );
  const commitSidebarWidth = useCallback((width: number | null) => {
    usePreferencesStore
      .getState()
      .update({ sidebarWidth: width === SIDEBAR_WIDTH.default ? null : width });
  }, []);
  // Icon strip + pin (desktop/tablet): which list the panel shows, and whether it is docked
  // (pinned) or slides over the tabs and hides when the pointer leaves (unpinned).
  const sidebarView = usePreferencesStore((s) => s.prefs.sidebarView);
  const sidebarPinned = usePreferencesStore((s) => s.prefs.sidebarPinned);
  const wide = layoutMode !== "phone";
  const overlay = wide && !sidebarPinned && !sidebarCollapsed;
  const panelRef = useRef<HTMLElement>(null);
  const railRef = useRef<HTMLElement>(null);
  const focusRail = useCallback(() => {
    railRef.current?.querySelector<HTMLElement>('[aria-pressed="true"]')?.focus();
  }, []);
  const autoHide = useAutoHidePanel(overlay, panelRef, railRef, focusRail);
  const api = useWorkspaceStore((s) => s.api);
  // Focus mode: a session tab fills the window; the shell keeps everything mounted but hidden
  // so sessions, the sidebar's state and the live-events channel survive the switch.
  const focus = useSessionViewStore((state) => state.focusPanelId !== null);
  useLiveEvents();
  usePaletteShortcut(setPaletteOpen);

  // Per-user settings (theme, terminal, saved tabs). The tab area waits for them so saved tabs
  // can be restored when dockview starts.
  useEffect(() => {
    void usePreferencesStore.getState().load(userId);
  }, [userId]);
  const prefsReady = prefsUser === userId && (prefsStatus === "ready" || prefsStatus === "error");

  // Save pending settings before the page goes away.
  useEffect(() => {
    const onHide = () => {
      void usePreferencesStore.getState().flush();
    };
    window.addEventListener("pagehide", onHide);
    return () => {
      window.removeEventListener("pagehide", onHide);
    };
  }, []);

  // On a phone the device list is a drawer: close it once something opens in the tab area.
  useEffect(() => {
    if (!api || layoutMode !== "phone") return;
    const subscription = api.onDidActivePanelChange(() => {
      setSidebarOpen(false);
    });
    return () => {
      subscription.dispose();
    };
  }, [api, layoutMode]);

  const closePalette = useCallback(() => {
    setPaletteOpen(false);
  }, []);

  const toggleDevices = () => {
    if (layoutMode === "phone") setSidebarOpen((value) => !value);
    else setSidebarCollapsed((value) => !value);
  };
  const devicesShown = layoutMode === "phone" ? sidebarOpen : !sidebarCollapsed;

  return (
    <div
      className="flex h-full flex-col bg-white text-slate-900 dark:bg-slate-900 dark:text-slate-100"
      data-focus-mode={focus ? "true" : undefined}
      data-layout={layoutMode}
    >
      <header
        hidden={focus}
        className="flex h-12 shrink-0 items-center gap-2 border-b border-slate-200 px-2 sm:gap-3 sm:px-3 dark:border-slate-800"
      >
        <button
          type="button"
          onClick={toggleDevices}
          className="inline-flex h-9 items-center gap-1.5 rounded-md px-2 text-sm hover:bg-slate-100 dark:hover:bg-slate-800"
          aria-label="Toggle device list"
          aria-expanded={devicesShown}
          title={devicesShown ? "Hide device list" : "Show device list"}
        >
          <svg
            viewBox="0 0 24 24"
            aria-hidden="true"
            className="h-4 w-4"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
          >
            <path d="M4 6h16M4 12h16M4 18h16" />
          </svg>
          <span className="md:hidden">Devices</span>
        </button>
        <HeaderBrand />
        <div className="ml-auto flex items-center gap-1">
          <button
            type="button"
            onClick={() => {
              setPaletteOpen(true);
            }}
            aria-label="Search and commands"
            title="Search and commands (Ctrl+K)"
            className="inline-flex h-9 min-w-9 items-center justify-center gap-2 rounded-md border border-slate-300 px-2 text-sm text-slate-600 hover:bg-slate-100 focus-visible:outline-2 focus-visible:outline-sky-500 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
          >
            <svg
              viewBox="0 0 24 24"
              aria-hidden="true"
              className="h-4 w-4"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
            >
              <circle cx="11" cy="11" r="7" />
              <path d="m20 20-3.5-3.5" />
            </svg>
            <span className="hidden lg:inline">Search</span>
            <kbd className="hidden rounded border border-slate-300 px-1 text-[10px] text-slate-500 lg:inline dark:border-slate-600">
              Ctrl K
            </kbd>
          </button>
          <ThemeToggle />
          <NotificationsBell />
          <UserMenu />
        </div>
      </header>
      {focus ? null : <VaultBanner />}
      <div className="relative flex min-h-0 flex-1">
        <div hidden={focus} className="contents">
          {sidebarOpen ? (
            <div
              aria-hidden="true"
              data-testid="drawer-backdrop"
              className="absolute inset-0 z-10 bg-slate-950/40 md:hidden"
              onClick={() => {
                setSidebarOpen(false);
              }}
            />
          ) : null}
          {wide && !sidebarCollapsed ? (
            <SidebarRail
              ref={railRef}
              view={sidebarView}
              panelShown={!overlay || autoHide.open}
              onSelect={(view) => {
                usePreferencesStore.getState().update({ sidebarView: view });
                if (overlay) autoHide.show();
              }}
              {...autoHide.handlers}
            />
          ) : null}
          <Sidebar
            open={sidebarOpen}
            collapsed={sidebarCollapsed}
            width={sidebarWidth}
            mode={overlay ? "overlay" : "docked"}
            overlayOpen={autoHide.open}
            panelRef={panelRef}
            panelProps={wide ? autoHide.handlers : undefined}
            onClose={() => {
              setSidebarOpen(false);
            }}
          />
          {wide && !sidebarCollapsed && !overlay ? (
            <SidebarResizer
              width={sidebarWidth}
              viewportWidth={viewportWidth}
              onPreview={setPreviewWidth}
              onCommit={commitSidebarWidth}
            />
          ) : null}
        </div>
        <main className={`min-w-0 flex-1 ${focus ? "pc-focus-mode" : ""}`}>
          {prefsReady ? (
            <Workspace />
          ) : (
            <div role="status" className="p-6 text-sm text-slate-500">
              Loading your tabs…
            </div>
          )}
        </main>
      </div>
      <div hidden={focus}>
        <StatusBar />
      </div>
      {paletteOpen ? <CommandPalette onClose={closePalette} /> : null}
      <LoginPromptHost />
      <UpdateToast />
    </div>
  );
}
