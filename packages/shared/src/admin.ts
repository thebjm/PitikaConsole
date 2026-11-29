import { z } from "zod";
import { RoleSchema } from "./schemas.js";

// Schemas for the admin-only Settings sections added with built-in HTTPS, AD/LDAP sign-in and
// audit export. Secrets (bind password, private key, .pfx password) are write-only: the server
// never returns them.

// ───────────────────────────── AD / LDAP ─────────────────────────────

export const LdapPresetSchema = z.enum(["ad", "openldap", "custom"]);
export type LdapPreset = z.infer<typeof LdapPresetSchema>;

/** ldap://host[:port] or ldaps://host[:port] (IPv6 in brackets), nothing else. */
export const LdapUrlSchema = z
  .string()
  .trim()
  .max(300)
  .regex(/^ldaps?:\/\/(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+)(:\d{1,5})?\/?$/, {
    error: "Use ldap://host:389 or ldaps://host:636",
  });

const DnSchema = z.string().trim().max(1024);
const AttributeSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z][A-Za-z0-9-]*$/, { error: "Not an LDAP attribute name" });

export const LdapGroupMappingSchema = z.object({
  /** Group DN (CN=Admins,OU=Groups,DC=corp,DC=local) or just its name (Admins). */
  group: z.string().trim().min(1).max(1024),
  role: RoleSchema,
});
export type LdapGroupMapping = z.infer<typeof LdapGroupMappingSchema>;

export const LdapConfigSchema = z.object({
  enabled: z.boolean(),
  preset: LdapPresetSchema,
  url: LdapUrlSchema.or(z.literal("")),
  /** Upgrade ldap:// with StartTLS before sending any password. */
  startTls: z.boolean(),
  /** Check the directory's certificate (turn off only for a lab). */
  verifyCertificate: z.boolean(),
  /** Extra CA certificate(s), PEM, for a private AD CS / LDAP CA. */
  caCertificate: z
    .string()
    .max(64 * 1024)
    .nullable(),
  /** Service account used to look users up; empty = anonymous search. */
  bindDn: DnSchema,
  userBaseDn: DnSchema,
  /** Must contain {username}; the typed name is escaped before it is inserted. */
  userFilter: z
    .string()
    .trim()
    .max(1024)
    .refine((value) => value === "" || value.includes("{username}"), {
      error: "The filter must contain {username}",
    }),
  /** Attribute whose value becomes the PitikaConsole username. */
  usernameAttribute: AttributeSchema,
  groupAttribute: AttributeSchema,
  /** Active Directory: also count nested group membership (LDAP_MATCHING_RULE_IN_CHAIN). */
  nestedGroups: z.boolean(),
  groupMappings: z.array(LdapGroupMappingSchema).max(50),
  /** first = first matching mapping wins; highest = the most privileged match wins. */
  matchMode: z.enum(["first", "highest"]),
  /** Role for a user in no mapped group, or deny sign-in. Admin is never a default. */
  noMatchRole: z.enum(["deny", "viewer", "operator"]),
});
export type LdapConfig = z.infer<typeof LdapConfigSchema>;

export const LDAP_PRESETS: Record<
  Exclude<LdapPreset, "custom">,
  Pick<LdapConfig, "userFilter" | "usernameAttribute" | "groupAttribute" | "nestedGroups">
> = {
  ad: {
    userFilter:
      "(&(objectCategory=person)(objectClass=user)(|(sAMAccountName={username})(userPrincipalName={username})))",
    usernameAttribute: "sAMAccountName",
    groupAttribute: "memberOf",
    nestedGroups: true,
  },
  openldap: {
    userFilter: "(&(objectClass=inetOrgPerson)(uid={username}))",
    usernameAttribute: "uid",
    groupAttribute: "memberOf",
    nestedGroups: false,
  },
};

export const DEFAULT_LDAP_CONFIG: LdapConfig = {
  enabled: false,
  preset: "ad",
  url: "",
  startTls: false,
  verifyCertificate: true,
  caCertificate: null,
  bindDn: "",
  userBaseDn: "",
  ...LDAP_PRESETS.ad,
  groupMappings: [],
  matchMode: "highest",
  noMatchRole: "deny",
};

/** Checks that only make sense on the whole config (used when saving and testing). */
export function ldapConfigProblems(config: LdapConfig): string[] {
  const problems: string[] = [];
  if (config.url.startsWith("ldaps://") && config.startTls) {
    problems.push("Use either ldaps:// or StartTLS, not both");
  }
  if (config.enabled) {
    if (config.url === "") problems.push("Server URL is required");
    if (config.userBaseDn === "") problems.push("User search base is required");
    if (config.userFilter === "") problems.push("User filter is required");
  }
  return problems;
}

