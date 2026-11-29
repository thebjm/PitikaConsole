import { z } from "zod";
import { IdSchema, TimestampSchema } from "./domain.js";
import { ipv4ToInt } from "./discovery.js";

// ───────────────────────────── Vulnerability scan (Nuclei) ─────────────────────────────
//
// The server runs the open-source Nuclei engine (MIT, ProjectDiscovery) with the official,
// signed nuclei-templates (MIT) bundled in the image, against devices the caller may access or
// addresses from a discovery scan. Private ranges only unless an admin allows public ones (the
// discovery switch). Intrusive / DoS / fuzzing checks are always left out unless an admin allows
// them and the person starting the scan ticks them for that scan.

export const VULN_SEVERITIES = ["critical", "high", "medium", "low", "info", "unknown"] as const;
export const VulnSeveritySchema = z.enum(VULN_SEVERITIES);
export type VulnSeverity = z.infer<typeof VulnSeveritySchema>;

/** Severities a scan may select (Nuclei's -severity values). */
export const SelectableSeveritySchema = z.enum(["critical", "high", "medium", "low", "info"]);
export type SelectableSeverity = z.infer<typeof SelectableSeveritySchema>;

/**
 * Quick: high + critical only. Standard: low and up. Custom: choose severities and tags.
 * Every profile leaves out the checks in VULN_ALWAYS_EXCLUDED_TAGS unless intrusive checks are
 * explicitly allowed for the scan.
 */
export const VulnProfileSchema = z.enum(["quick", "standard", "custom"]);
export type VulnProfile = z.infer<typeof VulnProfileSchema>;

export const VULN_PROFILE_LABELS: Record<VulnProfile, string> = {
  quick: "Quick — high and critical (known CVEs, exposures, default logins)",
  standard: "Standard — low to critical",
  custom: "Custom — choose severities and tags",
};

export const VULN_PROFILE_SEVERITIES: Record<
  Exclude<VulnProfile, "custom">,
  readonly SelectableSeverity[]
> = {
  quick: ["critical", "high"],
  standard: ["critical", "high", "medium", "low"],
};

/** Template tags that can disrupt or hammer a device: never run unless allowed per scan. */
export const VULN_INTRUSIVE_TAGS = [
  "dos",
  "fuzz",
  "fuzzing",
  "intrusive",
  "brute-force",
  "bruteforce",
] as const;

/** Tag names as Nuclei accepts them; also keeps anything odd out of the argument list. */
export const VulnTagSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9][a-z0-9._-]{0,47}$/, {
    error: "Tags are letters, digits, dot, dash or underscore",
  });

export const VULN_MAX_TARGETS = 64;
export const VULN_MAX_PORTS_PER_TARGET = 32;

export const VulnTargetInputSchema = z.discriminatedUnion("kind", [
  /** An inventory device: its host, plus the ports of its saved connections. */
  z.object({ kind: z.literal("device"), deviceId: IdSchema }),
  /** An address from a discovery scan (IPv4 only), with the ports that answered. */
  z.object({
    kind: z.literal("address"),
    host: z
      .string()
      .trim()
          .refine((v) => ipv4ToInt(v) !== null, { error: "Enter an IPv4 address" }),
    ports: z
      .array(z.number().int().min(1).max(65535))
      .max(VULN_MAX_PORTS_PER_TARGET)
      .default([]),
  }),
]);
export type VulnTargetInput = z.input<typeof VulnTargetInputSchema>;

export const StartVulnScanRequestSchema = z.object({
  targets: z.array(VulnTargetInputSchema).min(1).max(VULN_MAX_TARGETS),
  profile: VulnProfileSchema.default("quick"),
  /** Custom profile only. */
  severities: z.array(SelectableSeveritySchema).min(1).max(5).optional(),
  /** Custom profile only: run only templates with one of these tags (empty = all). */
  tags: z.array(VulnTagSchema).max(20).default([]),
  /** Extra tags to leave out (on top of the always-excluded intrusive ones). */
  excludeTags: z.array(VulnTagSchema).max(20).default([]),
  /** Run DoS / fuzzing / brute-force / intrusive checks too. Needs the admin setting. */
  includeIntrusive: z.boolean().default(false),
  /** Requests per second across the whole scan. */
  rateLimit: z.number().int().min(1).max(500).optional(),
  /** Templates run in parallel. */
  concurrency: z.number().int().min(1).max(50).optional(),
  /** Per-request timeout. */
  timeoutSeconds: z.number().int().min(2).max(30).default(6),
  /** The whole scan is stopped after this long. */
  maxMinutes: z.number().int().min(5).max(720).default(120),
  /** The person starting the scan confirms they own or are authorised to test the targets. */
  authorised: z.literal(true, {
    error: "Confirm that you own these devices or are authorised to test them",
  }),
});
export type StartVulnScanRequest = z.input<typeof StartVulnScanRequestSchema>;

