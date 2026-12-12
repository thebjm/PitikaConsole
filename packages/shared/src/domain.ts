import { z } from "zod";
import { ProtocolSchema, RoleSchema } from "./schemas.js";
import type { Protocol } from "./schemas.js";

// ───────────────────────────── Primitives ─────────────────────────────

/** "active" when this user may see and use shared credentials (see sharedVaultAccess). */
export function sharedAccessOf(
  vaultAccess: "none" | "active" | "must_change" | "pending" | undefined,
): "none" | "active" | "pending" {
  if (vaultAccess === "active" || vaultAccess === "must_change") return "active";
  return vaultAccess === "pending" ? "pending" : "none";
}

export const IdSchema = z.uuid();
export const TimestampSchema = z.iso.datetime();

export const USERNAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{2,63}$/;
export const UsernameSchema = z.string().trim().regex(USERNAME_PATTERN, {
  error: "3–64 characters: letters, digits, dot, dash or underscore; start with a letter or digit",
});

export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 1024;

/** Passwords that pass the length rule but are still trivially guessable. */
const COMMON_PASSWORDS = new Set([
  "123456789012",
  "password1234",
  "passwordpassword",
  "qwertyuiopas",
  "administrator",
  "changemechangeme",
  "letmeinletmein",
  "pitikaconsole",
  "pitikaconsole1",
]);

export interface PasswordProblem {
  message: string;
}

/**
 * Strength rules shared by the server (authoritative) and the UI (instant feedback):
 * at least 12 characters, at least 3 distinct character classes or 16+ characters,
 * not built around the username, not on the small common-password list.
 */
export function checkPasswordStrength(password: string, username?: string): PasswordProblem[] {
  const problems: PasswordProblem[] = [];
  if (password.length < PASSWORD_MIN_LENGTH) {
    problems.push({ message: `Use at least ${PASSWORD_MIN_LENGTH} characters` });
  }
  if (password.length > PASSWORD_MAX_LENGTH) {
    problems.push({ message: `Use at most ${PASSWORD_MAX_LENGTH} characters` });
  }
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^a-zA-Z0-9]/].filter((re) => re.test(password));
  if (password.length < 16 && classes.length < 3) {
    problems.push({
      message:
        "Mix at least three of: lower case, upper case, digits, symbols (or use 16+ characters)",
    });
  }
  if (new Set(password).size < 5) {
    problems.push({ message: "Use more distinct characters" });
  }
  if (username !== undefined && username.length >= 3) {
    if (password.toLowerCase().includes(username.toLowerCase())) {
      problems.push({ message: "Do not include the username" });
    }
  }
  if (COMMON_PASSWORDS.has(password.toLowerCase())) {
    problems.push({ message: "This password is too common" });
  }
  return problems;
}

export const PasswordSchema = z.string().min(1).max(PASSWORD_MAX_LENGTH);

