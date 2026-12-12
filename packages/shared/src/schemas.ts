import { z } from "zod";

/** Version prefix for every REST and WebSocket route. Native wrappers rely on it staying stable. */
export const API_PREFIX = "/api/v1";

export const API_ROUTES = {
  health: `${API_PREFIX}/health`,
  ws: `${API_PREFIX}/ws`,
  wsTicket: `${API_PREFIX}/ws/ticket`,
  setupStatus: `${API_PREFIX}/setup/status`,
  setup: `${API_PREFIX}/setup`,
  login: `${API_PREFIX}/auth/login`,
  mfa: `${API_PREFIX}/auth/mfa`,
  logout: `${API_PREFIX}/auth/logout`,
  me: `${API_PREFIX}/auth/me`,
  mfaEnroll: `${API_PREFIX}/auth/mfa/enroll`,
  mfaVerify: `${API_PREFIX}/auth/mfa/verify`,
  users: `${API_PREFIX}/users`,
  vaultStatus: `${API_PREFIX}/vault/status`,
  vaultUnlock: `${API_PREFIX}/vault/unlock`,
  vaultLock: `${API_PREFIX}/vault/lock`,
  groups: `${API_PREFIX}/groups`,
  devices: `${API_PREFIX}/devices`,
  deviceStatus: `${API_PREFIX}/devices/status`,
  connections: `${API_PREFIX}/connections`,
  credentials: `${API_PREFIX}/credentials`,
  audit: `${API_PREFIX}/audit`,
  export: `${API_PREFIX}/export`,
  sessions: `${API_PREFIX}/sessions`,
  sshTunnel: `${API_PREFIX}/tunnels/ssh`,
  remoteTunnel: `${API_PREFIX}/tunnels/remote`,
  remoteInfo: `${API_PREFIX}/remote/info`,
  /** PitikaEngine: status (admins), the built-in test display and its tunnel. */
  engineInfo: `${API_PREFIX}/engine`,
  engineDemo: `${API_PREFIX}/engine/demo`,
  engineSwitchExisting: `${API_PREFIX}/engine/switch-existing`,
  engineTunnel: `${API_PREFIX}/tunnels/engine`,
  sftp: `${API_PREFIX}/sftp`,
  hostKeys: `${API_PREFIX}/host-keys`,
  services: `${API_PREFIX}/services`,
  logsTunnel: `${API_PREFIX}/tunnels/logs`,
  preferences: `${API_PREFIX}/me/preferences`,
  settings: `${API_PREFIX}/settings`,
  discoveryScans: `${API_PREFIX}/discovery/scans`,
  vulnScan: `${API_PREFIX}/vulnscan`,
  importPreview: `${API_PREFIX}/import/preview`,
  importCommit: `${API_PREFIX}/import/commit`,
  recordings: `${API_PREFIX}/recordings`,
  recordingStorage: `${API_PREFIX}/recording-storage`,
  auditExport: `${API_PREFIX}/audit/export`,
  ldap: `${API_PREFIX}/settings/ldap`,
  ldapTest: `${API_PREFIX}/settings/ldap/test`,
  ldapTestUser: `${API_PREFIX}/settings/ldap/test-user`,
  tls: `${API_PREFIX}/settings/tls`,
  tlsCertificate: `${API_PREFIX}/settings/tls/certificate`,
  tlsSelfSigned: `${API_PREFIX}/settings/tls/self-signed`,
  mePassword: `${API_PREFIX}/me/password`,
  meEmail: `${API_PREFIX}/me/email`,
  meRecoveryCodes: `${API_PREFIX}/me/recovery-codes`,
  meReplaceAuthenticator: `${API_PREFIX}/me/mfa/replace`,
  /** Turn your own 2FA off, when the 2FA policy makes it optional for you. */
  meDisableMfa: `${API_PREFIX}/me/mfa/disable`,
  /** Superuser: the two-factor authentication policy (GET for admins). */
  mfaPolicy: `${API_PREFIX}/settings/mfa-policy`,
  mfaOptions: `${API_PREFIX}/auth/mfa/options`,
  /** The signed-in user's notifications (device / service down and up). */
  notifications: `${API_PREFIX}/notifications`,
  notificationsRead: `${API_PREFIX}/notifications/read`,
  /** Admin: alert e-mail settings. */
  alertSettings: `${API_PREFIX}/settings/alerts`,
  /** Ignored alerts: POST to ignore (operators+), GET list and DELETE /:id to resume (admins). */
  alertIgnores: `${API_PREFIX}/alerts/ignored`,
  mfaEmailReset: `${API_PREFIX}/auth/mfa/email-reset`,
  mfaEmailResetConfirm: `${API_PREFIX}/auth/mfa/email-reset/confirm`,
  /** Forgotten sign-in password (local accounts): ask for a link, check it, set a new password. */
  passwordReset: `${API_PREFIX}/auth/password-reset`,
  passwordResetCheck: `${API_PREFIX}/auth/password-reset/check`,
  passwordResetComplete: `${API_PREFIX}/auth/password-reset/complete`,
  vaultMasterPassword: `${API_PREFIX}/vault/master-password`,
  vaultRetireShared: `${API_PREFIX}/vault/retire-shared-password`,
  /** Create your personal vault (when you have no master password yet). */
  vaultPersonal: `${API_PREFIX}/vault/personal`,
  /** Superuser: unlock with the vault recovery key after forgetting the master password. */
  vaultRecover: `${API_PREFIX}/vault/recover`,
  /** Superuser: recovery key status (GET) or make a new one (POST). */
  vaultRecoveryKey: `${API_PREFIX}/vault/recovery-key`,
  /** Your own personal vault logins. */
  personalCredentials: `${API_PREFIX}/me/credentials`,
  /** Which personal login you use for each "personal" connection. */
  personalConnectionLogins: `${API_PREFIX}/me/connection-logins`,
  /** Service panels: give a login for an "ask"/"ad" connection (kept in memory until sign-out). */
  connectionSignIn: `${API_PREFIX}/me/connection-sign-in`,
  superuser: `${API_PREFIX}/superuser`,
  superuserTransfer: `${API_PREFIX}/superuser/transfer`,
  mail: `${API_PREFIX}/settings/mail`,
  mailTest: `${API_PREFIX}/settings/mail/test`,
  userGroups: `${API_PREFIX}/user-groups`,
  accessGrants: `${API_PREFIX}/access-grants`,
  effectiveAccess: `${API_PREFIX}/access/users`,
  /** Public: organisation name + logo URL (the sign-in screen needs them). Superuser: PUT/DELETE. */
  branding: `${API_PREFIX}/branding`,
  /** Public: the organisation logo file (add `?v=<hash>` from branding.logoUrl for caching). */
  brandingLogo: `${API_PREFIX}/branding/logo`,
  /** Public: the certificate this server presents (to install it as trusted). */
  tlsCertificateDownload: `${API_PREFIX}/tls/certificate.pem`,
} as const;

