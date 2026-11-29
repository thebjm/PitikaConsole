import type { FastifyPluginCallback } from "fastify";
import { API_ROUTES, REMOTE_STATUS } from "@pitikaconsole/shared";
import type { RemoteInfo } from "@pitikaconsole/shared";
import { z } from "zod";
import type { AppContext } from "../context.js";
import { isOriginAllowed, requireRole } from "../context.js";
import { clampSize, sanitizeTimezone } from "./params.js";

declare module "fastify" {
  interface FastifyRequest {
    /** Set by the engine tunnel handshake once its token has been consumed. */
    remoteSessionId?: string;
  }
}

/** @pitikaconsole/remote-client connects to `<url>?<data>`; PitikaConsole puts these in `data`. */
const RemoteTunnelQuerySchema = z.object({
  token: z.string().min(32).max(100),
  width: z.coerce.number().int().optional(),
  height: z.coerce.number().int().optional(),
  dpi: z.coerce.number().int().optional(),
  timezone: z.string().max(64).optional(),
});

/**
 * The RDP/VNC/Telnet tunnel. Sessions are created through the shared `POST /sessions` route
 * (operator role, so viewers cannot open them); this WebSocket only carries RemoteClient
 * instructions for a session whose single-use token it was given.
 */
export const remoteRoutes: FastifyPluginCallback<{ ctx: AppContext }> = (app, { ctx }, next) => {
  const sessions = ctx.remote;
  const operator = { preHandler: requireRole(ctx, "operator") };

  app.get(API_ROUTES.remoteInfo, operator, (): RemoteInfo => {
    const { host, port } = sessions.engineAddress;
    return {
      engine: host.includes(":") ? `[${host}]:${String(port)}` : `${host}:${String(port)}`,
      maxUploadBytes: ctx.config.remoteMaxUploadBytes,
      maxDownloadBytes: ctx.config.remoteMaxDownloadBytes,
      driveAvailable: ctx.config.engineDriveRoot !== null,
    };
  });

  app.get(
    API_ROUTES.remoteTunnel,
    {
      websocket: true,
      preValidation: (request, reply, proceed) => {
        if (!isOriginAllowed(request, ctx.config.allowedOrigins)) {
          void reply
            .code(403)
            .send({ error: { code: "origin_not_allowed", message: "Origin not allowed" } });
          return;
        }
        const query = RemoteTunnelQuerySchema.safeParse(request.query);
        const id = query.success ? sessions.consumeToken(query.data.token) : null;
        if (id === null) {
          void reply.code(401).send({
            error: { code: "invalid_token", message: "Missing, used or expired tunnel token" },
          });
          return;
        }
        request.remoteSessionId = id;
        proceed();
      },
    },
    (socket, request) => {
      const id = request.remoteSessionId;
      if (id === undefined) {
        socket.close(1011, String(REMOTE_STATUS.serverError));
        return;
      }
      const query = RemoteTunnelQuerySchema.safeParse(request.query);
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
