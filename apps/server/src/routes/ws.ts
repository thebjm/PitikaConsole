import type { FastifyPluginCallback } from "fastify";
import { API_ROUTES, WS_MAX_MESSAGE_BYTES, parseWsClientMessage } from "@pitikaconsole/shared";
import type { WsServerMessage, WsTicketResponse } from "@pitikaconsole/shared";
import type { AppContext } from "../context.js";
import { authOf, isOriginAllowed, requireRole } from "../context.js";
import { nowIso } from "../lib/ids.js";

export { isOriginAllowed };

declare module "fastify" {
  interface FastifyRequest {
    /** Set by the WebSocket handshake once a ticket has been consumed. */
    wsBinding?: { sessionId: string; userId: string };
  }
}

/**
 * Control channel. Opening it takes two steps:
 * 1. POST /ws/ticket with the session cookie and CSRF header returns a single-use ticket (30 s).
 * 2. GET /ws?ticket=… upgrades; the ticket is consumed, so a replayed URL fails.
 * The handshake is also refused unless Origin matches the request host or an allowed origin,
 * which blocks cross-site WebSocket hijacking.
 */
export const wsRoute: FastifyPluginCallback<{ ctx: AppContext }> = (app, { ctx }, done) => {
  app.post(
    API_ROUTES.wsTicket,
    { preHandler: requireRole(ctx, "viewer") },
    (request): WsTicketResponse => {
      const auth = authOf(request);
      const issued = ctx.tickets.issue(auth.session.id, auth.user.id);
      return { ticket: issued.ticket, expiresAt: nowIso(issued.expiresAt) };
    },
  );

  app.get(
    API_ROUTES.ws,
    {
      websocket: true,
      preValidation: (request, reply, next) => {
        if (!isOriginAllowed(request, ctx.config.allowedOrigins)) {
          void reply
            .code(403)
            .send({ error: { code: "origin_not_allowed", message: "Origin not allowed" } });
          return;
        }
        const query = request.query as Record<string, unknown>;
        const raw = typeof query.ticket === "string" ? query.ticket : "";
        const ticket = ctx.tickets.consume(raw);
        if (ticket === null || !ctx.auth.isSessionActive(ticket.sessionId)) {
          void reply.code(401).send({
            error: { code: "invalid_ticket", message: "Missing, used or expired ticket" },
          });
          return;
        }
        request.wsBinding = { sessionId: ticket.sessionId, userId: ticket.userId };
        next();
      },
    },
    (socket, request) => {
      const binding = request.wsBinding;
      if (binding === undefined) {
        socket.close(1011, "missing binding");
        return;
      }
      const send = (message: WsServerMessage): void => {
        socket.send(JSON.stringify(message));
      };
      const detach = ctx.hub.add(socket, binding.sessionId, binding.userId);
      socket.on("close", detach);

      send({ type: "hello", apiVersion: "v1", serverTime: new Date().toISOString() });
      send({ type: "vault.state", locked: ctx.vault.isSessionLocked(binding.sessionId) });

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
        send({ type: "pong", id: parsed.message.id, serverTime: new Date().toISOString() });
      });
    },
  );

  done();
};
