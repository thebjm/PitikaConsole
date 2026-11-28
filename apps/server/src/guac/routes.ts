import type { FastifyPluginCallback } from "fastify";
import { API_ROUTES, GUAC_STATUS } from "@pitikaconsole/shared";
import type { GuacInfo } from "@pitikaconsole/shared";
import { z } from "zod";
import type { AppContext } from "../context.js";
import { isOriginAllowed, requireRole } from "../context.js";
import { clampSize, sanitizeTimezone } from "./params.js";

declare module "fastify" {
  interface FastifyRequest {
    /** Set by the guacd tunnel handshake once its token has been consumed. */
    guacSessionId?: string;
  }
}

/** guacamole-common-js connects to `<url>?<data>`; PitikaConsole puts these in `data`. */
const GuacTunnelQuerySchema = z.object({
  token: z.string().min(32).max(100),
  width: z.coerce.number().int().optional(),
  height: z.coerce.number().int().optional(),
  dpi: z.coerce.number().int().optional(),
  timezone: z.string().max(64).optional(),
});

/**
 * The RDP/VNC/Telnet tunnel. Sessions are created through the shared `POST /sessions` route
 * (operator role, so viewers cannot open them); this WebSocket only carries Guacamole
 * instructions for a session whose single-use token it was given.
 */
export const guacRoutes: FastifyPluginCallback<{ ctx: AppContext }> = (app, { ctx }, next) => {
  const sessions = ctx.guac;
  const operator = { preHandler: requireRole(ctx, "operator") };

  app.get(API_ROUTES.guacInfo, operator, (): GuacInfo => {
    const { host, port } = sessions.guacdAddress;
    return {
      guacd: host.includes(":") ? `[${host}]:${String(port)}` : `${host}:${String(port)}`,
      maxUploadBytes: ctx.config.guacMaxUploadBytes,
      maxDownloadBytes: ctx.config.guacMaxDownloadBytes,
      driveAvailable: ctx.config.guacdDriveRoot !== null,
    };
  });

  app.get(
    API_ROUTES.guacTunnel,
    {
      websocket: true,
      preValidation: (request, reply, proceed) => {
        if (!isOriginAllowed(request, ctx.config.allowedOrigins)) {
          void reply
            .code(403)
            .send({ error: { code: "origin_not_allowed", message: "Origin not allowed" } });
          return;
        }
        const query = GuacTunnelQuerySchema.safeParse(request.query);
        const id = query.success ? sessions.consumeToken(query.data.token) : null;
        if (id === null) {
          void reply.code(401).send({
            error: { code: "invalid_token", message: "Missing, used or expired tunnel token" },
          });
          return;
        }
        request.guacSessionId = id;
        proceed();
      },
    },
    (socket, request) => {
      const id = request.guacSessionId;
      if (id === undefined) {
        socket.close(1011, String(GUAC_STATUS.serverError));
        return;
      }
      const query = GuacTunnelQuerySchema.safeParse(request.query);
      const data = query.success ? query.data : undefined;
      const client = {
        ...clampSize(data?.width ?? 1024, data?.height ?? 768, data?.dpi ?? 96),
        timezone: sanitizeTimezone(data?.timezone),
      };
      // @fastify/websocket hands us a ws WebSocket; the rule cannot match the two type paths.
      // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment
      sessions.attach(id, socket, client);
    },
  );

  next();
};