// Hostname (RFC 1123 labels), IPv4, or IPv6 (optionally in brackets).
const HOSTNAME =
  /^(?=.{1,253}$)([a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)(\.[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*\.?$/;
const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const IPV6 = /^\[?[0-9a-fA-F:.]{2,45}(%[a-zA-Z0-9._-]+)?\]?$/;

export function isValidHost(value: string): boolean {
  if (IPV4.test(value)) return true;
  if (value.includes(":")) return IPV6.test(value) && value.replace(/[[\]]/g, "").includes(":");
  return HOSTNAME.test(value);
}

export const HostSchema = z
  .string()
  .trim()
  .min(1)
  .max(253)
  .refine(isValidHost, { error: "Enter a hostname, IPv4 or IPv6 address" });

export const PortSchema = z.number().int().min(1).max(65535);

export const TagSchema = z
  .string()
  .trim()
  .min(1)
  .max(32)
  .regex(/^[\p{L}\p{N}._:/-]+$/u, { error: "Tags use letters, digits and . _ : / - only" })
  .transform((tag) => tag.toLowerCase());

export const TagsSchema = z
  .array(TagSchema)
  .max(32)
  .transform((tags) => [...new Set(tags)].sort());

export const OsTypeSchema = z.enum(["linux", "windows", "macos", "bsd", "network", "iot", "other"]);
export type OsType = z.infer<typeof OsTypeSchema>;

// ───────────────────────────── Setup & auth ─────────────────────────────

export const SetupStatusSchema = z.object({
  setupComplete: z.boolean(),
  /** E-mail is set up, so the sign-in screen offers "Forgot password?" (local accounts). */
  passwordResetAvailable: z.boolean().optional(),
});
export type SetupStatus = z.infer<typeof SetupStatusSchema>;

export const SetupRequestSchema = z.object({
  username: UsernameSchema,
  password: PasswordSchema,
  masterPassword: PasswordSchema,
  /**
   * The first admin's e-mail. When given, this account becomes the superuser (organisation head),
   * who can also sign in with the e-mail address. The setup wizard always asks for it.
   */
  email: z
    .string()
    .trim()
    .max(254)
    .regex(/^[^\s@]+@[^\s@]+$/, { error: "Enter a valid e-mail address" })
    .optional(),
});
export type SetupRequest = z.infer<typeof SetupRequestSchema>;

export const LoginRequestSchema = z.object({
  /** Username, or the e-mail address of an account that has one (the superuser always does). */
  username: z.string().trim().min(1).max(254),
  password: PasswordSchema,
});
export type LoginRequest = z.infer<typeof LoginRequestSchema>;

export const TotpCodeSchema = z
  .string()
  .trim()
  .regex(/^\d{6}$/, { error: "Enter the 6-digit code" });

export const MfaCodeRequestSchema = z.object({ code: TotpCodeSchema });
export type MfaCodeRequest = z.infer<typeof MfaCodeRequestSchema>;

/**
 * Where a browser session stands:
 * - `mfa_pending`: password accepted, TOTP code still required.
 * - `mfa_enrollment_required`: signed in, but must enrol TOTP before anything else.
 * - `authenticated`: full access for the user's role.
 */
export const SessionStateSchema = z.enum([
  "mfa_pending",
  "mfa_enrollment_required",
  "authenticated",
]);
export type SessionState = z.infer<typeof SessionStateSchema>;

export const UserSchema = z.object({
  id: IdSchema,
  username: z.string(),
  role: RoleSchema,
  mfaEnabled: z.boolean(),
  disabled: z.boolean(),
  /** "ldap" users sign in with their directory password; absent means "local". */
  source: z.enum(["local", "ldap"]).optional(),
  createdAt: TimestampSchema,
  lastLoginAt: TimestampSchema.nullable(),
  email: z.string().nullable().optional(),
  /** The organisation head: one account, signs in with e-mail too, cannot be managed by admins. */
  isSuperuser: z.boolean().optional(),
  /** Must choose a new sign-in password before doing anything else. */
  passwordChangeRequired: z.boolean().optional(),
  /** Own vault master password: none, active, or a temporary one that must be changed. */
  vaultAccess: z.enum(["none", "active", "must_change", "pending"]).optional(),
  /**
   * Shared vault access, simplified: "active" = may use the shared credentials (Shared password
   * sign-in, the Shared credentials page); "pending" = given, taken up at the next unlock.
   * Only the superuser gives or removes it.
   */
  sharedVaultAccess: z.enum(["none", "active", "pending"]).optional(),
  /** Their personal vault: none yet, active, or a temporary master password to change. */
  personalVault: z.enum(["none", "active", "must_change"]).optional(),
  /** Temporarily locked after too many wrong passwords. */
  locked: z.boolean().optional(),
  recoveryCodesRemaining: z.number().int().nonnegative().optional(),
  /** The 2FA policy makes an authenticator compulsory for this user (Settings → 2FA policy). */
  mfaRequired: z.boolean().optional(),
  /** This user's 2FA rule: required, optional (they decide) or off (never asked for a code). */
  mfaRequirement: z.enum(["required", "optional", "off"]).optional(),
});
export type User = z.infer<typeof UserSchema>;

/** Returned by every call that creates or rotates a session (setup, login, MFA steps). */
export const LoginResponseSchema = z.object({
  state: SessionStateSchema,
  csrfToken: z.string().min(16),
  /** Only after enrolling an authenticator: 10 single-use recovery codes, shown once. */
  recoveryCodes: z.array(z.string()).optional(),
});
export type LoginResponse = z.infer<typeof LoginResponseSchema>;

export const MeResponseSchema = z.object({
  state: SessionStateSchema,
  user: UserSchema,
  csrfToken: z.string().min(16),
  /** True when the 2FA policy is "Required for everyone". */
  mfaRequiredForAll: z.boolean(),
  /** False until an organisation head (superuser) has been designated. */
  superuserExists: z.boolean().optional(),
  /** Password rules in force, for live hints in password fields. */
  passwordPolicies: z
    .object({
      login: z.enum(["strong", "moderate", "weak", "none"]),
      master: z.enum(["strong", "moderate", "weak", "none"]),
    })
    .optional(),
});
export type MeResponse = z.infer<typeof MeResponseSchema>;

export const MfaEnrollResponseSchema = z.object({
  otpauthUri: z.string().startsWith("otpauth://totp/"),
  secret: z.string().regex(/^[A-Z2-7]+$/),
  qrSvgDataUrl: z.string().startsWith("data:image/svg+xml"),
});
export type MfaEnrollResponse = z.infer<typeof MfaEnrollResponseSchema>;

// ───────────────────────────── Users ─────────────────────────────

export const CreateUserRequestSchema = z.object({
  username: UsernameSchema,
  password: PasswordSchema,
  role: RoleSchema,
  email: z
    .string()
    .trim()
    .max(254)
    .regex(/^[^\s@]+@[^\s@]+$/, { error: "Enter a valid e-mail address" })
    .nullable()
    .optional(),
  /** Ask the user to choose their own password at first sign-in. */
  mustChangePassword: z.boolean().optional(),
});
export type CreateUserRequest = z.infer<typeof CreateUserRequestSchema>;

export const UpdateUserRequestSchema = z
  .object({
    role: RoleSchema.optional(),
    disabled: z.boolean().optional(),
    password: PasswordSchema.optional(),
    resetMfa: z.literal(true).optional(),
    email: z
      .string()
      .trim()
      .max(254)
      .regex(/^[^\s@]+@[^\s@]+$/, { error: "Enter a valid e-mail address" })
      .nullable()
      .optional(),
    /** Clear a temporary lock after too many wrong passwords. */
    unlock: z.literal(true).optional(),
    mustChangePassword: z.boolean().optional(),
  })
  .refine((value) => Object.values(value).some((field) => field !== undefined), {
    error: "Nothing to update",
  });
export type UpdateUserRequest = z.infer<typeof UpdateUserRequestSchema>;

export const UserListSchema = z.object({ items: z.array(UserSchema) });

// ───────────────────────────── Vault ─────────────────────────────

export const VaultStatusSchema = z.object({
  initialized: z.boolean(),
  locked: z.boolean(),
  idleTimeoutSeconds: z.number().int().nonnegative(),
  /** When the vault will auto-lock if nothing touches it; null while locked. */
  autoLockAt: TimestampSchema.nullable(),
  /**
   * This user's own master password: "none" (ask the superuser or an admin for access),
   * "active", or "must_change" (a temporary one: choose a new one when unlocking).
   * Unlocking applies to this browser session only.
   */
  access: z.enum(["none", "active", "must_change", "pending"]).optional(),
  /** This user's personal vault (their own logins, nobody else can open it). */
  personal: z.enum(["none", "active", "must_change"]).optional(),
  /** This session has the shared vault key / the personal vault key in memory. */
  sharedUnlocked: z.boolean().optional(),
  personalUnlocked: z.boolean().optional(),
  /** The old shared master password can still be used once by an admin to claim access. */
  legacySharedPassword: z.boolean().optional(),
  /** A vault recovery key exists (the superuser keeps it offline). */
  recoveryKey: z.boolean().optional(),
});
export type VaultStatus = z.infer<typeof VaultStatusSchema>;

export const VaultUnlockRequestSchema = z.object({
  masterPassword: PasswordSchema,
  /** Required when the current one is temporary or no longer meets the master password rules. */
  newMasterPassword: PasswordSchema.optional(),
});
export type VaultUnlockRequest = z.infer<typeof VaultUnlockRequestSchema>;

// ───────────────────────────── Groups ─────────────────────────────

export const GroupSchema = z.object({
  id: IdSchema,
  name: z.string(),
  parentId: IdSchema.nullable(),
  createdAt: TimestampSchema,
});
export type Group = z.infer<typeof GroupSchema>;

export const GroupNameSchema = z.string().trim().min(1).max(64);

export const CreateGroupRequestSchema = z.object({
  name: GroupNameSchema,
  parentId: IdSchema.nullable().default(null),
});
export type CreateGroupRequest = z.input<typeof CreateGroupRequestSchema>;

export const UpdateGroupRequestSchema = z
  .object({ name: GroupNameSchema.optional(), parentId: IdSchema.nullable().optional() })
  .refine((value) => value.name !== undefined || value.parentId !== undefined, {
    error: "Nothing to update",
  });
export type UpdateGroupRequest = z.infer<typeof UpdateGroupRequestSchema>;

export const GroupListSchema = z.object({ items: z.array(GroupSchema) });

// ───────────────────────────── Connections ─────────────────────────────

const ColorDepthSchema = z.union([z.literal(8), z.literal(16), z.literal(24), z.literal(32)]);

/**
 * SSH jump host (one hop, like OpenSSH ProxyJump). Either a reference to another saved SSH
 * connection (its device host, port and credential are used), or an inline host with a saved
 * credential. The username comes from `username` or, if absent, the credential.
 */
export const JumpHostSchema = z.union([
  z.strictObject({ connectionId: IdSchema }),
  z.strictObject({
    host: HostSchema,
    port: PortSchema.default(22),
    username: z.string().trim().min(1).max(128).optional(),
    credentialId: IdSchema.optional(),
  }),
]);
export type JumpHost = z.infer<typeof JumpHostSchema>;

/** Keyboard layouts engine 1.6 ships for RDP (`server-layout`). */
export const RDP_KEYBOARD_LAYOUTS = [
  "en-us-qwerty",
  "en-gb-qwerty",
  "cs-cz-qwertz",
  "da-dk-qwerty",
  "de-ch-qwertz",
  "de-de-qwertz",
  "es-es-qwerty",
  "es-latam-qwerty",
  "fr-be-azerty",
  "fr-ca-qwerty",
  "fr-ch-qwertz",
  "fr-fr-azerty",
  "hu-hu-qwertz",
  "it-it-qwerty",
  "ja-jp-qwerty",
  "no-no-qwerty",
  "pl-pl-qwerty",
  "pt-br-qwerty",
  "pt-pt-qwerty",
  "ro-ro-qwerty",
  "sv-se-qwerty",
  "tr-tr-qwerty",
  "failsafe",
] as const;
export type RdpKeyboardLayout = (typeof RDP_KEYBOARD_LAYOUTS)[number];

/** Terminal colour schemes engine understands for Telnet. */
export const TERMINAL_COLOR_SCHEMES = [
  "gray-black",
  "black-white",
  "green-black",
  "white-black",
] as const;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** A POSIX regular expression passed to engine (printable text only). */
const RemoteRegexSchema = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => !hasControlChar(value), {
    error: "Control characters are not allowed",
  });

const HttpUrlSchema = z
  .url({ protocol: /^https?$/, error: "Enter an http:// or https:// URL" })
  .max(2048);

// ───────────── Web connection target (scheme / host / port / start page) ─────────────

export const WEB_SCHEMES = ["http", "https"] as const;
export type WebScheme = (typeof WEB_SCHEMES)[number];
export const WEB_DEFAULT_PORTS: Record<WebScheme, number> = { http: 80, https: 443 };
/** Scheme used when a web connection does not say. */
export const DEFAULT_WEB_SCHEME: WebScheme = "https";

const START_PAGE_BASE = "http://start-page.invalid";
const START_PAGE_ERROR = "Start page must be a path on the device, like /login or /#/dashboard";

/**
 * What a user typed as the start page → a path on the device ("/login", "/ui/?a=1#/x"), or null
 * when it is not one. "login" becomes "/login" and "#/x" becomes "/#/x". A start page can never
 * point at another host: "//evil", "http://…", backslashes, spaces and control characters are
 * refused.
 */
export function normalizeStartPage(input: string): string | null {
  let value = input.trim();
  if (value === "") return "/";
  if (value.length > 2048) return null;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(value)) return null;
  if (value.startsWith("?") || value.startsWith("#")) value = `/${value}`;
  if (!value.startsWith("/")) value = `/${value}`;
  if (value.startsWith("//") || value.includes("\\") || /\s/.test(value)) return null;
  if (hasControlChar(value)) return null;
  try {
    if (new URL(value, START_PAGE_BASE).origin !== START_PAGE_BASE) return null;
  } catch {
    return null;
  }
  return value;
}

const StartPageSchema = z
  .string()
  .max(2048)
  .refine((value) => value.startsWith("/") && normalizeStartPage(value) === value, {
    error: START_PAGE_ERROR,
  });

/** IPv6 literals need brackets inside a URL. */
export function hostForUrl(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

export interface WebUrlParts {
  scheme: WebScheme;
  host: string;
  /** The URL's explicit port, or null when it has none (the scheme default applies). */
  port: number | null;
  startPage: string;
}

/** Split a pasted http(s) URL into scheme / host / port / start page; null if it is not one. */
export function splitWebUrl(raw: string): WebUrlParts | null {
  let value = raw.trim();
  if (value === "") return null;
  if (!/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(value)) value = `http://${value}`;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username !== "" || url.password !== "") return null;
  const host = url.hostname.replace(/^\[(.*)\]$/, "$1");
  if (!isValidHost(host)) return null;
  const startPage = normalizeStartPage(`${url.pathname}${url.search}${url.hash}`);
  if (startPage === null) return null;
  return {
    scheme: url.protocol === "http:" ? "http" : "https",
    host,
    port: url.port === "" ? null : Number(url.port),
    startPage,
  };
}

/**
 * Bring web options + port to the current format. With `scheme` set they already are (a stray
 * older `url` is dropped). With only `url` (connections saved before the split), the URL is
 * split into scheme / host / start page and its port — or its scheme's default — becomes the
 * port, because older versions opened exactly that URL and ignored the port field.
 * Anything else is returned unchanged for the schema to judge.
 */
export function normalizeWebConnection(
  options: Record<string, unknown>,
  port: number | undefined,
): { options: Record<string, unknown>; port: number | undefined } {
  if (typeof options.scheme === "string") {
    if (!("url" in options)) return { options, port };
    const rest = { ...options };
    delete rest.url;
    return { options: rest, port };
  }
  if (typeof options.url !== "string") return { options, port };
  const parts = splitWebUrl(options.url);
  if (parts === null || !/^https?:\/\//i.test(options.url.trim())) return { options, port };
  const rest = { ...options };
  delete rest.url;
  return {
    options: {
      ...rest,
      scheme: parts.scheme,
      host: parts.host,
      ...(parts.startPage !== "/" ? { startPage: parts.startPage } : {}),
    },
    port: parts.port ?? WEB_DEFAULT_PORTS[parts.scheme],
  };
}

export interface WebTarget {
  scheme: WebScheme;
  host: string;
  port: number;
  /** Path on the device the tab opens first (may carry ?query and #hash). */
  startPage: string;
  /** scheme://host:port — the only place the proxy connects to. */
  origin: string;
  /** origin + start page, for display. */
  startUrl: string;
}

/**
 * Where a web connection points: its scheme, host (the device's unless overridden), port (the
 * connection's port field) and start page. Older single-URL connections are read leniently.
 */
export function resolveWebTarget(
  connection: { port?: number | undefined; options: Record<string, unknown> },
  deviceHost: string,
): { target: WebTarget } | { error: string } {
  const normalized = normalizeWebConnection(connection.options, connection.port);
  const options = normalized.options;
  const scheme: WebScheme =
    options.scheme === "http" || options.scheme === "https" ? options.scheme : DEFAULT_WEB_SCHEME;
  const host =
    typeof options.host === "string" && options.host.trim() !== ""
      ? options.host.trim()
      : deviceHost;
  if (!isValidHost(host)) return { error: "The web connection's host is not valid" };
  const port = normalized.port ?? WEB_DEFAULT_PORTS[scheme];
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { error: "The web connection's port must be 1–65535" };
  }
  const rawStart = typeof options.startPage === "string" ? options.startPage : "/";
  const startPage = normalizeStartPage(rawStart);
  if (startPage === null || !rawStart.startsWith("/")) return { error: START_PAGE_ERROR };
  let origin: string;
  try {
    origin = new URL(`${scheme}://${hostForUrl(host)}:${String(port)}`).origin;
  } catch {
    return { error: "The web connection's address is not valid" };
  }
  return { target: { scheme, host, port, startPage, origin, startUrl: `${origin}${startPage}` } };
}

/** Per-protocol connection options. Unknown keys are rejected so typos surface early. */
/** RDP `resize-method` choices; "none" means PitikaConsole does not ask engine to resize. */
export const RDP_RESIZE_METHODS = ["display-update", "reconnect", "none"] as const;
export type RdpResizeMethod = (typeof RDP_RESIZE_METHODS)[number];

/** RDP `normalize-clipboard` choices (line endings of copied text); unset = engine default (preserve). */
export const RDP_CLIPBOARD_NORMALIZE = ["preserve", "windows", "unix"] as const;
export type RdpClipboardNormalize = (typeof RDP_CLIPBOARD_NORMALIZE)[number];

/** VNC `clipboard-encoding` choices; unset = the VNC standard ISO 8859-1 (basic Latin only). */
export const VNC_CLIPBOARD_ENCODINGS = ["ISO8859-1", "UTF-8", "UTF-16", "CP1252"] as const;
export type VncClipboardEncoding = (typeof VNC_CLIPBOARD_ENCODINGS)[number];

/** How PitikaConsole signs in to WinRM (Kerberos is not supported). */
export const WINRM_AUTH_METHODS = ["ntlm", "basic"] as const;
export type WinrmAuthMethod = (typeof WINRM_AUTH_METHODS)[number];

/**
 * Which engine carries an RDP/VNC/Telnet connection: "classic" (the bundled remote engine) or
 * "pitika" (PitikaEngine). Unset means classic, so connections saved before PitikaEngine became
 * the default keep working as they did. New connections get the engine from Settings →
 * PitikaEngine → Default engine for new connections (PitikaEngine unless changed), stored
 * explicitly (withDefaultEngine). PitikaConsole only routes a protocol to PitikaEngine once
 * PitikaEngine supports it (PITIKA_ENGINE_PROTOCOLS).
 */
export const ENGINE_CHOICES = ["classic", "pitika"] as const;
export const EngineChoiceSchema = z.enum(ENGINE_CHOICES);
export type EngineChoice = z.infer<typeof EngineChoiceSchema>;

export const ConnectionOptionsSchemas = {
  ssh: z.strictObject({
    jumpHost: JumpHostSchema.optional(),
    keepaliveSeconds: z.number().int().min(0).max(3600).default(30),
    term: z
      .string()
      .regex(/^[a-z0-9-]{1,32}$/)
      .default("xterm-256color"),
    /**
     * Services panel over this SSH login: "auto" picks systemd or Windows services from the
     * device's OS type, "off" hides it. Unset means "auto".
     */
    services: z.enum(["auto", "systemd", "windows", "off"]).optional(),
    /**
     * Run systemctl start/stop/restart and journalctl through sudo. Without a password sudo runs
     * non-interactively (`sudo -n`); when sudo asks, the UI prompts for the password (used once,
     * never stored) unless `sudoUseCredential` supplies it.
     */
    sudo: z.boolean().optional(),
    /**
     * Give sudo the password of this connection's own (password-type) vault credential. Read on
     * the server only; key credentials cannot provide it and fall back to the prompt.
     */
    sudoUseCredential: z.boolean().optional(),
    /**
     * Record this connection's sessions (Phase 6). Only admins may change it, and it only takes
     * effect when the global recording mode is "per-connection" (or "all", which records every
     * session anyway). SSH records terminal output only, never keystrokes.
     */
    record: z.boolean().optional(),
  }),
  rdp: z.strictObject({
    engine: EngineChoiceSchema.optional(),
    domain: z.string().trim().max(128).optional(),
    security: z.enum(["any", "nla", "tls", "rdp"]).default("any"),
    /** Accept the RDP server's TLS certificate without checking it (self-signed Windows certs). */
    ignoreCert: z.boolean().default(false),
    /** Fixed desktop size. Leave both unset to follow the tab size (resized live). */
    width: z.number().int().min(320).max(7680).optional(),
    height: z.number().int().min(200).max(4320).optional(),
    /**
     * How the remote desktop follows the tab size: "display-update" resizes the live session
     * (default), "reconnect" reconnects at the new size, "none" keeps the first size and scales.
     */
    resizeMethod: z.enum(RDP_RESIZE_METHODS).optional(),
    colorDepth: ColorDepthSchema.default(24),
    clipboard: z.boolean().default(true),
    /** Redirect a per-session drive for file transfer (upload into it, download from it). */
    driveRedirection: z.boolean().default(false),
    /** Server-side keyboard layout engine should assume, e.g. "de-de-qwertz". */
    keyboardLayout: z.enum(RDP_KEYBOARD_LAYOUTS).optional(),
    /** Play the remote computer's sound in the browser. */
    audio: z.boolean().default(true),
    /** Connect to the administrative console session (mstsc /admin). */
    console: z.boolean().default(false),
    /**
     * Trust the RDP server's certificate the first time it is seen and refuse a changed one later
     * (`cert-tofu`). "Ignore the server certificate" wins when both are on. The engine keeps what it
     * learned in temporary storage inside the container, so it is learned again after a restart.
     */
    certTofu: z.boolean().optional(),
    /** Line endings of copied text (`normalize-clipboard`). Unset = keep them as they are. */
    normalizeClipboard: z.enum(RDP_CLIPBOARD_NORMALIZE).optional(),
    /** Turn off the RDP graphics pipeline (`disable-gfx`); helps with some older or odd servers. */
    disableGfx: z.boolean().optional(),
    /** Performance switches (`disable-glyph-caching`, `disable-bitmap-caching`, `disable-offscreen-caching`). */
    disableGlyphCaching: z.boolean().optional(),
    disableBitmapCaching: z.boolean().optional(),
    disableOffscreenCaching: z.boolean().optional(),
    /** Desktop experience (`enable-wallpaper`, `enable-theming`, …); all off by default for speed. */
    enableWallpaper: z.boolean().optional(),
    enableTheming: z.boolean().optional(),
    enableFontSmoothing: z.boolean().optional(),
    enableFullWindowDrag: z.boolean().optional(),
    enableDesktopComposition: z.boolean().optional(),
    enableMenuAnimations: z.boolean().optional(),
    /**
     * Record this connection's sessions (Phase 6). Only admins may change it, and it only takes
     * effect when the global recording mode is "per-connection" (or "all", which records every
     * session anyway). SSH records terminal output only, never keystrokes.
     */
    record: z.boolean().optional(),
  }),
  vnc: z.strictObject({
    engine: EngineChoiceSchema.optional(),
    colorDepth: ColorDepthSchema.default(24),
    clipboard: z.boolean().default(true),
    readOnly: z.boolean().default(false),
    /** "local" draws the mouse pointer in the browser (smoother); "remote" lets the server draw it. */
    cursor: z.enum(["local", "remote"]).default("local"),
    /**
     * Clipboard text encoding (`clipboard-encoding`). Unset = ISO 8859-1, the only one every VNC
     * server supports; pick UTF-8 etc. only when the server is known to accept it.
     */
    clipboardEncoding: z.enum(VNC_CLIPBOARD_ENCODINGS).optional(),
    /**
     * PitikaEngine only: JPEG quality 0–9 for photo-like areas (Tight encoding). Unset = lossless
     * only, which looks exact but needs more bandwidth.
     */
    jpegQuality: z.number().int().min(0).max(9).optional(),
    /**
     * PitikaEngine only: ask the VNC server to change its screen size to fit the tab (when the
     * server allows it). Off = keep the server's size and scale the picture in the browser.
     */
    remoteResize: z.boolean().optional(),
    /**
     * Record this connection's sessions (Phase 6). Only admins may change it, and it only takes
     * effect when the global recording mode is "per-connection" (or "all", which records every
     * session anyway). SSH records terminal output only, never keystrokes.
     */
    record: z.boolean().optional(),
  }),
  telnet: z.strictObject({
    engine: EngineChoiceSchema.optional(),
    terminalType: z
      .string()
      .regex(/^[a-z0-9-]{1,32}$/)
      .default("xterm"),
    /** Regular expressions engine uses to spot the login and password prompts (its defaults are fine). */
    usernameRegex: RemoteRegexSchema.optional(),
    passwordRegex: RemoteRegexSchema.optional(),
    fontSize: z.number().int().min(6).max(48).default(12),
    colorScheme: z.enum(TERMINAL_COLOR_SCHEMES).default("gray-black"),
    scrollback: z.number().int().min(0).max(10_000).default(1000),
    clipboard: z.boolean().default(true),
    /**
     * Record this connection's sessions (Phase 6). Only admins may change it, and it only takes
     * effect when the global recording mode is "per-connection" (or "all", which records every
     * session anyway). SSH records terminal output only, never keystrokes.
     */
    record: z.boolean().optional(),
  }),
  web: z.strictObject({
    /** http or https. The tab is locked to scheme://host:port (port = the connection's port). */
    scheme: z.enum(WEB_SCHEMES).optional(),
    /** Host to open; leave unset to use the device's own host. */
    host: HostSchema.optional(),
    /** First page to open: a path on the device, with optional ?query and #hash. Default "/". */
    startPage: StartPageSchema.optional(),
    /**
     * Older format: one full URL. Still accepted and converted (see normalizeWebConnection);
     * the URL's own port (or its scheme's default) wins over the port field.
     */
    url: HttpUrlSchema.optional(),
    /** Accept a self-signed or otherwise untrusted HTTPS certificate on this device. */
    ignoreCert: z.boolean().default(false),
    /** Host header to send instead of the real host (devices behind name-based virtual hosts). */
    hostHeader: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9.-]{1,253}(?::\d{1,5})?$/, {
        error: "Enter a host name, optionally :port",
      })
      .optional(),
  }),
  winrm: z
    .strictObject({
      /** HTTPS listener (5986). Plain HTTP (5985) is allowed only with NTLM: its messages are sealed. */
      useHttps: z.boolean().default(true),
      /** Accept a self-signed or otherwise untrusted listener certificate (HTTPS only). */
      ignoreCert: z.boolean().default(false),
      /** "ntlm" (local or domain accounts) or "basic" (local accounts, HTTPS only). */
      auth: z.enum(WINRM_AUTH_METHODS).default("ntlm"),
      /** The listener's certificate or its CA (PEM). Not secret. */
      caCertPem: z
        .string()
        .trim()
        .max(20_000)
        .refine((value) => value.includes("-----BEGIN CERTIFICATE-----"), {
          error: "Paste a PEM certificate (-----BEGIN CERTIFICATE-----)",
        })
        .optional(),
    })
    .refine((value) => value.useHttps || value.auth === "ntlm", {
      error:
        "Basic authentication needs HTTPS (5986): over plain HTTP the password would be sent in the clear.",
      path: ["auth"],
    }),
  docker: z.strictObject({
    /**
     * "ssh": talk to the Docker Engine API through the device's SSH login (forwarded UNIX
     * socket). "tcp-tls": connect to the daemon's TLS port (the connection's port, default 2376).
     */
    mode: z.enum(["ssh", "tcp-tls"]).default("ssh"),
    ignoreCert: z.boolean().default(false),
    /** ssh mode: which SSH connection of the device to use. Unset = its first SSH connection. */
    sshConnectionId: IdSchema.optional(),
    /** ssh mode: the daemon socket on the device. Unset = /var/run/docker.sock. */
    socketPath: z
      .string()
      .trim()
      .regex(/^\/[A-Za-z0-9._/-]{1,200}$/, { error: "Enter an absolute socket path" })
      .optional(),
    /** tcp-tls mode: the CA certificate (PEM) that signed the daemon's certificate. Not secret. */
    caCertPem: z
      .string()
      .trim()
      .max(20_000)
      .refine((value) => value.includes("-----BEGIN CERTIFICATE-----"), {
        error: "Paste a PEM certificate (-----BEGIN CERTIFICATE-----)",
      })
      .optional(),
  }),
} as const satisfies Record<Protocol, z.ZodType>;

