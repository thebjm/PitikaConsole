import { z } from "zod";
import { IdSchema, OsTypeSchema } from "./domain.js";
import { ProtocolSchema } from "./schemas.js";
import type { Protocol } from "./schemas.js";

// ───────────────────────────── Importers (Phase 6) ─────────────────────────────
//
// Import never creates credentials and never reads a password: files are parsed for hosts,
// protocols, ports, folders and usernames only. A username is kept so a saved credential can be
// attached: the preview pre-selects an existing credential when exactly one has that username,
// otherwise the username is written into the device notes.

export const IMPORT_FORMATS = [
  "csv",
  "ssh-config",
  "mremoteng",
  "remmina",
  "putty-reg",
  "guacamole-xml",
] as const;
export const ImportFormatSchema = z.enum(IMPORT_FORMATS);
export type ImportFormat = z.infer<typeof ImportFormatSchema>;

export const IMPORT_FORMAT_LABELS: Record<ImportFormat, string> = {
  csv: "CSV (PitikaConsole columns)",
  "ssh-config": "OpenSSH ~/.ssh/config",
  mremoteng: "mRemoteNG confCons.xml",
  remmina: "Remmina .remmina files",
  "putty-reg": "PuTTY sessions (.reg export)",
  "guacamole-xml": "Guacamole user-mapping.xml",
};

/** Most devices one commit may create. */
export const IMPORT_MAX_DEVICES = 500;
/** Most bytes of file text one preview may send (all files together). */
export const IMPORT_MAX_TEXT_BYTES = 4 * 1024 * 1024;

/** CSV columns, in order. One row per connection; rows with the same name + host form one device. */
export const CSV_COLUMNS = [
  "name",
  "host",
  "group",
  "os_type",
  "tags",
  "favorite",
  "notes",
  "protocol",
  "port",
  "username",
  "options_json",
] as const;

export const CSV_TEMPLATE = [
  CSV_COLUMNS.join(","),
  "web-01,192.168.1.10,Servers,linux,prod;web,false,Main web server,ssh,22,admin,",
  'web-01,192.168.1.10,Servers,linux,prod;web,false,Main web server,web,443,,"{""scheme"":""https"",""startPage"":""/""}"',
  "desk-pc,192.168.1.20,Office,windows,,true,,rdp,3389,bob,",
  "switch-1,192.168.1.2,Network,network,,false,,telnet,23,,",
  "",
].join("\r\n");

export const ImportConnectionSchema = z.object({
  protocol: ProtocolSchema,
  port: z.number().int().min(1).max(65535).nullable().default(null),
  options: z.record(z.string(), z.unknown()).default({}),
  /** Login name from the file. Never a password. */
  username: z.string().trim().max(128).nullable().default(null),
  /** An existing saved credential to attach (metadata reference only). */
  credentialId: IdSchema.nullable().default(null),
});
export type ImportConnection = z.output<typeof ImportConnectionSchema>;

export const ImportCandidateSchema = z.object({
  name: z.string().trim().min(1).max(128),
  host: z.string().trim().min(1).max(253),
  /** Group name (created when missing). Folders are flattened to "Parent / Child". */
  group: z.string().trim().max(64).nullable().default(null),
  osType: OsTypeSchema.default("other"),
  tags: z.array(z.string().max(32)).max(32).default([]),
  favorite: z.boolean().default(false),
  notes: z.string().max(10_000).nullable().default(null),
  connections: z.array(ImportConnectionSchema).max(32).default([]),
  /** Where the row came from, e.g. "hosts.csv line 4". Shown in the preview only. */
  source: z.string().max(200).default(""),
});
export type ImportCandidate = z.output<typeof ImportCandidateSchema>;
export type ImportCandidateInput = z.input<typeof ImportCandidateSchema>;

export const ImportFileSchema = z.object({
  name: z.string().trim().min(1).max(255),
  text: z.string().max(IMPORT_MAX_TEXT_BYTES),
});

export const ImportPreviewRequestSchema = z.object({
  format: ImportFormatSchema,
  files: z.array(ImportFileSchema).min(1).max(200),
});
export type ImportPreviewRequest = z.input<typeof ImportPreviewRequestSchema>;

export const ImportPreviewRowSchema = ImportCandidateSchema.extend({
  /** Plain strings here: a row with an empty or invalid host is still shown, with its errors. */
  name: z.string(),
  host: z.string(),
  key: z.string(),
  /** Problems that block this row (it cannot be imported as it is). */
  errors: z.array(z.string()),
  warnings: z.array(z.string()),
  /** An inventory device with the same host and name (case-insensitive). */
  duplicateOf: z.object({ id: IdSchema, name: z.string() }).nullable(),
  /** An earlier row in this import has the same host and name. */
  duplicateInImport: z.boolean(),
});
export type ImportPreviewRow = z.infer<typeof ImportPreviewRowSchema>;

export const ImportPreviewResponseSchema = z.object({
  format: ImportFormatSchema,
  rows: z.array(ImportPreviewRowSchema),
  /** Passwords seen in the files and deliberately not imported. */
  skippedPasswords: z.number().int(),
  notices: z.array(z.string()),
});
export type ImportPreviewResponse = z.infer<typeof ImportPreviewResponseSchema>;

export const ImportSourceSchema = z.enum([...IMPORT_FORMATS, "discovery"]);
export type ImportSource = z.infer<typeof ImportSourceSchema>;

export const ImportCommitRequestSchema = z.object({
  source: ImportSourceSchema,
  /** Validate and report what would happen without writing anything. */
  dryRun: z.boolean().default(false),
  /** Group for devices whose row names none. */
  defaultGroupId: IdSchema.nullable().default(null),
  /** Skip rows whose host + name already exist (default). False imports them as extra devices. */
  skipDuplicates: z.boolean().default(true),
  devices: z.array(ImportCandidateSchema).min(1).max(IMPORT_MAX_DEVICES),
});
export type ImportCommitRequest = z.input<typeof ImportCommitRequestSchema>;

export const ImportCommitResponseSchema = z.object({
  dryRun: z.boolean(),
  created: z.array(z.object({ id: IdSchema.nullable(), name: z.string(), host: z.string() })),
  skipped: z.array(z.object({ name: z.string(), host: z.string(), reason: z.string() })),
  groupsCreated: z.array(z.string()),
});
export type ImportCommitResponse = z.infer<typeof ImportCommitResponseSchema>;

/** Identity used for de-duplication: host + name, case-insensitive. */
export function importIdentity(name: string, host: string): string {
  return `${host.trim().toLowerCase()}\u0000${name.trim().toLowerCase()}`;
}

/**
 * Options safe to carry between servers: drops the recording flag (admin-only), references to
 * other saved objects (connection / credential ids) and nothing else. Used by the CSV export and
 * by every importer.
 */
export function portableOptions(
  protocol: Protocol,
  options: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(options)) {
    if (key === "record" || key === "sshConnectionId") continue;
    if (protocol === "ssh" && key === "jumpHost") {
      if (typeof value !== "object" || value === null || "connectionId" in value) continue;
      const rest: Record<string, unknown> = { ...(value as Record<string, unknown>) };
      delete rest.credentialId;
      result.jumpHost = rest;
      continue;
    }
    result[key] = value;
  }
  return result;
}
