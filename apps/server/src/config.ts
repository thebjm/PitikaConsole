import { isIP } from "node:net";
import { join } from "node:path";
import { z } from "zod";

const LOG_LEVELS = ["fatal", "error", "warn", "info", "debug", "trace", "silent"] as const;

const booleanFromEnv = z
  .enum(["true", "false", "1", "0", ""])
  .optional()
  .transform((value) => value === "true" || value === "1");

const optionalString = z
  .string()
  .optional()
  .transform((value) => (value === undefined || value.trim() === "" ? undefined : value.trim()));

const originList = z
  .string()
  .optional()
  .transform((value, ctx) => {
    if (value === undefined || value.trim() === "") return [];
    const origins: string[] = [];
    for (const entry of value.split(",")) {
      const trimmed = entry.trim();
      if (trimmed === "") continue;
      try {
        const url = new URL(trimmed);
        if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("scheme");
        origins.push(url.origin);
      } catch {
        ctx.addIssue({ code: "custom", message: `Not a valid http(s) origin: ${trimmed}` });
        return z.NEVER;
      }
    }
    return origins;
  });

const EnvSchema = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  PITIKA_HOST: z
    .string()
    .default("127.0.0.1")
    .refine((host) => host === "localhost" || isIP(host) !== 0, {
      error: "PITIKA_HOST must be an IP address or 'localhost'",
    }),
  PITIKA_PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  PITIKA_ALLOW_NON_LOOPBACK: booleanFromEnv,
  PITIKA_LOG_LEVEL: z.enum(LOG_LEVELS).default("info"),
  PITIKA_ALLOWED_ORIGINS: originList,
  PITIKA_TRUST_PROXY: booleanFromEnv,
  PITIKA_WEB_DIST_DIR: optionalString,
  PITIKA_DATA_DIR: z.string().trim().min(1).default("./data"),
  PITIKA_DATABASE_URL: optionalString,
  PITIKA_COOKIE_SECURE: z.enum(["true", "false", "1", "0", "auto", ""]).default("auto"),
  PITIKA_SESSION_TTL_HOURS: z.coerce
    .number()
    .min(0.25)
    .max(24 * 30)
    .default(12),
  PITIKA_SESSION_IDLE_MINUTES: z.coerce
    .number()
    .min(5)
    .max(24 * 60)
    .default(120),
  PITIKA_VAULT_IDLE_MINUTES: z.coerce
    .number()
    .min(0)
    .max(24 * 60)
    .default(15),
  PITIKA_REQUIRE_MFA_FOR_ALL: booleanFromEnv,
  PITIKA_LOGIN_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).max(1000).default(10),
  PITIKA_STATUS_INTERVAL_SECONDS: z.coerce.number().int().min(0).max(3600).default(30),
  PITIKA_STATUS_TIMEOUT_MS: z.coerce.number().int().min(100).max(30_000).default(3000),
  PITIKA_SSH_MAX_SESSIONS_PER_USER: z.coerce.number().int().min(1).max(200).default(10),
  PITIKA_SSH_CONNECT_TIMEOUT_SECONDS: z.coerce.number().int().min(2).max(300).default(20),
  PITIKA_SSH_HOSTKEY_PROMPT_SECONDS: z.coerce.number().int().min(10).max(600).default(120),
  PITIKA_SFTP_MAX_UPLOAD_MB: z.coerce
    .number()
    .min(1)
    .max(100 * 1024)
    .default(200),
  PITIKA_SFTP_MAX_DOWNLOAD_MB: z.coerce
    .number()
    .min(1)
    .max(100 * 1024)
    .default(2048),
  PITIKA_GUACD_HOST: z.string().trim().min(1).max(253).default("127.0.0.1"),
  PITIKA_GUACD_PORT: z.coerce.number().int().min(1).max(65535).default(4822),
  PITIKA_GUACD_CONNECT_TIMEOUT_SECONDS: z.coerce.number().int().min(2).max(300).default(15),
  PITIKA_GUAC_MAX_SESSIONS_PER_USER: z.coerce.number().int().min(1).max(100).default(5),
  /** Folder inside the guacd container for per-session RDP drives; empty turns drives off. */
  PITIKA_GUACD_DRIVE_ROOT: z
    .string()
    .trim()
    .default("/tmp")
    .refine(
      (value) =>
        value === "" ||
        (value.startsWith("/") && !value.split("/").some((part) => part === ".." || part === ".")),
      { error: "PITIKA_GUACD_DRIVE_ROOT must be an absolute path without '.' or '..'" },
    ),
  /** The same folder as seen by this server (shared volume), so drives are removed afterwards. */
  PITIKA_GUACD_DRIVE_LOCAL_DIR: optionalString,
  PITIKA_GUAC_MAX_UPLOAD_MB: z.coerce
    .number()
    .min(1)
    .max(100 * 1024)
    .default(200),
  PITIKA_GUAC_MAX_DOWNLOAD_MB: z.coerce
    .number()
    .min(1)
    .max(100 * 1024)
    .default(2048),
  PITIKA_WEB_MAX_SESSIONS_PER_USER: z.coerce.number().int().min(1).max(200).default(10),
  PITIKA_WEB_IDLE_MINUTES: z.coerce
    .number()
    .min(1)
    .max(24 * 60)
    .default(120),
  PITIKA_WEB_CONNECT_TIMEOUT_SECONDS: z.coerce.number().int().min(2).max(300).default(10),
  PITIKA_WEB_RESPONSE_TIMEOUT_SECONDS: z.coerce.number().int().min(5).max(3600).default(60),
  PITIKA_WEB_MAX_REWRITE_MB: z.coerce.number().min(1).max(256).default(8),
  PITIKA_WEB_MAX_UPLOAD_MB: z.coerce
    .number()
    .min(1)
    .max(100 * 1024)
    .default(256),
  PITIKA_SERVICES_COMMAND_TIMEOUT_SECONDS: z.coerce.number().int().min(5).max(600).default(45),
  PITIKA_SERVICES_MAX_LOG_STREAMS_PER_USER: z.coerce.number().int().min(1).max(50).default(5),
  PITIKA_SERVICES_LOG_TAIL_LINES: z.coerce.number().int().min(0).max(5000).default(200),
  PITIKA_SERVICES_LOG_MAX_LINES_PER_SECOND: z.coerce
    .number()
    .int()
    .min(10)
    .max(10_000)
    .default(500),
  PITIKA_SERVICES_LOG_MAX_MINUTES: z.coerce
    .number()
    .min(1)
    .max(24 * 60)
    .default(120),
  /** Session recordings folder (this server). Default: <PITIKA_DATA_DIR>/recordings. */
  PITIKA_RECORDING_DIR: optionalString,
  /** One SSH recording stops growing past this (the session goes on, unrecorded). */
  PITIKA_RECORDING_MAX_MB: z.coerce.number().min(1).max(10_240).default(100),
  /** All recordings together; the oldest are removed by the cleanup job past this. */
  PITIKA_RECORDING_MAX_TOTAL_MB: z.coerce
    .number()
    .min(10)
    .max(1024 * 1024)
    .default(10_240),
  /** RDP/VNC/Telnet recordings: the shared folder as seen inside the guacd container. */
  PITIKA_GUACD_RECORDING_DIR: z
    .string()
    .trim()
    .optional()
    .refine(
      (value) =>
        value === undefined ||
        value === "" ||
        (value.startsWith("/") && !value.split("/").some((part) => part === ".." || part === ".")),
      { error: "PITIKA_GUACD_RECORDING_DIR must be an absolute path without '.' or '..'" },
    ),
  /** The same shared folder as seen by this server. Both must be set for guacd recordings. */
  PITIKA_RECORDING_LOCAL_DIR: optionalString,
  /** Samba's smbclient, used for SMB (Windows share / NAS) recording storage. */
  PITIKA_SMBCLIENT_PATH: z.string().trim().min(1).default("smbclient"),
  /** Time limit for one storage operation (upload, test, delete). */
  PITIKA_STORAGE_TIMEOUT_SECONDS: z.coerce.number().int().min(5).max(3600).default(600),
  PITIKA_DISCOVERY_MAX_HOSTS: z.coerce.number().int().min(1).max(1024).default(1024),
  PITIKA_DISCOVERY_CONCURRENCY: z.coerce.number().int().min(1).max(256).default(64),
  PITIKA_DISCOVERY_TIMEOUT_MS: z.coerce.number().int().min(100).max(10_000).default(800),
  PITIKA_DISCOVERY_RATE_PER_SECOND: z.coerce.number().int().min(10).max(5000).default(400),
});