export type ConnectionOptions<P extends Protocol = Protocol> = z.infer<
  (typeof ConnectionOptionsSchemas)[P]
>;

export const DEFAULT_PORTS: Record<Protocol, number> = {
  ssh: 22,
  rdp: 3389,
  vnc: 5900,
  telnet: 23,
  web: 443,
  winrm: 5986,
  docker: 2376,
};

/** The port a connection uses when none is given. For web, derived from the URL. */
export function defaultPort(protocol: Protocol, options?: Record<string, unknown>): number {
  if (protocol === "web" && (options?.scheme === "http" || options?.scheme === "https")) {
    return WEB_DEFAULT_PORTS[options.scheme];
  }
  if (protocol === "web" && typeof options?.url === "string") {
    try {
      const url = new URL(options.url);
      if (url.port !== "") return Number(url.port);
      return url.protocol === "http:" ? 80 : 443;
    } catch {
      return DEFAULT_PORTS.web;
    }
  }
  if (protocol === "winrm" && options?.useHttps === false) return 5985;
  return DEFAULT_PORTS[protocol];
}

/** Validate options for a protocol; returns the parsed (defaults-applied) object or the zod error. */
export function parseConnectionOptions(
  protocol: Protocol,
  options: unknown,
): { success: true; data: Record<string, unknown> } | { success: false; error: z.ZodError } {
  const result = ConnectionOptionsSchemas[protocol].safeParse(options ?? {});
  return result.success
    ? { success: true, data: result.data }
    : { success: false, error: result.error };
}

