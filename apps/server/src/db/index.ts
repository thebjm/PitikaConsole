import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { migrateLegacyWebConnections } from "./legacy-web.js";
import * as schema from "./schema.js";

/** Drizzle handle; `$client` is the underlying better-sqlite3 connection. */
export type Db = BetterSQLite3Database<typeof schema> & { $client: Database.Database };

export interface OpenDatabaseResult {
  db: Db;
  close: () => void;
}

/** Committed SQL migrations: apps/server/drizzle (same relative path from src/ and dist/). */
export const MIGRATIONS_FOLDER = fileURLToPath(new URL("../../drizzle", import.meta.url));

export const DATABASE_FILE_NAME = "pitikaconsole.db";

/**
 * Open (or create) the SQLite database and apply pending migrations.
 * `location` is a data directory, or ":memory:" for tests.
 */
export function openDatabase(location: string): OpenDatabaseResult {
  let file = ":memory:";
  if (location !== ":memory:") {
    const dir = resolve(location);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    file = resolve(dir, DATABASE_FILE_NAME);
    mkdirSync(dirname(file), { recursive: true });
  }
  const sqlite = new Database(file);
  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("foreign_keys = ON");
  sqlite.pragma("busy_timeout = 5000");
  sqlite.pragma("secure_delete = ON");
  const db = drizzle(sqlite, { schema });
  migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  migrateLegacyWebConnections(db);
  return {
    db,
    close: () => {
      sqlite.close();
    },
  };
}
