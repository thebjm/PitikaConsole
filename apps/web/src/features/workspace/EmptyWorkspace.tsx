import type { IWatermarkPanelProps } from "dockview-react";
import { DEFAULT_LOGO, logoSrc, useBranding } from "../../lib/branding";
import { showWelcome, WELCOME_SHORTCUT, WELCOME_SHORTCUT_MAC } from "./welcomeShortcut";

function Key({ children }: { children: string }) {
  return (
    <kbd className="rounded border border-slate-300 bg-white px-1.5 py-0.5 font-mono text-xs text-slate-800 shadow-sm dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200">
      {children}
    </kbd>
  );
}

/** What the tab area shows when every tab is closed: the logo watermark and how to get back. */
export function EmptyWorkspace({ containerApi }: IWatermarkPanelProps) {
  const orgLogo = logoSrc(useBranding());
  return (
    <div
      data-testid="empty-workspace"
      className="relative flex h-full w-full items-center justify-center overflow-hidden text-slate-600 dark:text-slate-400"
    >
      <div
        aria-hidden="true"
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
      <div className="relative flex max-w-md flex-col items-center gap-3 p-6 text-center text-sm">
        <p className="text-base font-medium text-slate-800 dark:text-slate-200">No tabs open</p>
        <p>
          Press <Key>{WELCOME_SHORTCUT}</Key> to bring back the Welcome screen
          <span className="block text-xs text-slate-500">({WELCOME_SHORTCUT_MAC} on a Mac)</span>
        </p>
        <p className="text-xs text-slate-500">
          Or press <Key>Ctrl+K</Key> to find a device or a page, or pick a device in the sidebar.
        </p>
        <button
          type="button"
          onClick={() => {
            showWelcome(containerApi);
          }}
          className="mt-1 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm font-medium text-slate-800 shadow-sm hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100 dark:hover:bg-slate-800"
        >
          Open Welcome
        </button>
      </div>
    </div>
  );
}
