import type { FastifyPluginCallback, FastifyRequest } from "fastify";
import { API_ROUTES, WS_MAX_MESSAGE_BYTES, parseWsClientMessage } from "@pitikaconsole/shared";
import type { WsServerMessage } from "@pitikaconsole/shared";

export interface WsRouteOptions {
  /** Extra origins allowed besides the request's own host. */
  allowedOrigins: string[];
}

/**
 * A browser always sends Origin on a WebSocket handshake. Accept it only when it matches the
 * host the request was addressed to, or an explicitly configured origin. This blocks
 * cross-site WebSocket hijacking. Non-browser clients without Origin are accepted: this
 * control channel exposes nothing but ping/pong in Phase 0, and every tunnel added later
 * requires an authenticated single-use token on top of this check.
 */
export function isOriginAllowed(request: FastifyRequest, allowedOrigins: string[]): boolean {
  const origin = request.headers.origin;
  if (origin === undefined) return true;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (allowedOrigins.includes(parsed.origin)) return true;
  const host = request.headers.host;
  return host !== undefined && parsed.host === host;
}

export const wsRoute: FastifyPluginCallback<WsRouteOptions> = (app, options, done) => {
  app.get(
    API_ROUTES.ws,
    {
      websocket: true,
      preValidation: (request, reply, next) => {
        if (!isOriginAllowed(request, options.allowedOrigins)) {
          void reply
            .code(403)
            .send({ error: { code: "origin_not_allowed", message: "Origin not allowed" } });
          return;
        }
        next();
      },
    },
    (socket) => {
      const send = (message: WsServerMessage): void => {
        socket.send(JSON.stringify(message));
      };

      send({ type: "hello", apiVersion: "v1", serverTime: new Date().toISOString() });

      socket.on("message", (data, isBinary) => {
        const size = Array.isArray(data)
          ? data.reduce((total, chunk) => total + chunk.byteLength, 0)
          : data.byteLength;
        if (size > WS_MAX_MESSAGE_BYTES) {
          send({ type: "error", code: "message_too_large", message: "Message too large" });
          socket.close(1009, "message too large");
          return;
        }
        const text = isBinary
          ? null
          : Array.isArray(data)
            ? Buffer.concat(data).toString("utf8")
            : Buffer.from(data as ArrayBuffer).toString("utf8");
        const parsed = text === null ? { ok: false as const } : parseWsClientMessage(text);
        if (!parsed.ok) {
          send({ type: "error", code: "invalid_message", message: "Invalid message" });
          return;
        }
        // "ping" is the only client message in Phase 0; later phases extend the union here.
        send({ type: "pong", id: parsed.message.id, serverTime: new Date().toISOString() });
      });
    },
  );

  done();
};
