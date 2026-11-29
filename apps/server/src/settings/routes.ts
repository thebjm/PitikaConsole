import type { FastifyPluginCallback } from "fastify";
import {
  API_ROUTES,
  DISCOVERY_DEFAULT_PORTS,
  UpdateAppSettingsRequestSchema,
} from "@pitikaconsole/shared";
import type { AppSettingsResponse } from "@pitikaconsole/shared";
import type { AppContext } from "../context.js";
import { auditFor, authOf, parse, requireRole } from "../context.js";

export function settingsResponse(ctx: AppContext): AppSettingsResponse {
  const availability = ctx.recordings.availability();
  return {
    settings: ctx.settings.get(),
    recording: {
      ...availability,
      maxRecordingMb: Math.round(ctx.config.recordingMaxBytes / (1024 * 1024)),
      maxTotalMb: Math.round(ctx.config.recordingMaxTotalBytes / (1024 * 1024)),
    },
    discovery: {
      maxHosts: ctx.config.discoveryMaxHosts,
      defaultPorts: [...DISCOVERY_DEFAULT_PORTS],
    },
  };
}

/**
 * GET /settings: every signed-in user (the UI needs to know whether recording is on and why a
 * connection is recorded). PUT /settings: admins only, audited with the changed field names.
 */
export const settingsRoutes: FastifyPluginCallback<{ ctx: AppContext }> = (app, { ctx }, done) => {
  app.get(API_ROUTES.settings, { preHandler: requireRole(ctx, "viewer") }, () =>
    settingsResponse(ctx),
  );

  app.put(API_ROUTES.settings, { preHandler: requireRole(ctx, "admin") }, (request) => {
    const patch = parse(UpdateAppSettingsRequestSchema, request.body);
    const { settings, changed } = ctx.settings.update(patch, authOf(request).user.id);
    auditFor(
      ctx,
      request,
    )({
      action: "settings.update",
      result: "success",
      target: "settings",
      detail: { changed, recordings: settings.recordings, discovery: settings.discovery },
    });
    if (changed.includes("recordings.retentionDays")) ctx.recordings.cleanup();
    return settingsResponse(ctx);
  });

  done();
};
