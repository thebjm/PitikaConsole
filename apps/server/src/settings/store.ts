import { eq } from "drizzle-orm";
import { normalizeAppSettings } from "@pitikaconsole/shared";
import type { AppSettings, UpdateAppSettingsRequest } from "@pitikaconsole/shared";
import type { Db } from "../db/index.js";
import { appSettings } from "../db/schema.js";
import { nowIso } from "../lib/ids.js";

const KEY = "app";

/** Server-wide settings (one JSON row). Reads are cheap and always normalized over defaults. */
export class SettingsStore {
  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
  ) {}

  get(): AppSettings {
    const row = this.db.select().from(appSettings).where(eq(appSettings.key, KEY)).get();
    return normalizeAppSettings(row?.value ?? null);
  }

  /** Apply a partial update; returns the new settings and the dotted names that changed. */
  update(
    patch: UpdateAppSettingsRequest,
    userId: string | null,
  ): { settings: AppSettings; changed: string[] } {
    const current = this.get();
    const next: AppSettings = normalizeAppSettings({
      recordings: { ...current.recordings, ...patch.recordings },
      discovery: { ...current.discovery, ...patch.discovery },
      security: { ...current.security, ...patch.security },
      engine: { ...current.engine, ...patch.engine },
    });
    const changed: string[] = [];
    for (const section of ["recordings", "discovery", "security", "engine"] as const) {
      for (const [key, value] of Object.entries(next[section])) {
        const before = (current[section] as Record<string, unknown>)[key];
        if (JSON.stringify(before) !== JSON.stringify(value)) {
          changed.push(`${section}.${key}`);
        }
      }
    }
    const updatedAt = nowIso(this.now());
    this.db
      .insert(appSettings)
      .values({ key: KEY, value: next, updatedAt, updatedBy: userId })
      .onConflictDoUpdate({
        target: appSettings.key,
        set: { value: next, updatedAt, updatedBy: userId },
      })
      .run();
    return { settings: next, changed };
  }
}
