import type { FastifyPluginCallback, FastifyRequest } from "fastify";
import { API_ROUTES, IdSchema, StartScanRequestSchema } from "@pitikaconsole/shared";
import { z } from "zod";
import type { AppContext } from "../context.js";
import { authOf, parse, requireRole } from "../context.js";
import type { ScanActor } from "./manager.js";

const IdParams = z.object({ id: IdSchema });

/**
 * Discovery scans: operators and admins. Viewers cannot scan (403, audited as access.denied).
 * Progress is polled with GET /discovery/scans/:id; operators see their own scans, admins all.
 */
export const discoveryRoutes: FastifyPluginCallback<{ ctx: AppContext }> = (app, { ctx }, done) => {
  const operator = { preHandler: requireRole(ctx, "operator") };
  const actorOf = (request: FastifyRequest): ScanActor => {
    const { user } = authOf(request);
    return { userId: user.id, username: user.username, role: user.role, clientIp: request.ip };
  };

  app.post(
    API_ROUTES.discoveryScans,
    { ...operator, config: { rateLimit: { max: 20, timeWindow: "1 minute" } } },
    (request, reply) => {
      const body = parse(StartScanRequestSchema, request.body);
      const scan = ctx.discovery.begin(
        actorOf(request),
        body,
        ctx.settings.get().discovery.allowPublicRanges,
      );
      return reply.code(201).send(scan);
    },
  );

  app.get(API_ROUTES.discoveryScans, operator, (request) => ({
    items: ctx.discovery.list(actorOf(request)),
  }));

  app.get(`${API_ROUTES.discoveryScans}/:id`, operator, (request) =>
    ctx.discovery.get(actorOf(request), parse(IdParams, request.params).id),
  );

  app.post(`${API_ROUTES.discoveryScans}/:id/cancel`, operator, (request) =>
    ctx.discovery.cancel(actorOf(request), parse(IdParams, request.params).id),
  );

  done();
};