/**
 * How the person connecting signs in to the target:
 * - "shared": the connection's saved credential from the shared vault (usable, never visible);
 * - "ad": their own AD/LDAP sign-in (the password is held in server memory for that sign-in only);
 * - "personal": a login from their own personal vault;
 * - "ask": typed when connecting, never stored.
 */
export const SignInModeSchema = z.enum(["shared", "ad", "personal", "ask"]);
export type SignInMode = z.infer<typeof SignInModeSchema>;

/** How an AD username is sent: as typed, user@domain (UPN) or DOMAIN\\user (down-level). */
export const AdUsernameFormatSchema = z.enum(["plain", "upn", "down_level"]);
export type AdUsernameFormat = z.infer<typeof AdUsernameFormatSchema>;

export const AdDomainSchema = z
  .string()
  .trim()
  .max(253)
  .regex(/^[A-Za-z0-9][A-Za-z0-9.-]*$/, {
    error: "Enter a domain such as CORP or corp.example.com",
  });

/** Protocols whose sign-in can be something other than the shared credential. */
export const SIGN_IN_PROTOCOLS = ["ssh", "rdp", "vnc", "telnet", "winrm"] as const;

export function supportsSignInModes(protocol: string): boolean {
  return (SIGN_IN_PROTOCOLS as readonly string[]).includes(protocol);
}

