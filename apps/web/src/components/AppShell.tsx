import { useEffect, useState } from "react";
import { Sidebar } from "./Sidebar";
import { StatusBar } from "./StatusBar";
import { ThemeToggle } from "./ThemeToggle";
import { UserMenu } from "./UserMenu";
import { VaultBanner } from "../features/vault/VaultBanner";
import { useLiveEvents } from "../lib/useLiveEvents";
import { Workspace } from "../features/workspace/Workspace";
import { useSessionViewStore } from "../stores/sessionView";
import { useThemeStore } from "../stores/theme";

export function AppShell() {
  const theme = useThemeStore((state) => state.theme);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  // Focus mode: a session tab fills the window; the shell keeps everything mounted but hidden
  // so sessions, the sidebar's state and the live-events channel survive the switch.
  const focus = useSessionViewStore((state) => state.focusPanelId !== null);
  useLiveEvents();

  useEffect(() => {
    const root = document.documentElement;
    root.classList.toggle("dark", theme === "dark");
    root.style.colorScheme = theme;
  }, [theme]);

  return (
    <div
      className="flex h-dvh flex-col bg-white text-slate-900 dark:bg-slate-900 dark:text-slate-100"
      data-focus-mode={focus ? "true" : undefined}
    >
      <header
        hidden={focus}
        className="flex h-12 shrink-0 items-center gap-3 border-b border-slate-200 px-3 dark:border-slate-800"
      >
        <button
          type="button"
          onClick={() => {
            setSidebarOpen((value) => !value);
          }}
          className="rounded-md px-2 py-1 text-sm hover:bg-slate-100 md:hidden dark:hover:bg-slate-800"
          aria-label="Toggle device list"
          aria-expanded={sidebarOpen}
        >
          Devices
        </button>
        <img src="/brand/mark-64.png" alt="" className="h-6 w-6 rounded-sm" />
        <span className="font-semibold">PitikaConsole</span>
        <div className="ml-auto flex items-center gap-1">
          <ThemeToggle />
          <UserMenu />
        </div>
      </header>
      {focus ? null : <VaultBanner />}
      <div className="relative flex min-h-0 flex-1">
        <div hidden={focus} className="contents">
          <Sidebar
            open={sidebarOpen}
            onClose={() => {
              setSidebarOpen(false);
            }}
          />
        </div>
        <main className={`min-w-0 flex-1 ${focus ? "pc-focus-mode" : ""}`}>
          <Workspace />
        </main>
      </div>
      <div hidden={focus}>
        <StatusBar />
      </div>
    </div>
  );
}
