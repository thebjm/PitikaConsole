import { z } from "zod";
import { EmailSchema } from "./accounts.js";
import { IdSchema, TimestampSchema } from "./domain.js";
import type { Protocol } from "./schemas.js";

// ───────────────────────────── Service labels ─────────────────────────────

const SERVICE_NAMES: Record<Protocol, string> = {
  ssh: "SSH",
  rdp: "RDP",
  vnc: "VNC",
  telnet: "Telnet",
  web: "HTTPS",
  winrm: "WinRM",
  docker: "Docker",
};

/** Short service name for a status dot: "SSH", "RDP", "HTTP" / "HTTPS" for web, "WinRM"… */
export function serviceName(protocol: Protocol, webScheme?: "http" | "https"): string {
  if (protocol === "web") return webScheme === "http" ? "HTTP" : "HTTPS";
  return SERVICE_NAMES[protocol];
}

// ───────────────────────────── Notifications ─────────────────────────────

/** "down": stopped answering (two checks in a row); "up": answering again. */
export const NotificationKindSchema = z.enum(["down", "up"]);
export type NotificationKind = z.infer<typeof NotificationKindSchema>;

export const NotificationSchema = z.object({
  id: IdSchema,
  createdAt: TimestampSchema,
  kind: NotificationKindSchema,
  deviceId: IdSchema,
  /** The device's name when the alert was raised. */
  deviceName: z.string(),
  /** Null for a whole-device alert (every service down / back). */
  connectionId: IdSchema.nullable(),
  /** "RDP", "HTTPS"…; null for a whole-device alert. */
  serviceLabel: z.string().nullable(),
  /** One line, e.g. "testPC · RDP is down". */
  message: z.string(),
  read: z.boolean(),
  /** Alerts for this device / service are ignored right now. */
  ignored: z.boolean(),
});
export type Notification = z.infer<typeof NotificationSchema>;

export const NotificationListSchema = z.object({
  items: z.array(NotificationSchema),
  unread: z.number().int().nonnegative(),
});
export type NotificationList = z.infer<typeof NotificationListSchema>;

export const MarkNotificationsReadRequestSchema = z.union([
  z.object({ ids: z.array(IdSchema).min(1).max(500) }),
  z.object({ all: z.literal(true) }),
]);
export type MarkNotificationsReadRequest = z.infer<typeof MarkNotificationsReadRequestSchema>;

// ───────────────────────────── Ignored alerts ─────────────────────────────

/** Ignore a whole device (connectionId null) or one of its services. */
export const IgnoreAlertRequestSchema = z.object({
  deviceId: IdSchema,
  connectionId: IdSchema.nullable().default(null),
});
export type IgnoreAlertRequest = z.input<typeof IgnoreAlertRequestSchema>;

export const AlertIgnoreSchema = z.object({
  id: IdSchema,
  deviceId: IdSchema,
  deviceName: z.string(),
  connectionId: IdSchema.nullable(),
  serviceLabel: z.string().nullable(),
  ignoredBy: z.string().nullable(),
  ignoredAt: TimestampSchema,
});
export type AlertIgnore = z.infer<typeof AlertIgnoreSchema>;

export const AlertIgnoreListSchema = z.object({ items: z.array(AlertIgnoreSchema) });

// ───────────────────────────── E-mail alerts ─────────────────────────────

export const MAX_ALERT_ADDRESSES = 50;

export const AlertEmailSettingsSchema = z.object({
  /** Off by default; needs Settings → E-mail (SMTP) to be set up. */
  enabled: z.boolean().default(false),
  /** Users whose account e-mail gets the alerts. */
  userIds: z.array(IdSchema).max(MAX_ALERT_ADDRESSES).default([]),
  /** Other addresses (a team mailbox…). */
  addresses: z.array(EmailSchema).max(MAX_ALERT_ADDRESSES).default([]),
});
export type AlertEmailSettings = z.infer<typeof AlertEmailSettingsSchema>;

export const DEFAULT_ALERT_EMAIL_SETTINGS: AlertEmailSettings = {
  enabled: false,
  userIds: [],
  addresses: [],
};

export const AlertSettingsResponseSchema = z.object({
  email: AlertEmailSettingsSchema,
  /** E-mail (SMTP) is configured and switched on, so alert e-mails can actually go out. */
  mailReady: z.boolean(),
  /** Users who have an e-mail address, to pick from. */
  candidates: z.array(z.object({ id: IdSchema, username: z.string(), email: z.string() })),
  /** The addresses the next alert e-mail goes to (after removing duplicates). */
  recipients: z.array(z.string()),
});
export type AlertSettingsResponse = z.infer<typeof AlertSettingsResponseSchema>;

export const UpdateAlertSettingsRequestSchema = z.object({ email: AlertEmailSettingsSchema });
export type UpdateAlertSettingsRequest = z.input<typeof UpdateAlertSettingsRequestSchema>;
