import { and, desc, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import { AlertEmailSettingsSchema, DEFAULT_ALERT_EMAIL_SETTINGS } from "@pitikaconsole/shared";
import type {
  AlertEmailSettings,
  AlertIgnore,
  AlertSettingsResponse,
  MarkNotificationsReadRequest,
  Notification,
  NotificationList,
} from "@pitikaconsole/shared";
import type { Db } from "../db/index.js";
import {
  alertIgnores,
  appSettings,
  devices,
  notificationReads,
  notifications,
  users,
} from "../db/schema.js";
import type { NotificationRow } from "../db/schema.js";
import { badRequest, notFound } from "../lib/errors.js";
import { nowIso, uuidv7 } from "../lib/ids.js";
import type { MailService } from "../mail/service.js";
import type { AlertEvent, MonitorTarget } from "../status/monitor.js";
import { alertMessage } from "../status/monitor.js";

const SETTINGS_KEY = "alerts";
/** Notifications are kept for 30 days, at most this many. */
export const NOTIFICATION_KEEP = 1000;
export const NOTIFICATION_KEEP_MS = 30 * 24 * 60 * 60_000;
/** The menu shows the newest ones. */
export const NOTIFICATION_PAGE = 50;

export interface AlertViewer {
  id: string;
}

export interface AlertServiceOptions {
  db: Db;
  mail: MailService;
  /** Devices and their services (labels for the ignored list). */
  targets: () => MonitorTarget[];
  /** Whether a user may see a device (device access by user / group). */
  canSee: (userId: string, deviceId: string) => boolean;
  /** Tell signed-in users whose devices are affected to refresh their Notifications menu. */
  notify: (deviceIds: string[]) => void;
  /** Mail failures (logged, never thrown at the monitor). */
  onMailError?: (error: unknown, recipient: string) => void;
  now?: () => number;
}

/**
 * Device / service down and up alerts: the Notifications menu (always on), "Ignore", and optional
 * e-mails to the recipients an admin picked. One e-mail per check covers every change in it.
 */
export class AlertService {
  private readonly now: () => number;
  private ignoreCache: { device: Set<string>; service: Set<string> } | null = null;
  private mailQueue: Promise<void> = Promise.resolve();

  constructor(private readonly options: AlertServiceOptions) {
    this.now = options.now ?? Date.now;
  }

  // ───────────── Ignored alerts ─────────────

  private ignores(): { device: Set<string>; service: Set<string> } {
    if (this.ignoreCache === null) {
      const rows = this.options.db.select().from(alertIgnores).all();
      this.ignoreCache = {
        device: new Set(rows.filter((r) => r.connectionId === null).map((r) => r.deviceId)),
        service: new Set(rows.flatMap((r) => (r.connectionId === null ? [] : [r.connectionId]))),
      };
    }
    return this.ignoreCache;
  }

  /** The device itself is ignored (connectionId null), or that one service is. */
  isIgnored(deviceId: string, connectionId: string | null): boolean {
    const ignores = this.ignores();
    return connectionId === null ? ignores.device.has(deviceId) : ignores.service.has(connectionId);
  }

  /** No alert for it: the device or (for a service alert) the service is ignored. */
  private suppressed(deviceId: string, connectionId: string | null): boolean {
    return (
      this.isIgnored(deviceId, null) ||
      (connectionId !== null && this.isIgnored(deviceId, connectionId))
    );
  }

  ignore(
    actor: { id: string; username: string },
    deviceId: string,
    connectionId: string | null,
  ): { ignore: AlertIgnore; created: boolean } {
    const target = this.options.targets().find((t) => t.deviceId === deviceId);
    if (target === undefined) throw notFound("Device not found");
    if (connectionId !== null && !target.services.some((s) => s.connectionId === connectionId)) {
      throw badRequest("That service does not belong to this device", "validation_failed");
    }
    const existing = this.options.db
      .select()
      .from(alertIgnores)
      .where(
        and(
          eq(alertIgnores.deviceId, deviceId),
          connectionId === null
            ? isNull(alertIgnores.connectionId)
            : eq(alertIgnores.connectionId, connectionId),
        ),
      )
      .get();
    if (existing !== undefined) {
      const found = this.listIgnores().find((i) => i.id === existing.id);
      if (found !== undefined) return { ignore: found, created: false };
    }
    const id = uuidv7(this.now());
    this.options.db
      .insert(alertIgnores)
      .values({
        id,
        deviceId,
        connectionId,
        ignoredBy: actor.id,
        ignoredByName: actor.username,
        ignoredAt: nowIso(this.now()),
      })
      .run();
    this.ignoreCache = null;
    const created = this.listIgnores().find((i) => i.id === id);
    if (created === undefined) throw notFound("Ignored alert not found");
    return { ignore: created, created: true };
  }

  listIgnores(): AlertIgnore[] {
    const rows = this.options.db
      .select({
        id: alertIgnores.id,
        deviceId: alertIgnores.deviceId,
        deviceName: devices.name,
        connectionId: alertIgnores.connectionId,
        ignoredBy: alertIgnores.ignoredByName,
        ignoredAt: alertIgnores.ignoredAt,
      })
      .from(alertIgnores)
      .innerJoin(devices, eq(devices.id, alertIgnores.deviceId))
      .orderBy(desc(alertIgnores.ignoredAt))
      .all();
    const labels = new Map(
      this.options
        .targets()
        .flatMap((t) => t.services.map((s) => [s.connectionId, s.label] as const)),
    );
    return rows.map((row) => ({
      ...row,
      serviceLabel: row.connectionId === null ? null : (labels.get(row.connectionId) ?? null),
    }));
  }

  /** Admins: alerts for it start again. Returns what was resumed. */
  resume(id: string): AlertIgnore {
    const found = this.listIgnores().find((i) => i.id === id);
    if (found === undefined) throw notFound("Ignored alert not found");
    this.options.db.delete(alertIgnores).where(eq(alertIgnores.id, id)).run();
    this.ignoreCache = null;
    return found;
  }

  // ───────────── Notifications ─────────────

  /** Record one check's confirmed changes, refresh the menus and send the e-mail. */
  handle(events: AlertEvent[]): Notification[] {
    const kept = events.filter((e) => !this.suppressed(e.deviceId, e.connectionId));
    if (kept.length === 0) return [];
    const createdAt = nowIso(this.now());
    const rows: NotificationRow[] = kept.map((event) => ({
      id: uuidv7(this.now()),
      createdAt,
      kind: event.kind,
      deviceId: event.deviceId,
      deviceName: event.deviceName,
      connectionId: event.connectionId,
      serviceLabel: event.serviceLabel,
      message: alertMessage(event),
    }));
    this.options.db.transaction((tx) => {
      for (const row of rows) tx.insert(notifications).values(row).run();
    });
    this.prune();
    this.options.notify([...new Set(rows.map((r) => r.deviceId))]);
    this.queueMail(rows);
    return rows.map((row) => this.toNotification(row, false));
  }

  private prune(): void {
    const cutoff = nowIso(this.now() - NOTIFICATION_KEEP_MS);
    this.options.db.delete(notifications).where(lt(notifications.createdAt, cutoff)).run();
    this.options.db.run(
      sql`DELETE FROM notifications WHERE id NOT IN (SELECT id FROM notifications ORDER BY created_at DESC, id DESC LIMIT ${NOTIFICATION_KEEP})`,
    );
  }

  private toNotification(row: NotificationRow, read: boolean): Notification {
    return {
      id: row.id,
      createdAt: row.createdAt,
      kind: row.kind,
      deviceId: row.deviceId,
      deviceName: row.deviceName,
      connectionId: row.connectionId,
      serviceLabel: row.serviceLabel,
      message: row.message,
      read,
      ignored: this.suppressed(row.deviceId, row.connectionId),
    };
  }

  /** Every notification this user may see (newest first), with their read marks. */
  private visible(viewer: AlertViewer): { row: NotificationRow; read: boolean }[] {
    const rows = this.options.db
      .select()
      .from(notifications)
      .orderBy(desc(notifications.createdAt), desc(notifications.id))
      .all();
    const read = new Set(
      this.options.db
        .select({ id: notificationReads.notificationId })
        .from(notificationReads)
        .where(eq(notificationReads.userId, viewer.id))
        .all()
        .map((r) => r.id),
    );
    const allowed = new Map<string, boolean>();
    const mayShow = (deviceId: string): boolean => {
      let ok = allowed.get(deviceId);
      if (ok === undefined) {
        ok = this.options.canSee(viewer.id, deviceId);
        allowed.set(deviceId, ok);
      }
      return ok;
    };
    return rows
      .filter((row) => mayShow(row.deviceId))
      .map((row) => ({ row, read: read.has(row.id) }));
  }

  list(viewer: AlertViewer): NotificationList {
    const all = this.visible(viewer);
    return {
      items: all.slice(0, NOTIFICATION_PAGE).map(({ row, read }) => this.toNotification(row, read)),
      unread: all.filter((n) => !n.read).length,
    };
  }

  markRead(viewer: AlertViewer, body: MarkNotificationsReadRequest): NotificationList {
    const visible = this.visible(viewer).filter((n) => !n.read);
    const wanted = "all" in body ? null : new Set(body.ids);
    const ids = visible.map((n) => n.row.id).filter((id) => wanted === null || wanted.has(id));
    if (ids.length > 0) {
      this.options.db.transaction((tx) => {
        for (const notificationId of ids) {
          tx.insert(notificationReads)
            .values({ userId: viewer.id, notificationId })
            .onConflictDoNothing()
            .run();
        }
      });
    }
    return this.list(viewer);
  }

  // ───────────── E-mail ─────────────

  emailSettings(): AlertEmailSettings {
    const row = this.options.db
      .select()
      .from(appSettings)
      .where(eq(appSettings.key, SETTINGS_KEY))
      .get();
    const parsed = AlertEmailSettingsSchema.safeParse(
      (row?.value as { email?: unknown } | undefined)?.email ?? {},
    );
    return parsed.success ? parsed.data : { ...DEFAULT_ALERT_EMAIL_SETTINGS };
  }

  /** Save; unknown or removed users are dropped. Returns the keys that changed. */
  updateEmailSettings(next: AlertEmailSettings, userId: string | null): string[] {
    const known = new Set(
      next.userIds.length === 0
        ? []
        : this.options.db
            .select({ id: users.id })
            .from(users)
            .where(inArray(users.id, next.userIds))
            .all()
            .map((u) => u.id),
    );
    const seen = new Set<string>();
    const clean: AlertEmailSettings = {
      enabled: next.enabled,
      userIds: [...new Set(next.userIds)].filter((id) => known.has(id)),
      addresses: next.addresses.filter((a) => {
        const lower = a.toLowerCase();
        if (seen.has(lower)) return false;
        seen.add(lower);
        return true;
      }),
    };
    const before = this.emailSettings();
    const changed = (Object.keys(clean) as (keyof AlertEmailSettings)[]).filter(
      (k) => JSON.stringify(before[k]) !== JSON.stringify(clean[k]),
    );
    const value = { email: clean };
    const updatedAt = nowIso(this.now());
    this.options.db
      .insert(appSettings)
      .values({ key: SETTINGS_KEY, value, updatedAt, updatedBy: userId })
      .onConflictDoUpdate({ target: appSettings.key, set: { value, updatedAt, updatedBy: userId } })
      .run();
    return changed;
  }

  /** The addresses an alert e-mail goes to now (enabled users with an address, plus extras). */
  recipients(settings = this.emailSettings()): string[] {
    const fromUsers =
      settings.userIds.length === 0
        ? []
        : this.options.db
            .select({ email: users.email, disabled: users.disabled })
            .from(users)
            .where(inArray(users.id, settings.userIds))
            .all()
            .filter((u) => !u.disabled && u.email !== null && u.email !== "")
            .map((u) => u.email as string);
    const seen = new Set<string>();
    return [...fromUsers, ...settings.addresses].filter((address) => {
      const lower = address.toLowerCase();
      if (seen.has(lower)) return false;
      seen.add(lower);
      return true;
    });
  }

  settingsResponse(): AlertSettingsResponse {
    const email = this.emailSettings();
    const candidates = this.options.db
      .select({
        id: users.id,
        username: users.username,
        email: users.email,
        disabled: users.disabled,
      })
      .from(users)
      .all()
      .filter((u) => !u.disabled && u.email !== null && u.email !== "")
      .map((u) => ({ id: u.id, username: u.username, email: u.email as string }))
      .sort((a, b) => a.username.localeCompare(b.username));
    return {
      email,
      mailReady: this.options.mail.ready(),
      candidates,
      recipients: this.recipients(email),
    };
  }

  /** Resolves when the e-mails queued so far are sent (tests). */
  flushMail(): Promise<void> {
    return this.mailQueue;
  }

  private queueMail(rows: NotificationRow[]): void {
    const settings = this.emailSettings();
    if (!settings.enabled || !this.options.mail.ready()) return;
    const recipients = this.recipients(settings);
    if (recipients.length === 0) return;
    const { subject, text } = alertEmail(rows, this.now());
    this.mailQueue = this.mailQueue.then(async () => {
      for (const to of recipients) {
        try {
          await this.options.mail.send(to, subject, text);
        } catch (error) {
          this.options.onMailError?.(error, to);
        }
      }
    });
  }
}

function formatTime(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** One e-mail for one check: the subject names the first change, the body lists them all. */
export function alertEmail(
  rows: Pick<NotificationRow, "kind" | "message">[],
  now: number,
): { subject: string; text: string } {
  const first = rows[0]?.message ?? "Status alert";
  const subject =
    rows.length === 1
      ? `[PitikaConsole] ${first}`
      : `[PitikaConsole] ${String(rows.length)} alerts: ${first} and ${String(rows.length - 1)} more`;
  const lines = rows.map((row) => `${row.kind === "down" ? "DOWN" : "UP  "}  ${row.message}`);
  const text = [
    `PitikaConsole status alerts, ${formatTime(now)}`,
    "",
    ...lines,
    "",
    "Open PitikaConsole and use the bell (Notifications) for details.",
    'To stop alerts for a device or service, choose "Ignore" there; an admin can resume it',
    "under Alerts. Admins choose who receives these e-mails, or turn them off, under Alerts.",
  ].join("\n");
  return { subject, text };
}