export const LdapSettingsResponseSchema = z.object({
  config: LdapConfigSchema,
  /** A bind password is stored (the value itself is never sent back). */
  bindPasswordSet: z.boolean(),
  /** The connection would send passwords in clear text (ldap:// without StartTLS). */
  insecureTransport: z.boolean(),
});
export type LdapSettingsResponse = z.infer<typeof LdapSettingsResponseSchema>;

const BindPasswordSchema = z.string().max(1024);

export const UpdateLdapSettingsRequestSchema = z.object({
  config: LdapConfigSchema.partial().optional(),
  /** New bind password; null clears it; omit to keep the stored one. */
  bindPassword: BindPasswordSchema.nullable().optional(),
});
export type UpdateLdapSettingsRequest = z.input<typeof UpdateLdapSettingsRequestSchema>;

export const LdapTestRequestSchema = z.object({
  /** Unsaved changes to test (merged over the saved settings). */
  config: LdapConfigSchema.partial().optional(),
  bindPassword: BindPasswordSchema.optional(),
});
export type LdapTestRequest = z.input<typeof LdapTestRequestSchema>;

export const LdapUserTestRequestSchema = LdapTestRequestSchema.extend({
  username: z.string().trim().min(1).max(256),
  password: z.string().min(1).max(1024),
});
export type LdapUserTestRequest = z.input<typeof LdapUserTestRequestSchema>;

export const LdapTestStepSchema = z.object({
  step: z.string(),
  ok: z.boolean(),
  message: z.string(),
  ms: z.number().int().nonnegative(),
});

export const LdapTestResultSchema = z.object({
  ok: z.boolean(),
  message: z.string(),
  steps: z.array(LdapTestStepSchema),
  user: z
    .object({
      dn: z.string(),
      username: z.string(),
      groups: z.array(z.string()),
      /** Role this user would get; null = sign-in denied. */
      role: RoleSchema.nullable(),
      matchedGroup: z.string().nullable(),
      disabled: z.boolean(),
    })
    .optional(),
});
export type LdapTestResult = z.infer<typeof LdapTestResultSchema>;

// ───────────────────────────── HTTPS certificate ─────────────────────────────

export const TlsCertificateInfoSchema = z.object({
  source: z.enum(["uploaded", "self-signed"]),
  format: z.enum(["pem", "pfx"]),
  subject: z.string(),
  issuer: z.string(),
  sans: z.array(z.string()),
  validFrom: z.string(),
  validTo: z.string(),
  daysLeft: z.number().int(),
  expired: z.boolean(),
  selfSigned: z.boolean(),
  serialNumber: z.string(),
  fingerprintSha256: z.string(),
  keyType: z.string(),
  chainLength: z.number().int().min(1),
});
export type TlsCertificateInfo = z.infer<typeof TlsCertificateInfoSchema>;

export const TlsStatusSchema = z.object({
  /** The server itself serves HTTPS (PITIKA_TLS=on); otherwise a proxy or dev server does. */
  enabled: z.boolean(),
  certificate: TlsCertificateInfoSchema.nullable(),
  /** Extra names for the self-signed certificate (PITIKA_TLS_SAN). */
  configuredSans: z.array(z.string()),
  httpRedirectPort: z.number().int().nullable(),
});
export type TlsStatus = z.infer<typeof TlsStatusSchema>;

const PemTextSchema = z.string().max(256 * 1024);

export const UploadCertificateRequestSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("pem"),
    /** Server certificate, optionally followed by its intermediates. */
    certificate: PemTextSchema.min(1),
    privateKey: PemTextSchema.min(1),
    /** Intermediate certificates, if not already appended to `certificate`. */
    chain: PemTextSchema.optional(),
    /** Only for an encrypted private key. */
    passphrase: z.string().max(1024).optional(),
  }),
  z.object({
    kind: z.literal("pfx"),
    /** The .pfx / .p12 file, base64. */
    pfxBase64: z
      .string()
      .min(4)
      .max(512 * 1024)
      .regex(/^[A-Za-z0-9+/=\s]+$/, { error: "Not base64" }),
    passphrase: z.string().max(1024),
  }),
]);
export type UploadCertificateRequest = z.input<typeof UploadCertificateRequestSchema>;

// ───────────────────────────── Audit export ─────────────────────────────

export const AUDIT_EXPORT_FORMATS = ["csv", "json", "ndjson", "xlsx", "syslog", "cef"] as const;
export const AuditExportFormatSchema = z.enum(AUDIT_EXPORT_FORMATS);
export type AuditExportFormat = z.infer<typeof AuditExportFormatSchema>;

export const AUDIT_EXPORT_LABELS: Record<AuditExportFormat, string> = {
  csv: "CSV (spreadsheet)",
  json: "JSON",
  ndjson: "NDJSON (one JSON object per line)",
  xlsx: "Excel (.xlsx)",
  syslog: "Syslog (RFC 5424)",
  cef: "CEF (ArcSight / SIEM)",
};

/** Most rows one export returns; narrow the filters for more. */
export const AUDIT_EXPORT_MAX_ROWS = 100_000;
