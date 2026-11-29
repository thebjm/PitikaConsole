import type { FastifyPluginCallback } from "fastify";
import {
  API_ROUTES,
  DISCOVERY_DEFAULT_PORTS,
  UpdateAppSettingsRequestSchema,
} from "@pitikaconsole/shared";
import type { AppSettingsResponse } from "@pitikaconsole/shared";
import type { AppContext } from "../context.js";
import { auditFor, authOf, parse, requireRole } from "../context.js";
import { validateStorageRefs } from "../recordings/storage-routes.js";
import { storageLabel } from "../recordings/targets.js";

export function settingsResponse(ctx: AppContext): AppSettingsResponse {
  const availability = ctx.recordings.availability();
  const settings = ctx.settings.get();
  const MB = 1024 * 1024;
  const defaultMaxRecordingMb = Math.round(ctx.config.recordingMaxBytes / MB);
  const defaultMaxTotalMb = Math.round(ctx.config.recordingMaxTotalBytes / MB);
  const smb = ctx.storageDeps.smbDetector.get();
  const transfers = ctx.recordings.transferCounts();
  return {
    settings,
    recording: {
      ...availability,
      maxRecordingMb: settings.recordings.maxRecordingMb ?? defaultMaxRecordingMb,
      maxTotalMb: settings.recordings.maxTotalMb ?? defaultMaxTotalMb,
      defaultMaxRecordingMb,
      defaultMaxTotalMb,
      stagingDir: ctx.config.recordingDir,
      guacStagingDir: ctx.storageDeps.guacStagingDir,
      smbAvailable: smb.available,
      smbHint: smb.hint,
      pendingTransfers: transfers.pending,
      failedTransfers: transfers.failed,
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
    const storage = patch.recordings?.storage;
    if (storage !== undefined) validateStorageRefs(ctx, storage);
    const { settings, changed } = ctx.settings.update(patch, authOf(request).user.id);
    auditFor(
      ctx,
      request,
    )({
      action: "settings.update",
      result: "success",
      target: "settings",
      detail: {
        changed,
        recordings: {
          ...settings.recordings,
          storage: storageLabel(ctx.storageDeps, settings.recordings.storage),
        },
        discovery: settings.discovery,
      },
    });
    if (changed.includes("recordings.retentionDays") || changed.includes("recordings.maxTotalMb")) {
      void ctx.recordings.cleanup().catch(() => undefined);
    }
    return settingsResponse(ctx);
  });

  done();
};
