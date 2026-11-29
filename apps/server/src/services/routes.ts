import type { FastifyPluginCallback } from "fastify";
import { z } from "zod";
import {
  API_ROUTES,
  IdSchema,
  ServiceActionRequestSchema,
  ServiceLogTicketRequestSchema,
} from "@pitikaconsole/shared";
import type {
  ServiceActionResponse,
  ServiceDetails,
  ServiceListResponse,
  ServiceLogTicketResponse,
  ServiceTestResponse,
} from "@pitikaconsole/shared";
import { assertConnectionAccess } from "../access/routes.js";
import type { AppContext } from "../context.js";
import { isOriginAllowed, parse, requireRole } from "../context.js";
import { nowIso } from "../lib/ids.js";
import { actorOf } from "../ssh/routes.js";

declare module "fastify" {
  interface FastifyRequest {
    /** Set by the logs tunnel handshake once its token has been consumed. */
    serviceLogRequest?: ReturnType<AppContext["services"]["consumeToken"]>;
  }
}

const ConnectionParamsSchema = z.object({ connectionId: IdSchema });
const ItemParamsSchema = z.object({
  connectionId: IdSchema,
  // Checked against the per-kind allowlist by the manager; this only bounds the size.
  name: z.string().min(1).max(260),
});
const TunnelQuerySchema = z.object({ token: z.string().min(32).max(100) });

/**
 * Services panel. RBAC (see docs/PHASE_5.md):
 * - viewer: list services and read their status/details (read-only, like the device list);
 * - operator/admin: start/stop/restart (confirm: true, audited) and live logs (logs can hold
 *   sensitive data, so they need the same role as opening a session).
 */
export const serviceRoutes: FastifyPluginCallback<{ ctx: AppContext }> = (app, { ctx }, next) => {
  const viewer = { preHandler: requireRole(ctx, "viewer") };
  const operator = { preHandler: requireRole(ctx, "operator") };
  const services = ctx.services;

  app.get(
    `${API_ROUTES.services}/:connectionId`,
    viewer,
    async (request): Promise<ServiceListResponse> => {
      const { connectionId } = parse(ConnectionParamsSchema, request.params);
      assertConnectionAccess(ctx, request, connectionId);
      return services.list(connectionId);
    },
  );

  app.get(
    `${API_ROUTES.services}/:connectionId/items/:name`,
    viewer,
    async (request): Promise<ServiceDetails> => {
      const { connectionId, name } = parse(ItemParamsSchema, request.params);
      assertConnectionAccess(ctx, request, connectionId);
      return services.details(connectionId, name);
    },
  );

  app.post(
    `${API_ROUTES.services}/:connectionId/items/:name/actions`,
    operator,
    async (request): Promise<ServiceActionResponse> => {
      const { connectionId, name } = parse(ItemParamsSchema, request.params);
      assertConnectionAccess(ctx, request, connectionId);
      // sudoPassword (optional) goes straight to the manager: it is never logged or audited.
      const { action, sudoPassword } = parse(ServiceActionRequestSchema, request.body);
      return services.action(actorOf(request), connectionId, name, action, sudoPassword);
    },
  );

  // Sign in and run a read-only probe (WinRM connections): the Test button in Edit device.
  app.post(
    `${API_ROUTES.services}/:connectionId/test`,
    operator,
    async (request): Promise<ServiceTestResponse> => {
      const { connectionId } = parse(ConnectionParamsSchema, request.params);
      assertConnectionAccess(ctx, request, connectionId);
      return services.test(actorOf(request), connectionId);
    },
  );

  app.post(
    `${API_ROUTES.services}/:connectionId/items/:name/logs`,
    operator,
    (request, reply): ServiceLogTicketResponse => {
      const { connectionId, name } = parse(ItemParamsSchema, request.params);
      assertConnectionAccess(ctx, request, connectionId);
      const { sudoPassword } = parse(ServiceLogTicketRequestSchema, request.body ?? {});
      const ticket = services.createLogTicket(actorOf(request), connectionId, name, sudoPassword);
      void reply.code(201);
      return { token: ticket.token, expiresAt: nowIso(ticket.expiresAt) };
    },
  );

  app.get(
    API_ROUTES.logsTunnel,
    {
      websocket: true,
      preValidation: (request, reply, proceed) => {
        if (!isOriginAllowed(request, ctx.config.allowedOrigins)) {
          void reply
            .code(403)
            .send({ error: { code: "origin_not_allowed", message: "Origin not allowed" } });
          return;
        }
        const query = TunnelQuerySchema.safeParse(request.query);
        const found = query.success ? services.consumeToken(query.data.token) : null;
        if (found === null) {
          void reply.code(401).send({
            error: { code: "invalid_token", message: "Missing, used or expired log token" },
          });
          return;
        }
        request.serviceLogRequest = found;
        proceed();
      },
    },
    (socket, request) => {
      const found = request.serviceLogRequest;
      if (found === undefined || found === null) {
        socket.close(1011, "missing ticket");
        return;
      }
      // @fastify/websocket hands us a ws WebSocket; the rule cannot match the two type paths.
      // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment
      services.attach(found, socket);
    },
  );

  next();
};