export interface ServerConfig {
  env: "development" | "production" | "test";
  host: string;
  port: number;
  logLevel: (typeof LOG_LEVELS)[number];
  /** Extra origins allowed to open WebSockets; the request's own origin is always allowed. */
  allowedOrigins: string[];
  trustProxy: boolean;
  /** Absolute or relative path to the built web app; undefined means API only. */
  webDistDir: string | undefined;
  /** Directory for the SQLite database and the auth key file; ":memory:" for tests. */
  dataDir: string;
  /** Mark the session cookie Secure (and use the __Host- prefix). */
  cookieSecure: boolean;
  sessionTtlMs: number;
  sessionIdleMs: number;
  /** 0 disables vault auto-lock. */
  vaultIdleMs: number;
  /** TOTP for every role. Always true when the server listens beyond loopback. */
  requireMfaForAll: boolean;
  loginRateLimitPerMinute: number;
  /** 0 disables periodic device status checks. */
  statusIntervalMs: number;
  statusTimeoutMs: number;
  /** Concurrent SSH sessions one user may hold. */
  sshMaxSessionsPerUser: number;
  /** TCP connect + SSH handshake + authentication, per hop. */
  sshConnectTimeoutMs: number;
  /** How long the browser has to answer an unknown host key prompt. */
  sshHostKeyPromptMs: number;
  sftpMaxUploadBytes: number;
  sftpMaxDownloadBytes: number;
  /** guacd (Apache Guacamole proxy daemon) for RDP, VNC and Telnet. */
  guacdHost: string;
  guacdPort: number;
  guacdConnectTimeoutMs: number;
  guacMaxSessionsPerUser: number;
  /** guacd-side parent folder for RDP drive redirection; null turns drives off. */
  guacdDriveRoot: string | null;
  /** Server-side path of the same folder (shared volume) for cleanup; undefined = no cleanup. */
  guacdDriveLocalDir: string | undefined;
  guacMaxUploadBytes: number;
  guacMaxDownloadBytes: number;
  /** Web tabs (built-in reverse proxy). */
  webMaxSessionsPerUser: number;
  webIdleMs: number;
  webConnectTimeoutMs: number;
  webResponseTimeoutMs: number;
  /** HTML/CSS larger than this is passed through without URL rewriting. */
  webMaxRewriteBytes: number;
  webMaxUploadBytes: number;
  /** Services panel (Phase 5). */
  servicesCommandTimeoutMs: number;
  servicesMaxLogStreamsPerUser: number;
  servicesLogTailLines: number;
  servicesLogMaxLinesPerSecond: number;
  servicesLogMaxMs: number;
  /** Session recordings (Phase 6). null = recording unavailable (e.g. in-memory test DB). */
  recordingDir: string | null;
  recordingMaxBytes: number;
  recordingMaxTotalBytes: number;
  /** guacd-side recordings folder; null = RDP/VNC/Telnet recording unavailable. */
  guacdRecordingDir: string | null;
  /** Server-side path of the guacd recordings folder (shared volume). */
  recordingLocalDir: string | null;
  /** smbclient binary (name on PATH or full path). */
  smbclientPath: string;
  storageTimeoutMs: number;
  /** Discovery scan limits. */
  discoveryMaxHosts: number;
  discoveryConcurrency: number;
  discoveryTimeoutMs: number;
  discoveryRatePerSecond: number;
}