export const ConnectionSchema = z.object({
  id: IdSchema,
  deviceId: IdSchema,
  protocol: ProtocolSchema,
  port: PortSchema,
  credentialId: IdSchema.nullable(),
  signIn: SignInModeSchema.default("shared"),
  adUsernameFormat: AdUsernameFormatSchema.nullable().default(null),
  adDomain: z.string().nullable().default(null),
  options: z.record(z.string(), z.unknown()),
  createdAt: TimestampSchema,
});
export type Connection = z.infer<typeof ConnectionSchema>;

export const ConnectionInputSchema = z
  .object({
    protocol: ProtocolSchema,
    port: PortSchema.optional(),
    credentialId: IdSchema.nullable().default(null),
    signIn: SignInModeSchema.default("shared"),
    adUsernameFormat: AdUsernameFormatSchema.nullable().default(null),
    adDomain: AdDomainSchema.nullable().default(null),
    options: z.record(z.string(), z.unknown()).default({}),
  })
  .superRefine((value, ctx) => {
    if (value.signIn !== "shared" && !supportsSignInModes(value.protocol)) {
      ctx.addIssue({
        code: "custom",
        path: ["signIn"],
        message: `${value.protocol} connections always use a shared credential`,
      });
    }
    const parsed = parseConnectionOptions(value.protocol, value.options);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        ctx.addIssue({ code: "custom", path: ["options", ...issue.path], message: issue.message });
      }
    }
  })
  .transform((value) => {
    const parsed = parseConnectionOptions(value.protocol, value.options);
    let options = parsed.success ? parsed.data : {};
    let port = value.port;
    if (value.protocol === "web") {
      // Store web connections in the current format: scheme / host / start page + port field.
      const normalized = normalizeWebConnection(options, port);
      options = normalized.options;
      port = normalized.port;
    }
    return {
      protocol: value.protocol,
      port: port ?? defaultPort(value.protocol, options),
      // Only "shared" uses the connection's own credential.
      credentialId: value.signIn === "shared" ? value.credentialId : null,
      signIn: value.signIn,
      adUsernameFormat: value.signIn === "ad" ? value.adUsernameFormat : null,
      adDomain: value.signIn === "ad" && value.adDomain !== "" ? value.adDomain : null,
      options,
    };
  });
