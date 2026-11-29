import { COPYRIGHT_NOTICE, POWERED_BY } from "@pitikaconsole/shared";
import { DEFAULT_MARK, useBranding } from "../lib/branding";
import { useAboutStore } from "../stores/about";

/**
 * The fixed product notice at the bottom of every screen, signed in or not. It always shows the
 * default PitikaConsole mark (never the organisation logo), and no setting hides or changes it.
 * Focus mode keeps it as this slim bar below the session (it never overlaps the remote screen);
 * browser full screen shows only the session, so it is out of view until full screen ends.
 */
export function CopyrightFooter() {
  const branding = useBranding();
  const showAbout = useAboutStore((s) => s.show);
  return (
    <footer
      data-testid="copyright-footer"
      className="flex shrink-0 flex-wrap items-center justify-center gap-x-1.5 border-t border-slate-200 bg-slate-50 px-2 py-0.5 text-center text-[11px] leading-4 text-slate-500 dark:border-slate-800 dark:bg-slate-950 dark:text-slate-400"
    >
      <img src={DEFAULT_MARK} alt="" width={14} height={14} className="h-3.5 w-3.5 rounded-sm" />
      <span>
        {POWERED_BY}
        {branding.version === "" ? "" : ` v${branding.version}`}
      </span>
      <span aria-hidden="true">·</span>
      <span>{COPYRIGHT_NOTICE}</span>
      <span aria-hidden="true">·</span>
      <button
        type="button"
        onClick={showAbout}
        className="underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-sky-500"
      >
        About
      </button>
    </footer>
  );
}
