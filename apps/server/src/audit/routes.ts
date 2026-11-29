import { Readable } from "node:stream";
import type { FastifyPluginCallback } from "fastify";
import {
  API_ROUTES,
  AUDIT_EXPORT_MAX_ROWS,
  AuditExportFormatSchema,
  AuditQuerySchema,
} from "@pitikaconsole/shared";
import type { AuditPage } from "@pitikaconsole/shared";
import type { AppContext } from "../context.js";
import { auditFor, parse, requireRole } from "../context.js";
import { SERVER_VERSION } from "../version.js";
import {
  buildXlsx,
  cefLine,
  csvHeader,
  csvLine,
  FILE_EXTENSIONS,
  jsonItem,
  MIME_TYPES,
  ndjsonLine,
  syslogLine,
} from "./export.js";
import type { ExportRow } from "./export.js";

/** Excel files are built in memory, so they get a smaller cap than the streamed formats. */
export const XLSX_MAX_ROWS = 50_000;

const ExportQuerySchema = AuditQuerySchema.omit({ limit: true, cursor: true }).extend({
  format: AuditExportFormatSchema,
});

export const auditRoutes: FastifyPluginCallback<{ ctx: AppContext }> = (app, { ctx }, done) => {
  // Read-only: the audit log has no update or delete routes, by design.
  app.get(API_ROUTES.audit, { preHandler: requireRole(ctx, "admin") }, (request): AuditPage => {
    const query = parse(AuditQuerySchema, request.query);
    return ctx.audit.list(query);
  });

  /**
   * Every entry matching the filters (not only the rows loaded in the browser), streamed in pages,
   * capped at AUDIT_EXPORT_MAX_ROWS (XLSX: XLSX_MAX_ROWS). The export itself is audited.
   */
  app.get(API_ROUTES.auditExport, { preHandler: requireRole(ctx, "admin") }, (request, reply) => {
    const { format, ...filter } = parse(ExportQuerySchema, request.query);
    const cap = format === "xlsx" ? XLSX_MAX_ROWS : AUDIT_EXPORT_MAX_ROWS;
    const total = ctx.audit.count(filter);
    const rows = Math.min(total, cap);
    // Snapshot the newest id first so the export's own audit entry is not part of the export.
    const entries = ctx.audit.iterate(filter, cap);
    const first = entries.next();
    auditFor(
      ctx,
      request,
    )({
      action: "audit.export",
      result: "success",
      target: "audit",
      detail: {
        format,
        rows,
        truncated: total > cap,
        filters: Object.fromEntries(Object.entries(filter).filter(([, v]) => v !== undefined)),
      },
    });
    const names = new Map(ctx.inventory.listDevices().map((d) => [d.id, d.name]));
    const toRow = (entry: ExportRow["entry"]): ExportRow => ({
      entry,
      device: entry.deviceId === null ? "" : (names.get(entry.deviceId) ?? entry.deviceId),
    });
    function* all(): Generator<ExportRow> {
      if (first.done === true) return;
      yield toRow(first.value);
      for (const entry of entries) yield toRow(entry);
    }
    const stamp = new Date()
      .toISOString()
      .replace(/:/g, "-")
      .replace(/\.\d+Z$/, "Z");
    void reply
      .header("content-type", MIME_TYPES[format])
      .header(
        "content-disposition",
        `attachment; filename="pitikaconsole-audit-${stamp}.${FILE_EXTENSIONS[format]}"`,
      )
      .header("cache-control", "no-store")
      .header("x-export-rows", String(rows))
      .header("x-export-truncated", total > cap ? "true" : "false");

    if (format === "xlsx") return reply.send(buildXlsx([...all()]));

    function* lines(): Generator<string> {
      if (format === "csv") yield `\ufeff${csvHeader()}`;
      if (format === "json") yield "[\n";
      let isFirst = true;
      for (const row of all()) {
        switch (format) {
          case "csv":
            yield csvLine(row);
            break;
          case "json":
            yield jsonItem(row, isFirst);
            break;
          case "ndjson":
            yield ndjsonLine(row);
            break;
          case "syslog":
            yield syslogLine(row);
            break;
          case "cef":
            yield cefLine(row, SERVER_VERSION);
            break;
        }
        isFirst = false;
      }
      if (format === "json") yield isFirst ? "]\n" : "\n]\n";
    }
    // Batch small lines into larger chunks for the socket.
    function* chunks(): Generator<string> {
      let buffer = "";
      for (const line of lines()) {
        buffer += line;
        if (buffer.length >= 64 * 1024) {
          yield buffer;
          buffer = "";
        }
      }
      if (buffer !== "") yield buffer;
    }
    return reply.send(Readable.from(chunks()));
  });
  done();
};
