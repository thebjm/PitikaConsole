import type { FastifyPluginCallback, FastifyRequest } from "fastify";
import type { Readable } from "node:stream";
import {
  API_ROUTES,
  IdSchema,
  UpdateVulnSettingsRequestSchema,
  VULN_TEMPLATES_MAX_UPLOAD_BYTES,
  VulnExportFormatSchema,
} from "@pitikaconsole/shared";
import { z } from "zod";
import { assertDeviceAccess } from "../access/routes.js";
import type { AppContext } from "../context.js";
import { auditFor, authOf, parse, requireRole } from "../context.js";
import { HttpError, badRequest } from "../lib/errors.js";
import { nowIso } from "../lib/ids.js";
import { VULN_MIME_TYPES, findingsCsv, scanHtml, scanJson } from "./report.js";
import type { VulnActor } from "./service.js";

const IdParams = z.object({ id: IdSchema });
const ExportQuery = z.object({ format: VulnExportFormatSchema.default("html") });
const UploadQuery = z.object({ name: z.string().max(200).optional() });

/**
 * Vulnerability scans (Nuclei). Operators and admins scan devices they may access and discovery
 * addresses; viewers get 403 (audited). Operators see their own scans, admins all. Settings and
 * checks (templates) are admin-only.
 */
export const vulnScanRoutes: FastifyPluginCallback<{ ctx: AppContext }> = (app, { ctx }, done) => {
  const operator = { preHandler: requireRole(ctx, "operator") };
  const admin = { preHandler: requireRole(ctx, "admin") };
  const service = ctx.vulnscan;
  const actorOf = (request: FastifyRequest): VulnActor => {
    const { user } = authOf(request);
    return { userId: user.id, username: user.username, role: user.role, clientIp: request.ip };
  };
  const base = API_ROUTES.vulnScan;

  // Raw bodies for the templates archive only; scoped to this plugin.
  app.addContentTypeParser("application/octet-stream", (_request, payload, parsed) => {
    parsed(null, payload);
  });

  app.get(`${base}/status`, operator, () => service.status());

  app.put(`${base}/settings`, admin, (request) => {
    const patch = parse(UpdateVulnSettingsRequestSchema, request.body);
    const { settings, changed } = service.updateSettings(patch, authOf(request).user.id);
    if (changed.length > 0) {
      auditFor(
        ctx,
        request,
      )({
        action: "vulnscan.settings",
        result: "success",
        target: "settings:vulnscan",
        detail: {
          changed,
          ...Object.fromEntries(
            changed.map((key) => [key, (settings as Record<string, unknown>)[key]]),
          ),
        },
      });
    }
    return service.status();
  });

  const templates = () => {
    if (service.templates === null) {
      throw new HttpError(503, "vuln_unavailable", "Vulnerability scans need a data folder");
    }
    return service.templates;
  };

  app.post(
    `${base}/templates/update`,
    { ...admin, config: { rateLimit: { max: 5, timeWindow: "10 minutes" } } },
    async (request) => {
      if (!service.settings().onlineUpdates) {
        throw new HttpError(
          403,
          "vuln_online_updates_off",
          'Online updates are switched off. Turn on "Allow online updates" first, or upload a templates archive.',
        );
      }
      const audit = auditFor(ctx, request);
      try {
        const installed = await templates().updateOnline();
        audit({
          action: "vulnscan.templates.update",
          result: "success",
          target: "vulnscan:templates",
          detail: { version: installed.version, source: installed.source },
        });
      } catch (error) {
        audit({
          action: "vulnscan.templates.update",
          result: "failure",
          target: "vulnscan:templates",
          detail: { error: error instanceof Error ? error.message.slice(0, 200) : "failed" },
        });
        throw error;
      }
      return service.status();
    },
  );

  app.post(
    `${base}/templates/upload`,
    {
      ...admin,
      bodyLimit: VULN_TEMPLATES_MAX_UPLOAD_BYTES,
      config: { rateLimit: { max: 5, timeWindow: "10 minutes" } },
    },
    async (request) => {
      const { name } = parse(UploadQuery, request.query);
      const body = request.body as Readable | undefined;
      if (body === undefined || typeof body.pipe !== "function") {
        throw badRequest("Send the archive as application/octet-stream");
      }
      const audit = auditFor(ctx, request);
      try {
        const installed = await templates().upload(body, name ?? null);
        audit({
          action: "vulnscan.templates.upload",
          result: "success",
          target: "vulnscan:templates",
          detail: { version: installed.version, file: name?.slice(0, 100) ?? null },
        });
      } catch (error) {
        audit({
          action: "vulnscan.templates.upload",
          result: "failure",
          target: "vulnscan:templates",
          detail: {
            file: name?.slice(0, 100) ?? null,
            error: error instanceof Error ? error.message.slice(0, 200) : "failed",
          },
        });
        throw error;
      }
      return service.status();
    },
  );

  app.delete(`${base}/templates`, admin, async (request) => {
    await templates().revert();
    auditFor(
      ctx,
      request,
    )({
      action: "vulnscan.templates.revert",
      result: "success",
      target: "vulnscan:templates",
    });
    return service.status();
  });

  app.post(
    `${base}/scans`,
    { ...operator, config: { rateLimit: { max: 20, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const scan = await service.begin(actorOf(request), request.body, (deviceId) => {
        assertDeviceAccess(ctx, request, deviceId);
        return ctx.inventory.getDevice(deviceId);
      });
      return reply.code(201).send(scan);
    },
  );

  app.get(`${base}/scans`, operator, (request) => ({ items: service.list(actorOf(request)) }));

  app.get(`${base}/scans/:id`, operator, (request) =>
    service.get(actorOf(request), parse(IdParams, request.params).id),
  );

  app.post(`${base}/scans/:id/cancel`, operator, (request) =>
    service.cancel(actorOf(request), parse(IdParams, request.params).id),
  );

  app.delete(`${base}/scans/:id`, admin, (request, reply) => {
    const { id } = parse(IdParams, request.params);
    service.remove(actorOf(request), id);
    auditFor(
      ctx,
      request,
    )({ action: "vulnscan.delete", result: "success", target: `vulnscan:${id}` });
    return reply.code(204).send();
  });

  app.get(`${base}/scans/:id/export`, operator, (request, reply) => {
    const { id } = parse(IdParams, request.params);
    const { format } = parse(ExportQuery, request.query);
    const { scan, findings } = service.full(actorOf(request), id);
    const generatedAt = nowIso();
    auditFor(
      ctx,
      request,
    )({
      action: "vulnscan.export",
      result: "success",
      target: `vulnscan:${id}`,
      detail: { format, findings: findings.length },
    });
    const body =
      format === "csv"
        ? findingsCsv(findings)
        : format === "json"
          ? scanJson(scan, findings, generatedAt)
          : scanHtml(scan, findings, generatedAt);
    const stamp = scan.startedAt.replace(/:/g, "-").replace(/\.\d+Z$/, "Z");
    return reply
      .header("content-type", VULN_MIME_TYPES[format])
      .header(
        "content-disposition",
        `attachment; filename="pitikaconsole-vulnscan-${stamp}.${format}"`,
      )
      .header("cache-control", "no-store")
      .header("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox")
      .send(body);
  });

  done();
};
