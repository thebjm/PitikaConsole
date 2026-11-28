import type { FastifyPluginCallback } from "fastify";
import { API_ROUTES, AuditQuerySchema } from "@pitikaconsole/shared";
import type { AuditPage } from "@pitikaconsole/shared";
import type { AppContext } from "../context.js";
import { parse, requireRole } from "../context.js";

export const auditRoutes: FastifyPluginCallback<{ ctx: AppContext }> = (app, { ctx }, done) => {
  // Read-only: the audit log has no update or delete routes, by design.
  app.get(API_ROUTES.audit, { preHandler: requireRole(ctx, "admin") }, (request): AuditPage => {
    const query = parse(AuditQuerySchema, request.query);
    return ctx.audit.list(query);
  });
  done();
};
