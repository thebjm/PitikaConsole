import type { FastifyPluginCallback } from "fastify";
import {
  API_ROUTES,
  IMPORT_MAX_TEXT_BYTES,
  ImportCommitRequestSchema,
  ImportPreviewRequestSchema,
} from "@pitikaconsole/shared";
import type { ImportCommitResponse, ImportPreviewResponse } from "@pitikaconsole/shared";
import { subjectOf } from "../access/routes.js";
import type { AppContext } from "../context.js";
import {
  assertSharedVaultAccess,
  auditFor,
  authOf,
  hasSharedVaultAccess,
  parse,
  requireRole,
} from "../context.js";
import { badRequest } from "../lib/errors.js";
import { parseImport } from "./parsers.js";
import { buildPreview, commitImport } from "./service.js";

/**
 * Importers (operators and admins, like creating devices by hand). Preview parses the files and
 * writes nothing; commit creates devices (or with dryRun only reports) and is audited as
 * `inventory.import`. File contents are never logged or stored.
 */
export const importRoutes: FastifyPluginCallback<{ ctx: AppContext }> = (app, { ctx }, done) => {
  const operator = requireRole(ctx, "operator");

  app.post(
    API_ROUTES.importPreview,
    // JSON escaping can grow the text; allow headroom over the text cap itself.
    { preHandler: operator, bodyLimit: IMPORT_MAX_TEXT_BYTES * 2 },
    (request): ImportPreviewResponse => {
      const body = parse(ImportPreviewRequestSchema, request.body);
      const bytes = body.files.reduce((sum, f) => sum + Buffer.byteLength(f.text), 0);
      if (bytes > IMPORT_MAX_TEXT_BYTES) {
        throw badRequest("The files are too large to import at once (4 MB of text)", "too_large");
      }
      return buildPreview(
        body.format,
        parseImport(body.format, body.files),
        ctx.inventory,
        hasSharedVaultAccess(ctx, authOf(request).user.id),
      );
    },
  );

  app.post(
    API_ROUTES.importCommit,
    { preHandler: operator, bodyLimit: 4 * 1024 * 1024 },
    (request): ImportCommitResponse => {
      const body = parse(ImportCommitRequestSchema, request.body);
      // Attaching a shared credential needs shared vault access.
      if (body.devices.some((d) => d.connections.some((c) => c.credentialId !== null))) {
        assertSharedVaultAccess(ctx, request);
      }
      const result = commitImport(ctx.inventory, body);
      if (!body.dryRun) {
        // Operators keep access to the devices they import.
        const subject = subjectOf(request);
        for (const created of result.created) {
          if (created.id !== null) ctx.access.grantCreator(subject, { device: created.id });
        }
        ctx.access.invalidate();
        auditFor(
          ctx,
          request,
        )({
          action: "inventory.import",
          result: result.created.length > 0 || result.skipped.length === 0 ? "success" : "failure",
          target: `import:${body.source}`,
          detail: {
            source: body.source,
            created: result.created.length,
            skipped: result.skipped.length,
            groupsCreated: result.groupsCreated,
          },
        });
        if (result.created.length > 0) {
          if (result.groupsCreated.length > 0) {
            ctx.hub.broadcast({ type: "inventory.changed", entity: "group" });
          }
          // Status of the new devices comes with the next periodic check (no probe burst).
          ctx.hub.broadcast({ type: "inventory.changed", entity: "device" });
        }
      }
      return result;
    },
  );

  done();
};
