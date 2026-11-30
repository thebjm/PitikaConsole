import { z } from "zod";
import { ConnectionOptionsSchemas, IdSchema, TimestampSchema } from "./domain.js";
import type { Device } from "./domain.js";

// Phase 5: the Services panel. Linux systemd units and Windows services are read and controlled
// over an SSH login of the device; Docker containers through the Docker Engine API (over the
// same SSH login, or the daemon's TLS port). Nothing here ever carries a secret.

export const ServiceKindSchema = z.enum(["systemd", "windows", "docker"]);
export type ServiceKind = z.infer<typeof ServiceKindSchema>;

export const SERVICE_KIND_LABELS: Record<ServiceKind, string> = {
  systemd: "Services (systemd)",
  windows: "Windows services",
  docker: "Docker containers",
};

export const ServiceActionSchema = z.enum(["start", "stop", "restart"]);
export type ServiceAction = z.infer<typeof ServiceActionSchema>;

// ───────────────────────────── Names ─────────────────────────────
// Names are checked against strict allowlists before they get anywhere near a command line, and
// are then passed in fixed command templates (single-quoted for the POSIX shell, a single-quoted
// PowerShell literal inside -EncodedCommand, or a URL path segment for the Docker API).

/** systemd service units, e.g. "nginx.service", "getty@tty1.service", "dev-disk-by\x2duuid.service". */
const SYSTEMD_UNIT = /^(?!-)[A-Za-z0-9:_.@\\-]{1,248}\.service$/;
/** Windows service (short) names, e.g. "Spooler", "MSSQL$SQLEXPRESS", "Some Service_1a2b". */
const WINDOWS_SERVICE = /^(?![ -])[A-Za-z0-9 _.\-$@#{}+()]{1,256}$/;
/** Docker container ids (12–64 hex) or names. */
const DOCKER_CONTAINER = /^(?:[a-f0-9]{12,64}|[A-Za-z0-9][A-Za-z0-9_.-]{0,127})$/;

export const SERVICE_NAME_PATTERNS: Record<ServiceKind, RegExp> = {
  systemd: SYSTEMD_UNIT,
  windows: WINDOWS_SERVICE,
  docker: DOCKER_CONTAINER,
};

/** True when `name` is safe to use as a unit, service or container identifier for `kind`. */
export function isValidServiceName(kind: ServiceKind, name: string): boolean {
  if (kind === "systemd" && name.endsWith("@.service")) return false; // uninstantiated template
  return SERVICE_NAME_PATTERNS[kind].test(name);
}

// ───────────────────────────── Sources ─────────────────────────────

/** One way to open the Services panel for a device (shown in the connect chooser). */
export interface ServiceSource {
  connectionId: string;
  /** null when this entry is listed only to explain why it cannot be used. */
  kind: ServiceKind | null;
  label: string;
  disabledReason: string | null;
}

type DeviceLike = Pick<Device, "osType" | "connections">;

/** The service kind an SSH connection offers, or null when its Services panel is off. */
export function sshServiceKind(
  device: Pick<Device, "osType">,
  options: Record<string, unknown>,
): ServiceKind | null {
  const parsed = ConnectionOptionsSchemas.ssh.safeParse(options);
  const mode = parsed.success ? (parsed.data.services ?? "auto") : "auto";
  if (mode === "off") return null;
  if (mode === "systemd" || mode === "windows") return mode;
  if (device.osType === "windows") return "windows";
  if (device.osType === "linux" || device.osType === "other") return "systemd";
  return null; // macOS, BSD, network gear, IoT: pick a kind explicitly on the connection
}

/**
 * Every Services entry for a device: one per SSH connection (systemd or Windows), one per Docker
 * connection, and one per WinRM connection (Windows services over WS-Management).
 */
export function serviceSources(device: DeviceLike): ServiceSource[] {
  const sources: ServiceSource[] = [];
  const sshCount = device.connections.filter((c) => c.protocol === "ssh").length;
  for (const connection of device.connections) {
    if (connection.protocol === "ssh") {
      const kind = sshServiceKind(device, connection.options);
      if (kind === null) continue;
      const suffix = sshCount > 1 ? ` · port ${String(connection.port)}` : "";
      sources.push({
        connectionId: connection.id,
        kind,
        label: `${SERVICE_KIND_LABELS[kind]}${suffix}`,
        disabledReason:
          connection.credentialId === null ? "No credential: pick one in Edit device" : null,
      });
    } else if (connection.protocol === "docker") {
      sources.push({
        connectionId: connection.id,
        kind: "docker",
        label: SERVICE_KIND_LABELS.docker,
        disabledReason: null,
      });
    } else if (connection.protocol === "winrm") {
      sources.push({
        connectionId: connection.id,
        kind: "windows",
        label: "Windows services (WinRM)",
        disabledReason:
          connection.credentialId === null ? "No credential: pick one in Edit device" : null,
      });
    }
  }
  return sources;
}

// ───────────────────────────── API shapes ─────────────────────────────

/** Normalised state, used for the coloured badge. The raw state is kept next to it. */
export const ServiceStatusSchema = z.enum(["running", "stopped", "failed", "changing", "unknown"]);
export type ServiceStatus = z.infer<typeof ServiceStatusSchema>;

export const ServiceItemSchema = z.object({
  /** What actions use: unit name, Windows service name, or container id. */
  id: z.string(),
  /** Shown in the table: unit / service name, or container name. */
  name: z.string(),
  /** Unit description, Windows display name, or container image. */
  description: z.string(),
  status: ServiceStatusSchema,
  /** Raw state: "active", "Running", "running"… */
  state: z.string(),
  /** Extra state: systemd sub-state ("running", "dead"), Docker status ("Up 2 hours"). */
  subState: z.string().nullable(),
  /** systemd unit-file state ("enabled"), Windows start type ("Automatic"); null for Docker. */
  startup: z.string().nullable(),
  /** Docker health check: "healthy", "unhealthy", "starting"; null otherwise. */
  health: z.string().nullable(),
});
export type ServiceItem = z.infer<typeof ServiceItemSchema>;

export const ServiceListResponseSchema = z.object({
  kind: ServiceKindSchema,
  connectionId: IdSchema,
  deviceId: IdSchema,
  /** e.g. "pitika-host (192.168.1.129:22)" or "docker over SSH". */
  target: z.string(),
  items: z.array(ServiceItemSchema),
  /** True when the list was cut at the server's limit. */
  truncated: z.boolean(),
  fetchedAt: TimestampSchema,
});
export type ServiceListResponse = z.infer<typeof ServiceListResponseSchema>;

export const ServiceDetailsSchema = z.object({
  kind: ServiceKindSchema,
  item: ServiceItemSchema,
  /** Selected properties (never environment variables or other secrets-prone fields). */
  properties: z.record(z.string(), z.string()),
  /** Human status text, e.g. `systemctl status` output; capped by the server. */
  statusText: z.string().nullable(),
});
export type ServiceDetails = z.infer<typeof ServiceDetailsSchema>;

/**
 * A sudo password typed in the confirm dialog. Sent once with the request (JSON body over the
 * normal CSRF-protected session, HTTPS in production), piped to `sudo -S` for that one command
 * and dropped: never stored, logged or audited. One line only, so it cannot smuggle input.
 */
export const SudoPasswordSchema = z
  .string()
  .min(1)
  .max(1024)
  .refine((value) => !/[\r\n\0]/.test(value), {
    error: "The sudo password cannot contain line breaks",
  });

/** Every action must say confirm: true; the UI asks in its own dialog first. */
export const ServiceActionRequestSchema = z.object({
  action: ServiceActionSchema,
  confirm: z.literal(true, { error: "Service actions need confirm: true" }),
  sudoPassword: SudoPasswordSchema.optional(),
});
export type ServiceActionRequest = z.infer<typeof ServiceActionRequestSchema>;

export const ServiceActionResponseSchema = z.object({
  ok: z.literal(true),
  action: ServiceActionSchema,
  /** State after the action, when the server could read it back. */
  item: ServiceItemSchema.nullable(),
});
export type ServiceActionResponse = z.infer<typeof ServiceActionResponseSchema>;

/** Body of `POST …/logs` (optional): the sudo password for journalctl, never in the WS URL. */
export const ServiceLogTicketRequestSchema = z.object({
  sudoPassword: SudoPasswordSchema.optional(),
});
export type ServiceLogTicketRequest = z.infer<typeof ServiceLogTicketRequestSchema>;

export const ServiceLogTicketResponseSchema = z.object({
  /** Single-use, short-lived token for `WS /tunnels/logs?token=`. */
  token: z.string().min(32),
  expiresAt: TimestampSchema,
});
export type ServiceLogTicketResponse = z.infer<typeof ServiceLogTicketResponseSchema>;

/** Result of a connection's Test button (WinRM): who answered, in one line. */
export const ServiceTestResponseSchema = z.object({
  ok: z.literal(true),
  /** e.g. "winpc (192.168.1.20:5986, WinRM HTTPS)". */
  target: z.string(),
  /** e.g. "WINPC · Microsoft Windows 11 Pro · PowerShell 5.1.22621.4391 · 287 services". */
  message: z.string(),
});
export type ServiceTestResponse = z.infer<typeof ServiceTestResponseSchema>;

export const ServiceErrorCodeSchema = z.enum([
  "hostkey_unknown",
  "hostkey_mismatch",
  "auth_failed",
  "connect_failed",
  "timeout",
  "vault_locked",
  "config_invalid",
  "sudo_password_required",
  "sudo_password_incorrect",
  "permission_denied",
  "not_found",
  "docker_unavailable",
  "remote_error",
  "limit_reached",
  "session_ended",
  "internal_error",
]);
export type ServiceErrorCode = z.infer<typeof ServiceErrorCodeSchema>;

/** Error codes after which the UI asks for the sudo password and lets the user try again. */
export const SUDO_PASSWORD_ERROR_CODES: readonly ServiceErrorCode[] = [
  "sudo_password_required",
  "sudo_password_incorrect",
];

/** Upper bounds the server applies to one log line and to lines per second. */
export const SERVICE_LOG_MAX_LINE_CHARS = 4000;

export const ServiceLogServerMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("status"),
    state: z.enum(["connecting", "streaming"]),
    message: z.string().optional(),
  }),
  z.object({ type: z.literal("lines"), lines: z.array(z.string()) }),
  /** Lines skipped because the stream went over the rate limit. */
  z.object({ type: z.literal("dropped"), count: z.number().int().positive() }),
  z.object({ type: z.literal("error"), code: ServiceErrorCodeSchema, message: z.string() }),
  z.object({ type: z.literal("end"), reason: z.string() }),
]);
export type ServiceLogServerMessage = z.infer<typeof ServiceLogServerMessageSchema>;

export function parseServiceLogMessage(
  raw: string,
): { ok: true; message: ServiceLogServerMessage } | { ok: false } {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { ok: false };
  }
  const result = ServiceLogServerMessageSchema.safeParse(data);
  return result.success ? { ok: true, message: result.data } : { ok: false };
}
