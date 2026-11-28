import { isIP } from "node:net";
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

  return {
    env: parsed.NODE_ENV,
    host: parsed.PITIKA_HOST,
    port: parsed.PITIKA_PORT,
    logLevel: parsed.PITIKA_LOG_LEVEL,
    allowedOrigins: parsed.PITIKA_ALLOWED_ORIGINS,
    trustProxy: parsed.PITIKA_TRUST_PROXY,
    webDistDir: parsed.PITIKA_WEB_DIST_DIR,
  };
}
