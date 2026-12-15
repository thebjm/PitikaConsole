import { z } from "zod";

/**
 * Per-user UI preferences (Phase 6): theme, accent, terminal look, recent command-palette
 * items and the saved tab layout. Stored server-side per user so they follow the user between
 * browsers. Nothing in here is secret: no tokens, no passwords, no session ids are allowed in
 * the layout (the web app strips session-bound panels before saving, see tabRestore.ts).
 */

export const THEME_MODES = ["system", "dark", "light"] as const;
export const ThemeModeSchema = z.enum(THEME_MODES);
export type ThemeMode = z.infer<typeof ThemeModeSchema>;

/** Accent presets. "pitika" matches the logo: navy surfaces, neon cyan accent, pitika yellow. */
export const ACCENTS = ["sky", "pitika", "emerald", "violet", "amber", "teal"] as const;
export const AccentSchema = z.enum(ACCENTS);
export type Accent = z.infer<typeof AccentSchema>;

export const TERMINAL_THEMES = [
  "follow-app",
  "pitika",
  "classic-dark",
  "classic-light",
  "solarized-dark",
  "solarized-light",
] as const;
export const TerminalThemeSchema = z.enum(TERMINAL_THEMES);
export type TerminalTheme = z.infer<typeof TerminalThemeSchema>;

export const TERMINAL_FONT_SIZE = { min: 10, max: 24, default: 14 } as const;

const FontSizeSchema = z.number().int().min(TERMINAL_FONT_SIZE.min).max(TERMINAL_FONT_SIZE.max);

export const TerminalPreferencesSchema = z.object({
  theme: TerminalThemeSchema.default("follow-app"),
  fontSize: FontSizeSchema.default(TERMINAL_FONT_SIZE.default),
});
export type TerminalPreferences = z.infer<typeof TerminalPreferencesSchema>;

/**
 * Devices sidebar width in CSS pixels (desktop/tablet). The web app also caps it at half the
 * window; `null` in preferences means "use the default".
 */
export const SIDEBAR_WIDTH = { min: 200, max: 560, default: 256 } as const;

const SidebarWidthSchema = z.number().int().min(SIDEBAR_WIDTH.min).max(SIDEBAR_WIDTH.max);

/**
 * What the devices sidebar lists: every device ("devices"), or only the connections of one
 * protocol (one row per connection, one click opens it).
 */
export const SIDEBAR_VIEWS = ["devices", "web", "rdp", "vnc", "ssh", "telnet", "docker"] as const;
export const SidebarViewSchema = z.enum(SIDEBAR_VIEWS);
export type SidebarView = z.infer<typeof SidebarViewSchema>;

/** Collapsed sidebar groups are remembered by id; older ids are dropped past this many. */
export const MAX_COLLAPSED_GROUPS = 500;
const CollapsedGroupsSchema = z.array(z.string().min(1).max(100)).max(MAX_COLLAPSED_GROUPS);

/** Upper bound for the serialized tab layout (dockview JSON after sanitizing). */
export const MAX_LAYOUT_BYTES = 48 * 1024;
/** Upper bound for the whole preferences document on the wire. */
export const MAX_PREFERENCES_BYTES = 64 * 1024;
export const MAX_RECENT_ITEMS = 10;

/**
 * Saved tab layout: dockview's own JSON (opaque to the server, size-capped) plus a version so a
 * future dockview upgrade can drop layouts it no longer understands.
 */
export const SavedLayoutSchema = z.object({
  version: z.literal(1),
  savedAt: z.string().max(40),
  dockview: z.record(z.string(), z.unknown()),
});
export type SavedLayout = z.infer<typeof SavedLayoutSchema>;

export const UserPreferencesSchema = z.object({
  theme: ThemeModeSchema.default("system"),
  accent: AccentSchema.default("sky"),
  terminal: TerminalPreferencesSchema.default({
    theme: "follow-app",
    fontSize: TERMINAL_FONT_SIZE.default,
  }),
  /** Restore open tabs after a reload or the next sign-in. */
  restoreTabs: z.boolean().default(true),
  /** Devices sidebar width; null = default. */
  sidebarWidth: SidebarWidthSchema.nullable().default(null),
  /** Which list the sidebar shows (icon strip on the left). */
  sidebarView: SidebarViewSchema.default("devices"),
  /** Pinned: the panel is docked next to the tabs. Unpinned: it slides over them and hides. */
  sidebarPinned: z.boolean().default(true),
  /** Ids of the sidebar groups the user collapsed. */
  collapsedGroups: CollapsedGroupsSchema.default([]),
  /** Command palette ids, most recent first. */
  recent: z.array(z.string().min(1).max(200)).max(MAX_RECENT_ITEMS).default([]),
  layout: SavedLayoutSchema.nullable().default(null),
});
export type UserPreferences = z.infer<typeof UserPreferencesSchema>;

export const DEFAULT_PREFERENCES: UserPreferences = UserPreferencesSchema.parse({});

/** PUT body: any subset; the server merges it over the stored document (one level deep). */
export const UpdatePreferencesRequestSchema = z
  .object({
    theme: ThemeModeSchema.optional(),
    accent: AccentSchema.optional(),
    // No defaults here: an update must only touch the fields it names.
    terminal: z
      .object({ theme: TerminalThemeSchema.optional(), fontSize: FontSizeSchema.optional() })
      .strict()
      .optional(),
    restoreTabs: z.boolean().optional(),
    sidebarWidth: SidebarWidthSchema.nullable().optional(),
    sidebarView: SidebarViewSchema.optional(),
    sidebarPinned: z.boolean().optional(),
    collapsedGroups: CollapsedGroupsSchema.optional(),
    recent: z.array(z.string().min(1).max(200)).max(MAX_RECENT_ITEMS).optional(),
    layout: SavedLayoutSchema.nullable().optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.layout && JSON.stringify(value.layout).length > MAX_LAYOUT_BYTES) {
      ctx.addIssue({
        code: "custom",
        path: ["layout"],
        message: `Saved layout is larger than ${String(MAX_LAYOUT_BYTES)} bytes`,
      });
    }
  });
export type UpdatePreferencesRequest = z.infer<typeof UpdatePreferencesRequestSchema>;

/**
 * Read stored preferences leniently: unknown keys are dropped and any invalid field falls back
 * to its default, so a bad or old document never blocks the UI.
 */
export function normalizePreferences(raw: unknown): UserPreferences {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return DEFAULT_PREFERENCES;
  const source = raw as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  const shape = UserPreferencesSchema.shape;
  for (const key of Object.keys(shape) as (keyof typeof shape)[]) {
    const parsed = shape[key].safeParse(source[key]);
    result[key] = parsed.success ? parsed.data : DEFAULT_PREFERENCES[key];
  }
  return result as UserPreferences;
}

/** Apply a validated update to stored preferences. */
export function mergePreferences(
  current: UserPreferences,
  update: UpdatePreferencesRequest,
): UserPreferences {
  return normalizePreferences({
    ...current,
    ...Object.fromEntries(Object.entries(update).filter(([, v]) => v !== undefined)),
    terminal: { ...current.terminal, ...(update.terminal ?? {}) },
  });
}