export type ConnectionInput = z.input<typeof ConnectionInputSchema>;
export type ParsedConnectionInput = z.output<typeof ConnectionInputSchema>;

export const UpdateConnectionRequestSchema = z.object({
  protocol: ProtocolSchema.optional(),
  port: PortSchema.optional(),
  credentialId: IdSchema.nullable().optional(),
  signIn: SignInModeSchema.optional(),
  adUsernameFormat: AdUsernameFormatSchema.nullable().optional(),
  adDomain: AdDomainSchema.or(z.literal("")).nullable().optional(),
  options: z.record(z.string(), z.unknown()).optional(),
});
export type UpdateConnectionRequest = z.infer<typeof UpdateConnectionRequestSchema>;

export const ConnectionListSchema = z.object({ items: z.array(ConnectionSchema) });

// ───────────────────────────── Devices ─────────────────────────────

export const DeviceSchema = z.object({
  id: IdSchema,
  name: z.string(),
  host: z.string(),
  tags: z.array(z.string()),
  groupId: IdSchema.nullable(),
  osType: OsTypeSchema,
  notes: z.string().nullable(),
  favorite: z.boolean(),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
  connections: z.array(ConnectionSchema),
});
export type Device = z.infer<typeof DeviceSchema>;

const DeviceFieldsSchema = z.object({
  name: z.string().trim().min(1).max(128),
  host: HostSchema,
  tags: TagsSchema.default([]),
  groupId: IdSchema.nullable().default(null),
  osType: OsTypeSchema.default("other"),
  notes: z
    .string()
    .max(10_000)
    .nullable()
    .default(null)
    .transform((notes) => (notes === null || notes.trim() === "" ? null : notes)),
  favorite: z.boolean().default(false),
});