export class ConfigError extends Error {
  override readonly name = "ConfigError";
}

export function isLoopbackHost(host: string): boolean {
  return host === "localhost" || host === "::1" || /^127(?:\.\d{1,3}){3}$/.test(host);
}

/** Validate environment variables into a typed config. Throws ConfigError with every problem listed. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const result = EnvSchema.safeParse(env);
  if (!result.success) {
    const problems = result.error.issues
      .map((issue) => `${issue.path.join(".") || "env"}: ${issue.message}`)
      .join("; ");
    throw new ConfigError(`Invalid configuration: ${problems}`);
  }
  const parsed = result.data;

  if (!isLoopbackHost(parsed.PITIKA_HOST) && !parsed.PITIKA_ALLOW_NON_LOOPBACK) {
    throw new ConfigError(
      `Refusing to bind to ${parsed.PITIKA_HOST}: PitikaConsole binds to loopback by default. ` +
        "Set PITIKA_ALLOW_NON_LOOPBACK=true only behind HTTPS (Caddy) with login and MFA enabled.",
    );
  }

  if (parsed.PITIKA_DATABASE_URL !== undefined) {
    throw new ConfigError(
      "PITIKA_DATABASE_URL is reserved for the planned PostgreSQL option and is not supported in " +
        "this build. Leave it unset: SQLite stores its file in PITIKA_DATA_DIR.",
    );
  }

  const exposed = !isLoopbackHost(parsed.PITIKA_HOST);
  const cookieSecure =
    parsed.PITIKA_COOKIE_SECURE === "auto" || parsed.PITIKA_COOKIE_SECURE === ""
      ? parsed.NODE_ENV === "production"
      : parsed.PITIKA_COOKIE_SECURE === "true" || parsed.PITIKA_COOKIE_SECURE === "1";

  return {
    env: parsed.NODE_ENV,
    host: parsed.PITIKA_HOST,
    port: parsed.PITIKA_PORT,
    logLevel: parsed.PITIKA_LOG_LEVEL,
    allowedOrigins: parsed.PITIKA_ALLOWED_ORIGINS,
    trustProxy: parsed.PITIKA_TRUST_PROXY,
    webDistDir: parsed.PITIKA_WEB_DIST_DIR,
    dataDir: parsed.PITIKA_DATA_DIR,
    cookieSecure,
    sessionTtlMs: Math.round(parsed.PITIKA_SESSION_TTL_HOURS * 60 * 60 * 1000),
    sessionIdleMs: Math.round(parsed.PITIKA_SESSION_IDLE_MINUTES * 60 * 1000),
    vaultIdleMs: Math.round(parsed.PITIKA_VAULT_IDLE_MINUTES * 60 * 1000),
    // Beyond loopback, every account must use MFA: the spec allows LAN access only behind
    // HTTPS + login + MFA.
    requireMfaForAll: parsed.PITIKA_REQUIRE_MFA_FOR_ALL || exposed,
    loginRateLimitPerMinute: parsed.PITIKA_LOGIN_RATE_LIMIT_PER_MINUTE,
    statusIntervalMs: parsed.PITIKA_STATUS_INTERVAL_SECONDS * 1000,
    statusTimeoutMs: parsed.PITIKA_STATUS_TIMEOUT_MS,
    sshMaxSessionsPerUser: parsed.PITIKA_SSH_MAX_SESSIONS_PER_USER,
    sshConnectTimeoutMs: parsed.PITIKA_SSH_CONNECT_TIMEOUT_SECONDS * 1000,
    sshHostKeyPromptMs: parsed.PITIKA_SSH_HOSTKEY_PROMPT_SECONDS * 1000,
    sftpMaxUploadBytes: Math.round(parsed.PITIKA_SFTP_MAX_UPLOAD_MB * 1024 * 1024),
    sftpMaxDownloadBytes: Math.round(parsed.PITIKA_SFTP_MAX_DOWNLOAD_MB * 1024 * 1024),
    guacdHost: parsed.PITIKA_GUACD_HOST,
    guacdPort: parsed.PITIKA_GUACD_PORT,
    guacdConnectTimeoutMs: parsed.PITIKA_GUACD_CONNECT_TIMEOUT_SECONDS * 1000,
    guacMaxSessionsPerUser: parsed.PITIKA_GUAC_MAX_SESSIONS_PER_USER,
    guacdDriveRoot: parsed.PITIKA_GUACD_DRIVE_ROOT === "" ? null : parsed.PITIKA_GUACD_DRIVE_ROOT,
    guacdDriveLocalDir: parsed.PITIKA_GUACD_DRIVE_LOCAL_DIR,
    guacMaxUploadBytes: Math.round(parsed.PITIKA_GUAC_MAX_UPLOAD_MB * 1024 * 1024),
    guacMaxDownloadBytes: Math.round(parsed.PITIKA_GUAC_MAX_DOWNLOAD_MB * 1024 * 1024),
    webMaxSessionsPerUser: parsed.PITIKA_WEB_MAX_SESSIONS_PER_USER,
    webIdleMs: parsed.PITIKA_WEB_IDLE_MINUTES * 60_000,
    webConnectTimeoutMs: parsed.PITIKA_WEB_CONNECT_TIMEOUT_SECONDS * 1000,
    webResponseTimeoutMs: parsed.PITIKA_WEB_RESPONSE_TIMEOUT_SECONDS * 1000,
    webMaxRewriteBytes: Math.round(parsed.PITIKA_WEB_MAX_REWRITE_MB * 1024 * 1024),
    webMaxUploadBytes: Math.round(parsed.PITIKA_WEB_MAX_UPLOAD_MB * 1024 * 1024),
    servicesCommandTimeoutMs: parsed.PITIKA_SERVICES_COMMAND_TIMEOUT_SECONDS * 1000,
    servicesMaxLogStreamsPerUser: parsed.PITIKA_SERVICES_MAX_LOG_STREAMS_PER_USER,
    servicesLogTailLines: parsed.PITIKA_SERVICES_LOG_TAIL_LINES,
    servicesLogMaxLinesPerSecond: parsed.PITIKA_SERVICES_LOG_MAX_LINES_PER_SECOND,
    servicesLogMaxMs: Math.round(parsed.PITIKA_SERVICES_LOG_MAX_MINUTES * 60_000),
    recordingDir:
      parsed.PITIKA_RECORDING_DIR ??
      (parsed.PITIKA_DATA_DIR === ":memory:" ? null : join(parsed.PITIKA_DATA_DIR, "recordings")),
    recordingMaxBytes: Math.round(parsed.PITIKA_RECORDING_MAX_MB * 1024 * 1024),
    recordingMaxTotalBytes: Math.round(parsed.PITIKA_RECORDING_MAX_TOTAL_MB * 1024 * 1024),
    guacdRecordingDir:
      parsed.PITIKA_GUACD_RECORDING_DIR === undefined || parsed.PITIKA_GUACD_RECORDING_DIR === ""
        ? null
        : parsed.PITIKA_GUACD_RECORDING_DIR.replace(/\/+$/, "") || "/",
    recordingLocalDir: parsed.PITIKA_RECORDING_LOCAL_DIR ?? null,
    smbclientPath: parsed.PITIKA_SMBCLIENT_PATH,
    storageTimeoutMs: parsed.PITIKA_STORAGE_TIMEOUT_SECONDS * 1000,
    discoveryMaxHosts: parsed.PITIKA_DISCOVERY_MAX_HOSTS,
    discoveryConcurrency: parsed.PITIKA_DISCOVERY_CONCURRENCY,
    discoveryTimeoutMs: parsed.PITIKA_DISCOVERY_TIMEOUT_MS,
    discoveryRatePerSecond: parsed.PITIKA_DISCOVERY_RATE_PER_SECOND,
  };
}
