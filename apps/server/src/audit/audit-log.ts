import { and, desc, eq, gte, lt, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { AuditEntry, AuditPage, AuditResult } from "@pitikaconsole/shared";
import type { Db } from "../db/index.js";
import { auditLog } from "../db/schema.js";
import type { AuditRow } from "../db/schema.js";
import { nowIso, uuidv7 } from "../lib/ids.js";

export interface AuditEvent {
  action: string;
  result: AuditResult;
  userId?: string | null;
  username?: string | null;
  deviceId?: string | null;
  protocol?: string | null;
  /** What was acted on, e.g. "credential:<id>" or "user:<id>". */
  target?: string | null;
  /** Small non-secret context such as changed field names. Never put secret values here. */
  detail?: Record<string, unknown> | null;
  clientIp?: string | null;
}

export interface AuditFilter {
  limit: number;
  cursor?: string | undefined;
  user?: string | undefined;
  device?: string | undefined;
  action?: string | undefined;
  result?: AuditResult | undefined;
  /** Inclusive lower bound, ISO timestamp. */
  from?: string | undefined;
  /** Exclusive upper bound, ISO timestamp. */
  to?: string | undefined;
}

function toEntry(row: AuditRow): AuditEntry {
  return {
    id: row.id,
    ts: row.ts,
    userId: row.userId,
    username: row.username,
    deviceId: row.deviceId,
    protocol: row.protocol,
    action: row.action,
    result: row.result,
    target: row.target,
    detail: row.detail ?? null,
    clientIp: row.clientIp,
  };
}

/** Append-only audit log. There is intentionally no update or delete method. */
export class AuditLog {
  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
  ) {}

  record(event: AuditEvent): void {
    const now = this.now();
    this.db
      .insert(auditLog)
      .values({
        id: uuidv7(now),
        ts: nowIso(now),
        userId: event.userId ?? null,
        username: event.username ?? null,
        deviceId: event.deviceId ?? null,
        protocol: event.protocol ?? null,
        action: event.action,
        result: event.result,
        target: event.target ?? null,
        detail: event.detail ?? null,
        clientIp: event.clientIp ?? null,
      })
      .run();
  }

  private conditions(filter: Omit<AuditFilter, "limit">): SQL[] {
    const conditions: SQL[] = [];
    if (filter.cursor !== undefined) conditions.push(lt(auditLog.id, filter.cursor));
    if (filter.user !== undefined) conditions.push(eq(auditLog.userId, filter.user));
    if (filter.device !== undefined) conditions.push(eq(auditLog.deviceId, filter.device));
    if (filter.action !== undefined) {
      // "service.*" (trailing *) matches a prefix; anything else is an exact match.
      if (filter.action.endsWith("*")) {
        const prefix = filter.action.slice(0, -1).replace(/[!%_]/g, (c) => `!${c}`);
        conditions.push(sql`${auditLog.action} LIKE ${`${prefix}%`} ESCAPE '!'`);
      } else {
        conditions.push(eq(auditLog.action, filter.action));
      }
    }
    if (filter.result !== undefined) conditions.push(eq(auditLog.result, filter.result));
    // ts is stored as ISO 8601 UTC ("…Z"), so string comparison is time order. Normalise the
    // bounds the same way so "+05:30" inputs compare correctly.
    if (filter.from !== undefined) {
      conditions.push(gte(auditLog.ts, new Date(filter.from).toISOString()));
    }
    if (filter.to !== undefined) {
      conditions.push(lt(auditLog.ts, new Date(filter.to).toISOString()));
    }
    return conditions;
  }

  /** How many entries match (for export headers and the "capped" notice). */
  count(filter: Omit<AuditFilter, "limit" | "cursor">): number {
    const conditions = this.conditions(filter);
    return (
      this.db
        .select({ count: sql<number>`count(*)` })
        .from(auditLog)
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .get()?.count ?? 0
    );
  }

  /**
   * Every matching entry, newest first, read in pages so an export never loads the whole log at
   * once. Stops after `max` entries.
   */
  *iterate(
    filter: Omit<AuditFilter, "limit" | "cursor">,
    max: number,
    pageSize = 1000,
  ): Generator<AuditEntry> {
    let cursor: string | undefined;
    let sent = 0;
    while (sent < max) {
      const page = this.list({ ...filter, cursor, limit: Math.min(pageSize, max - sent) });
      for (const entry of page.items) yield entry;
      sent += page.items.length;
      if (page.nextCursor === null) return;
      cursor = page.nextCursor;
    }
  }

  /** Newest first. IDs are UUID v7, so ordering by id is ordering by time. */
  list(filter: AuditFilter): AuditPage {
    const conditions = this.conditions(filter);
    const rows = this.db
      .select()
      .from(auditLog)
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(desc(auditLog.id))
      .limit(filter.limit + 1)
      .all();
    const page = rows.slice(0, filter.limit);
    const last = page.at(-1);
    return {
      items: page.map(toEntry),
      nextCursor: rows.length > filter.limit && last !== undefined ? last.id : null,
    };
  }
}
