import type { FastifyServerOptions } from "fastify";
import type { ServerConfig } from "./config.js";

/**
 * Paths pino replaces with "[REDACTED]". Covers request headers that carry sessions or
 * credentials and any object field named like a secret, at the top level and one level deep.
 */
export const REDACT_PATHS = [
  "req.headers.authorization",
  "req.headers.cookie",
  "req.headers['proxy-authorization']",
  "req.headers['x-api-key']",
  "res.headers['set-cookie']",
  ...[
    "password",
    "passphrase",
    "secret",
    "token",
    "masterPassword",
    "privateKey",
    "totpSecret",
    "apiKey",
  ].flatMap((key) => [key, `*.${key}`]),
];

export function loggerOptions(
  config: Pick<ServerConfig, "logLevel">,
): Exclude<FastifyServerOptions["logger"], boolean | undefined> {
  return {
    level: config.logLevel,
    redact: { paths: REDACT_PATHS, censor: "[REDACTED]" },
    serializers: {
      req(request: { method: string; url: string; id: string; ip?: string }) {
        // Strip query strings: single-use WebSocket tokens will travel there from Phase 2.
        const path = request.url.split("?")[0] ?? request.url;
        return { id: request.id, method: request.method, url: path, ip: request.ip };
      },
    },
  };
}
