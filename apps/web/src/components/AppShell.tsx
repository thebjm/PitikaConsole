import { useEffect, useState } from "react";
import { Sidebar } from "./Sidebar";
import { StatusBar } from "./StatusBar";
import { ThemeToggle } from "./ThemeToggle";
import { Workspace } from "../features/workspace/Workspace";
import { useThemeStore } from "../stores/theme";

export function AppShell() {
  const theme = useThemeStore((state) => state.theme);
  const [sidebarOpen, setSidebarOpen] = useState(false);

  useEffect(() => {
    const root = document.documentElement;
    root.classList.toggle("dark", theme === "dark");
    root.style.colorScheme = theme;
  }, [theme]);

  return (
    <div className="flex h-dvh flex-col bg-white text-slate-900 dark:bg-slate-900 dark:text-slate-100">
      <header className="flex h-12 shrink-0 items-center gap-3 border-b border-slate-200 px-3 dark:border-slate-800">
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
        <img src="/icon.svg" alt="" className="h-6 w-6" />
        <span className="font-semibold">PitikaConsole</span>
        <div className="ml-auto">
          <ThemeToggle />
        </div>
      </header>
      <div className="relative flex min-h-0 flex-1">
        <Sidebar
          open={sidebarOpen}
          onClose={() => {
            setSidebarOpen(false);
          }}
        />
        <main className="min-w-0 flex-1">
          <Workspace />
        </main>
      </div>
      <StatusBar />
    </div>
  );
}
