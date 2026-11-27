import { existsSync } from "node:fs";
import { resolve } from "node:path";
import Fastify from "fastify";
import type { FastifyInstance, FastifyServerOptions } from "fastify";
import helmet from "@fastify/helmet";
import fastifyStatic from "@fastify/static";
import websocket from "@fastify/websocket";
import { API_PREFIX, WS_MAX_MESSAGE_BYTES } from "@pitikaconsole/shared";
import type { ApiErrorBody } from "@pitikaconsole/shared";
import type { ServerConfig } from "./config.js";
import { loggerOptions } from "./logger.js";
import { healthRoute } from "./routes/health.js";
import { wsRoute } from "./routes/ws.js";
import { SERVER_VERSION } from "./version.js";

export interface BuildAppOptions {
  config: ServerConfig;
  /** Override the logger, e.g. a capture stream in tests. Defaults to the redacting pino logger. */
  logger?: FastifyServerOptions["logger"];
  startedAt?: number;
}

/**
 * Strict CSP for the app itself. connect-src 'self' covers same-origin ws:/wss: in current
 * browsers. frame-src is tightened further in Phase 4, when the proxied device iframes arrive.
 */
export const CONTENT_SECURITY_POLICY = {
  useDefaults: false,
  directives: {
    defaultSrc: ["'self'"],
    baseUri: ["'self'"],
    scriptSrc: ["'self'"],
    styleSrc: ["'self'"],
    imgSrc: ["'self'", "data:"],
    fontSrc: ["'self'"],
    connectSrc: ["'self'"],
    manifestSrc: ["'self'"],
    workerSrc: ["'self'"],
    frameSrc: ["'none'"],
    frameAncestors: ["'none'"],
    objectSrc: ["'none'"],
    formAction: ["'self'"],
    upgradeInsecureRequests: null,
  },
};

export async function buildApp(options: BuildAppOptions): Promise<FastifyInstance> {
  const { config } = options;
  const app = Fastify({
    logger: options.logger ?? loggerOptions(config),
    trustProxy: config.trustProxy,
    bodyLimit: 1024 * 1024,
  });

  await app.register(helmet, {
    contentSecurityPolicy: CONTENT_SECURITY_POLICY,
    crossOriginEmbedderPolicy: false,
    hsts: config.env === "production",
  });
  await app.register(websocket, { options: { maxPayload: WS_MAX_MESSAGE_BYTES } });

  app.setErrorHandler((error: { statusCode?: number; message: string }, request, reply) => {
    const status =
      error.statusCode !== undefined && error.statusCode >= 400 ? error.statusCode : 500;
    if (status >= 500) request.log.error({ err: error }, "request failed");
    const body: ApiErrorBody = {
      error: {
        code: status >= 500 ? "internal_error" : "bad_request",
        message: status >= 500 ? "Internal server error" : error.message,
      },
    };
    return reply.code(status).send(body);
  });

  await app.register(healthRoute, {
    version: SERVER_VERSION,
    startedAt: options.startedAt ?? Date.now(),
  });
  await app.register(wsRoute, { allowedOrigins: config.allowedOrigins });

  const webRoot = config.webDistDir === undefined ? undefined : resolve(config.webDistDir);
  if (webRoot !== undefined) {
    if (!existsSync(resolve(webRoot, "index.html"))) {
      throw new Error(`PITIKA_WEB_DIST_DIR has no index.html: ${webRoot}`);
    }
    await app.register(fastifyStatic, { root: webRoot, index: ["index.html"], wildcard: false });
  }

  app.setNotFoundHandler((request, reply) => {
    const path = request.url.split("?")[0] ?? "";
    // Single-page app: unknown non-API GETs get index.html so client routes survive a reload.
    if (webRoot !== undefined && request.method === "GET" && !path.startsWith(API_PREFIX)) {
      return reply.type("text/html").sendFile("index.html");
    }
    const body: ApiErrorBody = { error: { code: "not_found", message: "Not found" } };
    return reply.code(404).send(body);
  });

  return app;
}
