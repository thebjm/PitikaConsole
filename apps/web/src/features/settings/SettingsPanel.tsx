import { ACCENTS, TERMINAL_FONT_SIZE, TERMINAL_THEMES, THEME_MODES } from "@pitikaconsole/shared";
import type { TerminalTheme } from "@pitikaconsole/shared";
import { ACCENT_LABELS, THEME_MODE_LABELS } from "./labels";
import { Button, SelectField } from "../../components/ui";
import { ServerSettings } from "./ServerSettings";
import { useHasRole } from "../../lib/session";
import { TERMINAL_THEME_LABELS, terminalTheme } from "../../lib/terminalThemes";
import { usePreferencesStore } from "../../stores/preferences";
import { useThemeStore } from "../../stores/theme";

function Swatch({ color, second }: { color: string; second?: string | undefined }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 20 20" className="h-5 w-5 shrink-0">
      <circle cx="10" cy="10" r="9" fill={color} />
      {second ? <path d="M10 1a9 9 0 0 1 0 18z" fill={second} /> : null}
    </svg>
  );
}

const SECTION = "rounded-lg border border-slate-200 p-4 dark:border-slate-800";

/** Settings → Appearance and tabs. Saved per user on the server (no secrets in here). */
export function SettingsPanel() {
  const mode = useThemeStore((s) => s.mode);
  const accent = useThemeStore((s) => s.accent);
  const appTheme = useThemeStore((s) => s.theme);
  const setMode = useThemeStore((s) => s.setMode);
  const setAccent = useThemeStore((s) => s.setAccent);
  const prefs = usePreferencesStore((s) => s.prefs);
  const status = usePreferencesStore((s) => s.status);
  const update = usePreferencesStore((s) => s.update);
  const saveLayout = usePreferencesStore((s) => s.saveLayout);
  const isAdmin = useHasRole("admin");
  const preview = terminalTheme(prefs.terminal.theme, appTheme);

  return (
    <div className="h-full overflow-y-auto p-4 sm:p-6">
      <div className="mx-auto max-w-2xl space-y-4">
        <h1 className="text-lg font-semibold">Settings</h1>
        {status === "error" ? (
          <p role="alert" className="text-sm text-amber-600 dark:text-amber-400">
            Could not load your saved settings; changes apply in this browser only until the next
            sign-in.
          </p>
        ) : null}

        <section className={SECTION} aria-labelledby="settings-appearance">
          <h2 id="settings-appearance" className="mb-3 text-sm font-semibold">
            Appearance
          </h2>
          <fieldset>
            <legend className="mb-1 text-xs font-medium text-slate-600 dark:text-slate-300">
              Theme
            </legend>
            <div className="flex flex-wrap gap-2">
              {THEME_MODES.map((value) => (
                <label
                  key={value}
                  className="flex cursor-pointer items-center gap-2 rounded-md border border-slate-300 px-3 py-1.5 text-sm has-[:checked]:border-sky-500 has-[:checked]:bg-sky-50 pointer-coarse:py-2.5 dark:border-slate-700 dark:has-[:checked]:bg-sky-950/50"
                >
                  <input
                    type="radio"
                    name="theme-mode"
                    value={value}
                    checked={mode === value}
                    onChange={() => {
                      setMode(value);
                    }}
                  />
                  {THEME_MODE_LABELS[value]}
                </label>
              ))}
            </div>
          </fieldset>
          <fieldset className="mt-4">
            <legend className="mb-1 text-xs font-medium text-slate-600 dark:text-slate-300">
              Accent colour
            </legend>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
              {ACCENTS.map((value) => (
                <label
                  key={value}
                  className="flex cursor-pointer items-center gap-2 rounded-md border border-slate-300 px-3 py-1.5 text-sm has-[:checked]:border-sky-500 has-[:checked]:bg-sky-50 pointer-coarse:py-2.5 dark:border-slate-700 dark:has-[:checked]:bg-sky-950/50"
                >
                  <input
                    type="radio"
                    name="accent"
                    value={value}
                    className="sr-only"
                    checked={accent === value}
                    onChange={() => {
                      setAccent(value);
                    }}
                  />
                  <Swatch
                    color={ACCENT_LABELS[value].swatch}
                    second={ACCENT_LABELS[value].second}
                  />
                  {ACCENT_LABELS[value].label}
                </label>
              ))}
            </div>
            <p className="mt-2 text-xs text-slate-500">
              Pitika neon matches the logo: navy background in dark mode, cyan highlights, yellow
              active tab.
            </p>
          </fieldset>
        </section>

        <section className={SECTION} aria-labelledby="settings-terminal">
          <h2 id="settings-terminal" className="mb-3 text-sm font-semibold">
            SSH terminal
          </h2>
          <div className="grid gap-3 sm:grid-cols-2">
            <SelectField
              label="Terminal colours"
              value={prefs.terminal.theme}
              onChange={(event) => {
                update({ terminal: { theme: event.target.value as TerminalTheme } });
              }}
            >
              {TERMINAL_THEMES.map((value) => (
                <option key={value} value={value}>
                  {TERMINAL_THEME_LABELS[value]}
                </option>
              ))}
            </SelectField>
            <div>
              <label
                htmlFor="settings-font-size"
                className="mb-1 block text-xs font-medium text-slate-600 dark:text-slate-300"
              >
                Font size: {prefs.terminal.fontSize}px
              </label>
              <input
                id="settings-font-size"
                type="range"
                min={TERMINAL_FONT_SIZE.min}
                max={TERMINAL_FONT_SIZE.max}
                step={1}
                value={prefs.terminal.fontSize}
                onChange={(event) => {
                  update({ terminal: { fontSize: Number(event.target.value) } });
                }}
                className="w-full accent-sky-600 pointer-coarse:h-8"
              />
            </div>
          </div>
          <svg
            role="img"
            aria-label="Terminal preview"
            viewBox="0 0 320 56"
            className="mt-3 w-full rounded-md border border-slate-200 dark:border-slate-800"
          >
            <rect width="320" height="56" fill={preview.background} />
            <text
              x="10"
              y="22"
              fontFamily="ui-monospace, monospace"
              fontSize={prefs.terminal.fontSize}
              fill={preview.green ?? preview.foreground}
            >
              nmsadmin@server
              <tspan fill={preview.foreground}>:~$ </tspan>
              <tspan fill={preview.blue ?? preview.foreground}>ls</tspan>
            </text>
            <text
              x="10"
              y="44"
              fontFamily="ui-monospace, monospace"
              fontSize={prefs.terminal.fontSize}
              fill={preview.foreground}
            >
              docs <tspan fill={preview.yellow ?? preview.foreground}>notes.txt</tspan>
            </text>
          </svg>
          <p className="mt-2 text-xs text-slate-500">Open terminals change right away.</p>
        </section>

        <section className={SECTION} aria-labelledby="settings-tabs">
          <h2 id="settings-tabs" className="mb-3 text-sm font-semibold">
            Tabs
          </h2>
          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              className="mt-0.5"
              checked={prefs.restoreTabs}
              onChange={(event) => {
                const restoreTabs = event.target.checked;
                update({ restoreTabs });
                if (!restoreTabs) saveLayout(null);
              }}
            />
            <span>
              Reopen my tabs after a reload or the next sign-in
              <span className="block text-xs text-slate-500">
                Connections come back as &quot;Reconnect&quot; placeholders; nothing connects until
                you click. Only tab names and ids are saved, never passwords or session data.
              </span>
            </span>
          </label>
          <Button
            className="mt-3"
            disabled={prefs.layout === null}
            onClick={() => {
              saveLayout(null);
            }}
          >
            Forget saved tabs
          </Button>
        </section>
        {isAdmin ? <ServerSettings /> : null}
      </div>
    </div>
  );
}
