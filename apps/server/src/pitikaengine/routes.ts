import type { FastifyPluginCallback } from "fastify";
import {
  API_ROUTES,
  PITIKA_ENGINE_PROTOCOLS,
  SwitchToPitikaRequestSchema,
} from "@pitikaconsole/shared";
import type { EngineDemoResponse, EngineInfo, SwitchToPitikaResponse } from "@pitikaconsole/shared";
import { z } from "zod";
import type { AppContext } from "../context.js";
import { auditFor, isOriginAllowed, parse, requireRole } from "../context.js";
import { nowIso } from "../lib/ids.js";
import { actorOf } from "../ssh/routes.js";
import type { EngineClientInfo } from "./session-manager.js";

declare module "fastify" {
  interface FastifyRequest {
    /** Set by the PitikaEngine tunnel handshake once its token has been consumed. */
    engineSessionId?: string;
  }
}

const TunnelQuerySchema = z.object({
  token: z.string().min(32).max(100),
  width: z.coerce.number().int().optional(),
  height: z.coerce.number().int().optional(),
  dpi: z.coerce.number().int().optional(),
  cols: z.coerce.number().int().optional(),
  rows: z.coerce.number().int().optional(),
});

const DemoRequestSchema = z.object({
  width: z.number().int().min(64).max(8192),
  height: z.number().int().min(64).max(8192),
});

function clamp(value: number | undefined, fallback: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(value ?? fallback)));
}

export function clientInfoFrom(
  query: z.infer<typeof TunnelQuerySchema> | undefined,
): EngineClientInfo {
  return {
    width: clamp(query?.width, 1024, 64, 8192),
    height: clamp(query?.height, 768, 64, 8192),
    dpi: clamp(query?.dpi, 96, 48, 480),
    cols: clamp(query?.cols, 80, 1, 1000),
    rows: clamp(query?.rows, 24, 1, 500),
  };
}

/**
 * PitikaEngine: status for admins, the built-in test display (admins only) and the WebSocket
 * tunnel every PitikaEngine session uses. Connection sessions are created through the shared
 * `POST /sessions` route like every other protocol.
 */
export const engineRoutes: FastifyPluginCallback<{ ctx: AppContext }> = (app, { ctx }, next) => {
  const engine = ctx.engine;
  const admin = { preHandler: requireRole(ctx, "admin") };

  app.get(API_ROUTES.engineInfo, admin, async (): Promise<EngineInfo> => {
    const base = {
      enabledProtocols: [...PITIKA_ENGINE_PROTOCOLS],
      running: engine.openCount,
    };
    try {
      const info = await engine.info();
      return {
        ...base,
        available: true,
        version: info.version,
        protocolVersion: info.protocolVersion,
        protocols: info.protocols,
        rdpBackend: info.rdpBackend,
        path: info.path,
        problem: null,
      };
    } catch (error) {
      return {
        ...base,
        available: false,
        version: null,
        protocolVersion: null,
        protocols: [],
        rdpBackend: null,
        path: engine.binary(),
        problem: error instanceof Error ? error.message.slice(0, 300) : "unknown problem",
      };
    }
  });

  app.post(API_ROUTES.engineDemo, admin, (request, reply): EngineDemoResponse => {
    const size = parse(DemoRequestSchema, request.body);
    const actor = actorOf(request);
    const opened = engine.open(actor, {
      protocol: "demo",
      info: null,
      clipboard: true,
      buildStart: () => ({ width: size.width, height: size.height }),
    });
    ctx.audit.record({
      action: "engine.demo",
      result: "success",
      protocol: "demo",
      userId: actor.userId,
      username: actor.username,
      clientIp: actor.clientIp,
      detail: { session: opened.id },
    });
    void reply.code(201);
    return { sessionId: opened.id, token: opened.token, expiresAt: nowIso(opened.expiresAt) };
  });

  // Opt-in bulk action: move existing Classic Telnet/VNC/RDP connections to PitikaEngine. The UI
  // first calls it with apply=false (count for the confirm dialog), then apply=true. Never runs
  // on its own; new connections already follow Settings → Default engine for new connections.
  app.post(API_ROUTES.engineSwitchExisting, admin, (request): SwitchToPitikaResponse => {
    const { apply } = parse(SwitchToPitikaRequestSchema, request.body);
    const result = ctx.inventory.switchConnectionsToPitika(apply);
    if (apply) {
      auditFor(
        ctx,
        request,
      )({
        action: "engine.switch_existing",
        result: "success",
        target: "connections",
        detail: { switched: result.switched, skipped: result.skipped },
      });
      if (result.switched > 0)
        ctx.hub.broadcast({ type: "inventory.changed", entity: "connection" });
    }
    return { switched: result.switched, skipped: result.skipped, applied: apply };
  });

  app.get(
    API_ROUTES.engineTunnel,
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
        const id = query.success ? engine.consumeToken(query.data.token) : null;
        if (id === null) {
          void reply.code(401).send({
            error: { code: "invalid_token", message: "Missing, used or expired tunnel token" },
          });
          return;
        }
        request.engineSessionId = id;
        proceed();
      },
    },
    (socket, request) => {
      const id = request.engineSessionId;
      if (id === undefined) {
        socket.close(1011, "no session");
        return;
      }
      const query = TunnelQuerySchema.safeParse(request.query);
      // @fastify/websocket hands us a ws WebSocket; the rule cannot match the two type paths.
      // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment
      engine.attach(id, socket, clientInfoFrom(query.success ? query.data : undefined));
    },
  );

  next();
};