/** Web tabs: the reverse proxy lives outside the API prefix, at `/proxy/<connectionId>/<token>/`. */
export const PROXY_PREFIX = "/proxy";

/** Header carrying the per-session CSRF token on every state-changing request. */
export const CSRF_HEADER = "x-csrf-token";

/** Roles from the spec, lowest privilege last. */
export const RoleSchema = z.enum(["admin", "operator", "viewer"]);
export type Role = z.infer<typeof RoleSchema>;

const ROLE_RANK: Record<Role, number> = { viewer: 0, operator: 1, admin: 2 };

/** True when `role` grants at least the privileges of `minimum`. */
export function roleAtLeast(role: Role, minimum: Role): boolean {
  return ROLE_RANK[role] >= ROLE_RANK[minimum];
}

/** Protocols a Connection can use (spec data model). */
export const ProtocolSchema = z.enum(["ssh", "rdp", "vnc", "telnet", "web", "winrm", "docker"]);
export type Protocol = z.infer<typeof ProtocolSchema>;

export const HealthResponseSchema = z.object({
  status: z.literal("ok"),
  name: z.literal("pitikaconsole"),
  version: z.string().min(1),
  apiVersion: z.literal("v1"),
  uptimeSeconds: z.number().nonnegative(),
  time: z.iso.datetime(),
});
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

export const ApiErrorBodySchema = z.object({
  error: z.object({
    code: z.string().min(1),
    message: z.string(),
    /** Machine-readable extras for some codes (e.g. `login_required`). Never secrets. */
    details: z.record(z.string(), z.unknown()).optional(),
  }),
});
export type ApiErrorBody = z.infer<typeof ApiErrorBodySchema>;

/** Messages the browser may send on the control WebSocket. */
export const WsClientMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("ping"),
    id: z.string().min(1).max(64),
  }),
]);
export type WsClientMessage = z.infer<typeof WsClientMessageSchema>;

/** Messages the server sends on the control WebSocket. */
export const WsServerMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("hello"),
    apiVersion: z.literal("v1"),
    serverTime: z.iso.datetime(),
  }),
  z.object({
    type: z.literal("pong"),
    id: z.string(),
    serverTime: z.iso.datetime(),
  }),
  z.object({
    type: z.literal("error"),
    code: z.enum(["invalid_message", "message_too_large"]),
    message: z.string(),
  }),
  z.object({
    type: z.literal("device.status"),
    deviceId: z.uuid(),
    status: z.enum(["online", "degraded", "offline", "unknown"]),
    checkedAt: z.iso.datetime().nullable(),
    latencyMs: z.number().nonnegative().nullable(),
    services: z
      .array(
        z.object({
          connectionId: z.uuid(),
          protocol: ProtocolSchema,
          port: z.number().int().nonnegative(),
          label: z.string(),
          status: z.enum(["online", "offline", "unknown"]),
          latencyMs: z.number().nonnegative().nullable(),
          alertsIgnored: z.boolean().default(false),
        }),
      )
      .default([]),
    alertsIgnored: z.boolean().default(false),
  }),
  /** A device or service went down or came back: refresh the Notifications menu. */
  z.object({
    type: z.literal("notifications.changed"),
  }),
  z.object({
    type: z.literal("vault.state"),
    locked: z.boolean(),
  }),
  z.object({
    type: z.literal("inventory.changed"),
    entity: z.enum(["device", "group", "credential", "connection", "access"]),
  }),
]);
export type WsServerMessage = z.infer<typeof WsServerMessageSchema>;

/** Upper bound for a single control-channel message, enforced by the server. */
export const WS_MAX_MESSAGE_BYTES = 4096;

/** Parse an incoming WebSocket frame without throwing. */
export function parseWsClientMessage(
  raw: string,
): { ok: true; message: WsClientMessage } | { ok: false } {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { ok: false };
  }
  const result = WsClientMessageSchema.safeParse(data);
  return result.success ? { ok: true, message: result.data } : { ok: false };
}
