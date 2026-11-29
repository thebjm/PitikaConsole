import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import type { FastifyPluginCallback, FastifyRequest } from "fastify";
import { API_ROUTES, IdSchema, RecordingListQuerySchema } from "@pitikaconsole/shared";
import { z } from "zod";
import type { AppContext } from "../context.js";
import { auditFor, authOf, parse, requireRole } from "../context.js";
import { notFound } from "../lib/errors.js";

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
    return row;
  };

  app.get(API_ROUTES.recordings, operator, (request) => {
    const auth = authOf(request);
    const query = parse(RecordingListQuerySchema, request.query);
    const isAdmin = auth.user.role === "admin";
    return {
      items: ctx.recordings.list({
        userId: isAdmin ? query.user : auth.user.id,
        deviceId: query.device,
        sessionId: query.session,
        limit: query.limit,
      }),
    };
  });

  app.get(`${API_ROUTES.recordings}/:id`, operator, (request) => {
    return ctx.recordings.get(visible(request).id);
  });

  app.get(`${API_ROUTES.recordings}/:id/file`, operator, async (request, reply) => {
    const row = visible(request);
    const path = ctx.recordings.pathOf(row);
    const info = path === null ? null : await stat(path).catch(() => null);
    if (path === null || info === null || !info.isFile()) {
      throw notFound("The recording file is missing (removed, or its folder is not configured)");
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
      detail: { session: row.sessionId, owner: row.username, sizeBytes: info.size },
    });
    const extension = row.format === "asciicast" ? "cast" : "guac";
    return reply
      .header("cache-control", "no-store")
      .header("x-content-type-options", "nosniff")
      .header(
        "content-disposition",
        `attachment; filename="pitika-${row.protocol}-${row.startedAt.slice(0, 19).replace(/:/g, "")}.${extension}"`,
      )
      .header("content-length", String(info.size))
      .type(row.format === "asciicast" ? "application/x-asciicast" : "application/octet-stream")
      .send(createReadStream(path));
  });

  app.delete(
    `${API_ROUTES.recordings}/:id`,
    { preHandler: requireRole(ctx, "admin") },
    (request, reply) => {
      const { id } = parse(IdParams, request.params);
      const removed = ctx.recordings.delete(id);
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
        },
      });
      return reply.code(204).send();
    },
  );

  done();
};
