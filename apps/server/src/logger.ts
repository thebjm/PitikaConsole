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
    "sudoPassword",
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
        let path = request.url.split("?")[0] ?? request.url;
        // Web tabs carry a per-tab capability token in the path: /proxy/<connection>/<token>/...
        // Keep the connection id, drop the token and the device path (it can hold secrets too).
        const proxy = /^\/proxy\/([^/]+)/.exec(path);
        if (proxy) path = `/proxy/${proxy[1] ?? ""}/***`;
        return { id: request.id, method: request.method, url: path, ip: request.ip };
      },
    },
  };
}
