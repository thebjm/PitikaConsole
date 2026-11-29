import type { FastifyPluginCallback, FastifyRequest, preHandlerAsyncHookHandler } from "fastify";
import { API_ROUTES, UpdateBrandingRequestSchema } from "@pitikaconsole/shared";
import type { Branding } from "@pitikaconsole/shared";
import type { AppContext } from "../context.js";
import { auditFor, authOf, parse, requireRole } from "../context.js";
import { forbidden } from "../lib/errors.js";

/** After requireRole(admin): only the superuser (organisation head) gets through; others 403. */
export function requireSuperuser(ctx: AppContext): preHandlerAsyncHookHandler {
  // eslint-disable-next-line @typescript-eslint/require-await -- Fastify wants an async hook here.
  return async (request: FastifyRequest) => {
    const auth = authOf(request);
    if (!auth.user.isSuperuser) {
      ctx.audit.record({
        action: "access.denied",
        result: "denied",
        userId: auth.user.id,
        username: auth.user.username,
        target: `${request.method} ${request.routeOptions.url ?? request.url.split("?")[0] ?? ""}`,
        detail: { required: "superuser", role: auth.user.role },
        clientIp: request.ip,
      });
      throw forbidden(
        "Only the organisation head (superuser) can change the branding",
        "superuser_required",
      );
    }
  };
}

/**
 * Organisation branding. GET /branding and GET /branding/logo are public: the sign-in screen and
 * the browser tab icon need them before anyone signs in. PUT / DELETE are superuser-only and
 * audited. The product copyright notice is not here on purpose: it is fixed in the code.
 */
export const brandingRoutes: FastifyPluginCallback<{ ctx: AppContext }> = (app, { ctx }, done) => {
  const superuser = { preHandler: [requireRole(ctx, "admin"), requireSuperuser(ctx)] };

  app.get(API_ROUTES.branding, (_request, reply) =>
    reply.header("cache-control", "no-cache").send(ctx.branding.get() satisfies Branding),
  );

  app.get(API_ROUTES.brandingLogo, (request, reply) => {
    const logo = ctx.branding.logo();
    if (logo === null) {
      return reply
        .code(404)
        .header("cache-control", "no-cache")
        .send({ error: { code: "not_found", message: "No organisation logo is set" } });
    }
    const etag = `"${logo.sha256.slice(0, 32)}"`;
    const query = request.query as { v?: unknown };
    // A URL carrying the current hash never changes; anything else is revalidated.
    const cache =
      typeof query.v === "string" && logo.sha256.startsWith(query.v) && query.v.length >= 8
        ? "public, max-age=31536000, immutable"
        : "no-cache";
    void reply
      .header("content-type", logo.type)
      .header("cache-control", cache)
      .header("etag", etag)
      .header("x-content-type-options", "nosniff")
      // An image, never a document: nothing in it may run even if opened directly.
      .header("content-security-policy", "default-src 'none'; sandbox")
      .header("content-disposition", "inline");
    if (request.headers["if-none-match"] === etag) return reply.code(304).send();
    return reply.send(logo.bytes);
  });

  app.put(
    API_ROUTES.branding,
    // 1 MB of image as base64 plus the JSON around it.
    { ...superuser, bodyLimit: 2 * 1024 * 1024 },
    (request): Branding => {
      const body = parse(UpdateBrandingRequestSchema, request.body);
      const audit = auditFor(ctx, request);
      try {
        const change = ctx.branding.update(body, authOf(request).user.id);
        audit({
          action: "settings.branding.update",
          result: "success",
          target: "settings:branding",
          detail: {
            changed: change.changed,
            organizationName: change.organizationName,
            ...(change.logo ? { logo: change.logo } : {}),
            ...(body.logo === null ? { logoRemoved: true } : {}),
          },
        });
      } catch (error) {
        audit({
          action: "settings.branding.update",
          result: "failure",
          target: "settings:branding",
          detail: { reason: error instanceof Error ? error.message.slice(0, 200) : "error" },
        });
        throw error;
      }
      return ctx.branding.get();
    },
  );

  app.delete(API_ROUTES.branding, superuser, (request): Branding => {
    const hadBranding = ctx.branding.reset();
    auditFor(
      ctx,
      request,
    )({
      action: "settings.branding.reset",
      result: "success",
      target: "settings:branding",
      detail: { hadBranding },
    });
    return ctx.branding.get();
  });

  done();
};
