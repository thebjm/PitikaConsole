import { eq } from "drizzle-orm";
import { normalizeWebConnection } from "@pitikaconsole/shared";
import type { Db } from "./index.js";
import { connections } from "./schema.js";

/**
 * One-time, idempotent data fix run at start-up: web connections saved before the
 * scheme / host / port / start-page split kept everything in one `url` option and often had a
 * port field that did not match it (the URL won). Rewrite them to the current format so the
 * port field, status checks and the edit form all agree. Returns how many rows changed.
 *
 * Done in code rather than SQL because splitting a URL needs a real URL parser; the proxy also
 * reads the old format leniently, so a row this misses still opens.
 */
export function migrateLegacyWebConnections(db: Db): number {
  const rows = db
    .select({ id: connections.id, port: connections.port, options: connections.optionsJson })
    .from(connections)
    .where(eq(connections.protocol, "web"))
    .all();
  let changed = 0;
  for (const row of rows) {
    if (typeof row.options.url !== "string") continue;
    const normalized = normalizeWebConnection(row.options, row.port);
    if (normalized.options === row.options) continue;
    db.update(connections)
      .set({ optionsJson: normalized.options, port: normalized.port ?? row.port })
      .where(eq(connections.id, row.id))
      .run();
    changed += 1;
  }
  return changed;
}