export const VulnScanStateSchema = z.enum([
  "running",
  "done",
  "cancelled",
  "failed",
  /** The server stopped while the scan was running. */
  "interrupted",
]);
export type VulnScanState = z.infer<typeof VulnScanStateSchema>;

export const VulnSeverityCountsSchema = z.object({
  critical: z.number().int(),
  high: z.number().int(),
  medium: z.number().int(),
  low: z.number().int(),
  info: z.number().int(),
  unknown: z.number().int(),
});
export type VulnSeverityCounts = z.infer<typeof VulnSeverityCountsSchema>;

export function emptySeverityCounts(): VulnSeverityCounts {
  return { critical: 0, high: 0, medium: 0, low: 0, info: 0, unknown: 0 };
}

export const VulnScanTargetSchema = z.object({
  /** What the user picked: a device name or an address. */
  label: z.string(),
  deviceId: IdSchema.nullable(),
  /** The address actually scanned (a device's host name is resolved first). */
  address: z.string(),
  ports: z.array(z.number().int()),
});
export type VulnScanTarget = z.infer<typeof VulnScanTargetSchema>;

export const VulnScanSchema = z.object({
  id: IdSchema,
  userId: IdSchema,
  username: z.string(),
  profile: VulnProfileSchema,
  severities: z.array(SelectableSeveritySchema),
  tags: z.array(z.string()),
  excludeTags: z.array(z.string()),
  includeIntrusive: z.boolean(),
  rateLimit: z.number().int(),
  concurrency: z.number().int(),
  targets: z.array(VulnScanTargetSchema),
  state: VulnScanStateSchema,
  /** "loading": the engine is reading its checks; "scanning": requests are going out. */
  phase: z.enum(["loading", "scanning", "done"]),
  percent: z.number().int().min(0).max(100),
  requests: z.number().int(),
  totalRequests: z.number().int(),
  counts: VulnSeverityCountsSchema,
  engineVersion: z.string().nullable(),
  templatesVersion: z.string().nullable(),
  startedAt: TimestampSchema,
  finishedAt: TimestampSchema.nullable(),
  error: z.string().nullable(),
});
export type VulnScan = z.infer<typeof VulnScanSchema>;

export const VulnFindingSchema = z.object({
  id: IdSchema,
  scanId: IdSchema,
  severity: VulnSeveritySchema,
  templateId: z.string(),
  name: z.string(),
  /** Template protocol: http, tcp (network), ssl, javascript... */
  type: z.string(),
  host: z.string(),
  port: z.number().int().nullable(),
  matchedAt: z.string(),
  matcherName: z.string().nullable(),
  cveIds: z.array(z.string()),
  cweIds: z.array(z.string()),
  cvssScore: z.number().nullable(),
  description: z.string().nullable(),
  remediation: z.string().nullable(),
  references: z.array(z.string()),
  tags: z.array(z.string()),
  /** Values the check pulled out of the response (e.g. a version), shortened. */
  extracted: z.array(z.string()),
  foundAt: TimestampSchema,
});
export type VulnFinding = z.infer<typeof VulnFindingSchema>;

export const VulnScanDetailSchema = VulnScanSchema.extend({
  findings: z.array(VulnFindingSchema),
  /** True when more findings exist than were returned (see VULN_MAX_FINDINGS_RETURNED). */
  findingsTruncated: z.boolean(),
});
export type VulnScanDetail = z.infer<typeof VulnScanDetailSchema>;

export const VulnScanListSchema = z.object({ items: z.array(VulnScanSchema) });

/** Findings kept per scan; the engine is stopped when a scan reaches this many. */
export const VULN_MAX_FINDINGS = 5000;
export const VULN_MAX_FINDINGS_RETURNED = 2000;