export const CreateDeviceRequestSchema = DeviceFieldsSchema.extend({
  connections: z.array(ConnectionInputSchema).max(32).default([]),
});
export type CreateDeviceRequest = z.input<typeof CreateDeviceRequestSchema>;

export const UpdateDeviceRequestSchema = z
  .object({
    name: DeviceFieldsSchema.shape.name.optional(),
    host: HostSchema.optional(),
    tags: TagsSchema.optional(),
    groupId: IdSchema.nullable().optional(),
    osType: OsTypeSchema.optional(),
    notes: z
      .string()
      .max(10_000)
      .nullable()
      .optional()
      .transform((notes) =>
        notes === undefined ? undefined : notes === null || notes.trim() === "" ? null : notes,
      ),
    favorite: z.boolean().optional(),
  })
  .refine((value) => Object.values(value).some((field) => field !== undefined), {
    error: "Nothing to update",
  });
export type UpdateDeviceRequest = z.input<typeof UpdateDeviceRequestSchema>;

export const DeviceListQuerySchema = z.object({
  query: z.string().trim().max(128).optional(),
  tag: z.string().trim().max(32).optional(),
  group: IdSchema.optional(),
  favorite: z.enum(["true", "false"]).optional(),
});
export type DeviceListQuery = z.infer<typeof DeviceListQuerySchema>;

