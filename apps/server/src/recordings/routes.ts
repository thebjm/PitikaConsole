import type { FastifyPluginCallback, FastifyRequest } from "fastify";
import { API_ROUTES, IdSchema, RecordingListQuerySchema } from "@pitikaconsole/shared";
import { z } from "zod";
import type { AppContext } from "../context.js";
import { recordingExtension } from "./service.js";
import { auditFor, authOf, parse, requireRole } from "../context.js";
import { notFound } from "../lib/errors.js";
import { StorageError } from "./storage.js";
import { storageHttpError } from "./storage-routes.js";

const IdParams = z.object({ id: IdSchema });

/**
 * Recordings. Admins see and play every recording and may delete them (audited). Operators see
 * and play only recordings of their own sessions. Viewers cannot open sessions, so they have no
 * recordings and get 403. Every playback/download is audited as `recording.view`.
 */
export const recordingRoutes: FastifyPluginCallback<{ ctx: AppContext }> = (app, { ctx }, done) => {
  const operator = { preHandler: requireRole(ctx, "operator") };

  /** The recording, if the caller may see it (404 otherwise, so ids do not leak). */
  const visible = (request: FastifyRequest) => {
    const auth = authOf(request);
    const { id } = parse(IdParams, request.params);
    const row = ctx.recordings.getRow(id);
    if (auth.user.role !== "admin" && row.userId !== auth.user.id) {
      throw notFound("No such recording");
    }
    // Operators: only recordings of devices still allocated to them.
    if (row.deviceId !== null && !ctx.access.canAccessDevice(auth.user, row.deviceId)) {
      throw notFound("No such recording");
    }
    return row;
  };

  app.get(API_ROUTES.recordings, operator, (request) => {
    const auth = authOf(request);
    const query = parse(RecordingListQuerySchema, request.query);
    const isAdmin = auth.user.role === "admin";
    const items = ctx.recordings.list({
      userId: isAdmin ? query.user : auth.user.id,
      deviceId: query.device,
      sessionId: query.session,
      limit: query.limit,
    });
    return {
      items: isAdmin
        ? items
        : items.filter(
            (r) => r.deviceId === null || ctx.access.canAccessDevice(auth.user, r.deviceId),
          ),
    };
  });

  app.get(`${API_ROUTES.recordings}/:id`, operator, (request) => {
    return ctx.recordings.get(visible(request).id);
  });

  app.get(`${API_ROUTES.recordings}/:id/file`, operator, async (request, reply) => {
    const row = visible(request);
    let file;
    try {
      file = await ctx.recordings.openFile(row);
    } catch (error) {
      if (
        error instanceof StorageError &&
        (error.code === "not_found" || error.code === "config_invalid")
      ) {
        throw notFound(
          `The recording file is missing (removed, or its folder is not configured). ${error.message}`,
        );
      }
      throw storageHttpError(error);
    }
    auditFor(
      ctx,
      request,
    )({
      action: "recording.view",
      result: "success",
      deviceId: row.deviceId,
      protocol: row.protocol,
      target: `recording:${row.id}`,
      detail: {
        session: row.sessionId,
        owner: row.username,
        sizeBytes: file.size,
        storage: row.storageLabel,
      },
    });
    const extension = recordingExtension(row.format);
    return reply
      .header("cache-control", "no-store")
      .header("x-content-type-options", "nosniff")
      .header(
        "content-disposition",
        `attachment; filename="pitika-${row.protocol}-${row.startedAt.slice(0, 19).replace(/:/g, "")}.${extension}"`,
      )
      .header("content-length", String(file.size))
      .type(row.format === "asciicast" ? "application/x-asciicast" : "application/octet-stream")
      .send(file.stream);
  });

  app.delete(
    `${API_ROUTES.recordings}/:id`,
    { preHandler: requireRole(ctx, "admin") },
    async (request, reply) => {
      const { id } = parse(IdParams, request.params);
      const removed = await ctx.recordings.delete(id);
      auditFor(
        ctx,
        request,
      )({
        action: "recording.delete",
        result: "success",
        deviceId: removed.deviceId,
        protocol: removed.protocol,
        target: `recording:${removed.id}`,
        detail: {
          session: removed.sessionId,
          owner: removed.username,
          startedAt: removed.startedAt,
          sizeBytes: removed.sizeBytes,
          storage: removed.storageLabel,
        },
      });
      return reply.code(204).send();
    },
  );

  /** Admins: move a recording to its storage target again after a failure. */
  app.post(
    `${API_ROUTES.recordings}/:id/retry`,
    { preHandler: requireRole(ctx, "admin") },
    (request) => {
      const { id } = parse(IdParams, request.params);
      const recording = ctx.recordings.retry(id);
      auditFor(
        ctx,
        request,
      )({
        action: "recording.transfer.retry",
        result: "success",
        deviceId: recording.deviceId,
        protocol: recording.protocol,
        target: `recording:${recording.id}`,
        detail: { storage: recording.storageLabel },
      });
      return recording;
    },
  );

  done();
};