export const VulnSettingsSchema = z.object({
  /** Admin switch: lets a scan opt into DoS / fuzzing / brute-force / intrusive checks. */
  allowIntrusive: z.boolean(),
  /** Admin switch: allows "Update checks now" to download the newest templates from GitHub. */
  onlineUpdates: z.boolean(),
  /** Defaults offered in the form. */
  defaultRateLimit: z.number().int().min(1).max(500),
  defaultConcurrency: z.number().int().min(1).max(50),
  /** Finished scans and their findings are deleted after this many days. */
  retentionDays: z.number().int().min(1).max(3650),
});
export type VulnSettings = z.infer<typeof VulnSettingsSchema>;

export const DEFAULT_VULN_SETTINGS: VulnSettings = {
  allowIntrusive: false,
  onlineUpdates: false,
  defaultRateLimit: 50,
  defaultConcurrency: 10,
  retentionDays: 180,
};

export function normalizeVulnSettings(value: unknown): VulnSettings {
  const source = typeof value === "object" && value !== null ? value : {};
  const merged = { ...DEFAULT_VULN_SETTINGS, ...(source as Record<string, unknown>) };
  const parsed = VulnSettingsSchema.safeParse(merged);
  return parsed.success ? parsed.data : { ...DEFAULT_VULN_SETTINGS };
}

export const UpdateVulnSettingsRequestSchema = VulnSettingsSchema.partial();
export type UpdateVulnSettingsRequest = z.infer<typeof UpdateVulnSettingsRequestSchema>;

export const VulnTemplatesSourceSchema = z.enum(["bundled", "downloaded", "uploaded"]);

export const VulnEngineStatusSchema = z.object({
  available: z.boolean(),
  /** Why it isn't available and how to fix it. */
  hint: z.string().nullable(),
  engineVersion: z.string().nullable(),
  templatesVersion: z.string().nullable(),
  templatesSource: VulnTemplatesSourceSchema.nullable(),
  templatesInstalledAt: TimestampSchema.nullable(),
  /** A template update / upload is being installed. */
  updating: z.boolean(),
  settings: VulnSettingsSchema,
  /** The discovery switch, which also governs vulnerability-scan targets. */
  allowPublicTargets: z.boolean(),
});
export type VulnEngineStatus = z.infer<typeof VulnEngineStatusSchema>;

/** Largest template archive accepted for an offline update. */
export const VULN_TEMPLATES_MAX_UPLOAD_BYTES = 200 * 1024 * 1024;

export const VULN_EXPORT_FORMATS = ["csv", "json", "html"] as const;
export const VulnExportFormatSchema = z.enum(VULN_EXPORT_FORMATS);
export type VulnExportFormat = z.infer<typeof VulnExportFormatSchema>;

/** Sort order for findings: most severe first. */
export function severityRank(severity: VulnSeverity): number {
  return VULN_SEVERITIES.indexOf(severity);
}

/** Severities and tags a request resolves to (shared by server, UI preview and tests). */
export function resolveVulnSelection(request: {
  profile: VulnProfile;
  severities?: readonly SelectableSeverity[] | undefined;
  tags?: readonly string[] | undefined;
  excludeTags?: readonly string[] | undefined;
  includeIntrusive?: boolean | undefined;
}): { severities: SelectableSeverity[]; tags: string[]; excludeTags: string[] } {
  const severities =
    request.profile === "custom"
      ? [...new Set(request.severities ?? VULN_PROFILE_SEVERITIES.standard)]
      : [...VULN_PROFILE_SEVERITIES[request.profile]];
  const tags = request.profile === "custom" ? [...new Set(request.tags ?? [])] : [];
  const intrusive = new Set<string>(VULN_INTRUSIVE_TAGS);
  // Tags asked for that are intrusive only count when intrusive checks are included.
  const allowedTags = request.includeIntrusive ? tags : tags.filter((t) => !intrusive.has(t));
  const exclude = new Set(request.excludeTags ?? []);
  if (!request.includeIntrusive) for (const tag of VULN_INTRUSIVE_TAGS) exclude.add(tag);
  return {
    severities: VULN_SEVERITIES.filter((s): s is SelectableSeverity =>
      (severities as string[]).includes(s),
    ),
    tags: allowedTags,
    excludeTags: [...exclude],
  };
}
