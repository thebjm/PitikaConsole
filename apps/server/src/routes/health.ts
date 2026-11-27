import type { FastifyPluginCallback } from "fastify";
import { API_ROUTES, HealthResponseSchema } from "@pitikaconsole/shared";
import type { HealthResponse } from "@pitikaconsole/shared";

export interface HealthRouteOptions {
  version: string;
  startedAt: number;
  now?: () => number;
}

export const healthRoute: FastifyPluginCallback<HealthRouteOptions> = (app, options, done) => {
  const now = options.now ?? Date.now;

  app.get(API_ROUTES.health, (_request, reply) => {
    const current = now();
    const body: HealthResponse = HealthResponseSchema.parse({
      status: "ok",
      name: "pitikaconsole",
      version: options.version,
      apiVersion: "v1",
      uptimeSeconds: Math.max(0, (current - options.startedAt) / 1000),
      time: new Date(current).toISOString(),
    });
    return reply.header("cache-control", "no-store").send(body);
  });

  done();
};