export const DeviceListSchema = z.object({ items: z.array(DeviceSchema) });

/**
 * A device's overall state: "online" when every checked service answers, "degraded" when some
 * do and some don't, "offline" when none do, "unknown" when nothing could be checked yet.
 */
export const DeviceStatusValueSchema = z.enum(["online", "degraded", "offline", "unknown"]);
export type DeviceStatusValue = z.infer<typeof DeviceStatusValueSchema>;

/** One service (connection) of a device: SSH, RDP, HTTPS… */
export const ConnectionStatusValueSchema = z.enum(["online", "offline", "unknown"]);
export type ConnectionStatusValue = z.infer<typeof ConnectionStatusValueSchema>;

export const ConnectionStatusSchema = z.object({
  connectionId: IdSchema,
  protocol: ProtocolSchema,
  port: z.number().int().nonnegative(),
  /** Short name shown next to the dot: "SSH", "RDP", "HTTPS", "RDP :3390"… */
  label: z.string(),
  status: ConnectionStatusValueSchema,
  latencyMs: z.number().nonnegative().nullable(),
  /** Someone chose "Ignore" for this service's alerts (an admin can resume them). */
  alertsIgnored: z.boolean().default(false),
});
export type ConnectionStatus = z.infer<typeof ConnectionStatusSchema>;

export const DeviceStatusSchema = z.object({
  deviceId: IdSchema,
  status: DeviceStatusValueSchema,
  checkedAt: TimestampSchema.nullable(),
  latencyMs: z.number().nonnegative().nullable(),
  /** Per-service state (older servers did not send it). */
  services: z.array(ConnectionStatusSchema).default([]),
  /** Alerts for the whole device are ignored. */
  alertsIgnored: z.boolean().default(false),
});
export type DeviceStatus = z.infer<typeof DeviceStatusSchema>;

export const DeviceStatusListSchema = z.object({ items: z.array(DeviceStatusSchema) });

// ───────────────────────────── Credentials ─────────────────────────────

export const SecretTypeSchema = z.enum(["password", "key", "token"]);
export type SecretType = z.infer<typeof SecretTypeSchema>;

/** Metadata only. Secret material is write-only and never part of any response. */
export const CredentialSchema = z.object({
  id: IdSchema,
  label: z.string(),
  username: z.string().nullable(),
  secretType: SecretTypeSchema,
  hasPassphrase: z.boolean(),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});
export type Credential = z.infer<typeof CredentialSchema>;

const SecretValueSchema = z
  .string()
  .min(1)
  .max(64 * 1024);

export const CreateCredentialRequestSchema = z
  .object({
    label: z.string().trim().min(1).max(128),
    username: z.string().trim().max(256).nullable().default(null),
    secretType: SecretTypeSchema,
    secret: SecretValueSchema,
    passphrase: SecretValueSchema.optional(),
  })
  .refine((value) => value.passphrase === undefined || value.secretType === "key", {
    error: "A passphrase only applies to private keys",
    path: ["passphrase"],
  });
export type CreateCredentialRequest = z.input<typeof CreateCredentialRequestSchema>;

export const UpdateCredentialRequestSchema = z
  .object({
    label: z.string().trim().min(1).max(128).optional(),
    username: z.string().trim().max(256).nullable().optional(),
    secretType: SecretTypeSchema.optional(),
    secret: SecretValueSchema.optional(),
    /** A string sets the passphrase, null removes it, undefined leaves it. */
    passphrase: SecretValueSchema.nullable().optional(),
  })
  .refine((value) => Object.values(value).some((field) => field !== undefined), {
    error: "Nothing to update",
  });
export type UpdateCredentialRequest = z.input<typeof UpdateCredentialRequestSchema>;

export const CredentialListSchema = z.object({ items: z.array(CredentialSchema) });

// ───────────────────────────── Audit ─────────────────────────────

export const AuditResultSchema = z.enum(["success", "failure", "denied"]);
export type AuditResult = z.infer<typeof AuditResultSchema>;

export const AuditEntrySchema = z.object({
  id: IdSchema,
  ts: TimestampSchema,
  userId: IdSchema.nullable(),
  username: z.string().nullable(),
  deviceId: IdSchema.nullable(),
  protocol: z.string().nullable(),
  action: z.string(),
  result: AuditResultSchema,
  target: z.string().nullable(),
  detail: z.record(z.string(), z.unknown()).nullable(),
  clientIp: z.string().nullable(),
});
export type AuditEntry = z.infer<typeof AuditEntrySchema>;

export const AuditQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  /** Opaque cursor from the previous page's `nextCursor`. */
  cursor: IdSchema.optional(),
  user: IdSchema.optional(),
  device: IdSchema.optional(),
  action: z.string().trim().max(64).optional(),
  /** Exact result: success, failure or denied. */
  result: AuditResultSchema.optional(),
  /** Inclusive lower bound (ISO timestamp). */
  from: TimestampSchema.optional(),
  /** Exclusive upper bound (ISO timestamp). */
  to: TimestampSchema.optional(),
});
export type AuditQuery = z.input<typeof AuditQuerySchema>;

export const AuditPageSchema = z.object({
  items: z.array(AuditEntrySchema),
  nextCursor: IdSchema.nullable(),
});
export type AuditPage = z.infer<typeof AuditPageSchema>;

// ───────────────────────────── Export & WS ticket ─────────────────────────────

export const InventoryExportSchema = z.object({
  format: z.literal("pitikaconsole-inventory"),
  version: z.literal(1),
  exportedAt: TimestampSchema,
  groups: z.array(GroupSchema),
  devices: z.array(DeviceSchema),
  credentials: z.array(CredentialSchema),
});
export type InventoryExport = z.infer<typeof InventoryExportSchema>;

export const WsTicketResponseSchema = z.object({
  ticket: z.string().min(32),
  expiresAt: TimestampSchema,
});
export type WsTicketResponse = z.infer<typeof WsTicketResponseSchema>;
