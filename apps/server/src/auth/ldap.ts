import { eq } from "drizzle-orm";
import type { ConnectionOptions } from "node:tls";
import { Client } from "ldapts";
import {
  DEFAULT_LDAP_CONFIG,
  LdapConfigSchema,
  ldapConfigProblems,
  roleAtLeast,
} from "@pitikaconsole/shared";
import type {
  LdapConfig,
  LdapGroupMapping,
  LdapSettingsResponse,
  LdapTestResult,
  Role,
} from "@pitikaconsole/shared";
import type { AuthKey } from "./auth-key.js";
import type { Db } from "../db/index.js";
import { appSettings } from "../db/schema.js";
import { nowIso } from "../lib/ids.js";

// AD / LDAP sign-in. Only the operations PitikaConsole needs: (StartTLS), a service-account bind,
// one user search, an optional nested-group check (Active Directory), and a bind as the user to
// check the password. The bind password is sealed with auth.key, not the vault key, because
// people sign in before anyone unlocks the vault.

const KEY = "ldap";

/** The subset of the ldapts Client used here, so tests can pass a fake. */
export interface LdapClientLike {
  bind(dn: string, password: string): Promise<void>;
  startTLS(options?: ConnectionOptions): Promise<void>;
  search(
    base: string,
    options: {
      scope: "base" | "sub";
      filter: string;
      attributes: string[];
      sizeLimit?: number;
      timeLimit?: number;
    },
  ): Promise<{ searchEntries: LdapEntry[] }>;
  unbind(): Promise<void>;
}

export type LdapEntry = { dn: string } & Record<string, unknown>;

export interface LdapClientFactoryOptions {
  url: string;
  timeout: number;
  connectTimeout: number;
  tlsOptions: ConnectionOptions;
}

export type LdapClientFactory = (options: LdapClientFactoryOptions) => LdapClientLike;

export const defaultLdapClientFactory: LdapClientFactory = (options) =>
  new Client({
    url: options.url,
    timeout: options.timeout,
    connectTimeout: options.connectTimeout,
    tlsOptions: options.tlsOptions,
    strictDN: false,
  });

/** RFC 4515 escaping for a value placed inside a search filter. */
export function escapeFilterValue(value: string): string {
  return value.replace(/[\\*()\0]/g, (c) => `\\${c.charCodeAt(0).toString(16).padStart(2, "0")}`);
}

/** RFC 4514 escaping is not needed: DNs from the directory are used verbatim. */
function attributeValues(entry: LdapEntry, name: string): string[] {
  const key = Object.keys(entry).find((k) => k.toLowerCase() === name.toLowerCase());
  if (key === undefined) return [];
  const value = entry[key];
  const list = Array.isArray(value) ? value : [value];
  return list
    .map((v) => (Buffer.isBuffer(v) ? v.toString("utf8") : typeof v === "string" ? v : ""))
    .filter((v) => v !== "");
}

/** "CN=Admins,OU=Groups,DC=corp" → "admins" (lowercase CN), for name-only mappings. */
function groupCn(dn: string): string {
  const match = /^\s*cn=((?:\\.|[^,])+)/i.exec(dn);
  return (match?.[1] ?? dn).replace(/\\(.)/g, "$1").trim().toLowerCase();
}

const normalizeDn = (dn: string): string =>
  dn
    .split(",")
    .map((part) => part.trim())
    .join(",")
    .toLowerCase();

export function mappingMatches(mapping: LdapGroupMapping, groups: string[]): boolean {
  const target = mapping.group.trim();
  if (target.includes("=")) {
    const wanted = normalizeDn(target);
    return groups.some((g) => normalizeDn(g) === wanted);
  }
  const name = target.toLowerCase();
  return groups.some((g) => groupCn(g) === name);
}

/** Pick the role from the group mappings: first match or highest match, else the default. */
export function resolveRole(
  config: Pick<LdapConfig, "groupMappings" | "matchMode" | "noMatchRole">,
  isMember: (mapping: LdapGroupMapping) => boolean,
): { role: Role | null; matchedGroup: string | null } {
  let best: { role: Role; group: string } | null = null;
  for (const mapping of config.groupMappings) {
    if (!isMember(mapping)) continue;
    if (config.matchMode === "first") return { role: mapping.role, matchedGroup: mapping.group };
    if (best === null || (roleAtLeast(mapping.role, best.role) && mapping.role !== best.role)) {
      best = { role: mapping.role, group: mapping.group };
    }
  }
  if (best !== null) return { role: best.role, matchedGroup: best.group };
  return { role: config.noMatchRole === "deny" ? null : config.noMatchRole, matchedGroup: null };
}

export type DirectoryLogin =
  | { ok: true; username: string; dn: string; role: Role; groups: string[] }
  | { ok: false; reason: "invalid" | "disabled" | "no_role" | "unavailable"; message: string };

export type LdapConfigPatch = { [K in keyof LdapConfig]?: LdapConfig[K] | undefined };

/** Drop undefined fields so a partial update never blanks a saved value. */
function defined(patch: LdapConfigPatch | undefined): Partial<LdapConfig> {
  return Object.fromEntries(Object.entries(patch ?? {}).filter(([, value]) => value !== undefined));
}

interface StoredLdap {
  config: LdapConfig;
  bindPassword: string | null;
}

/** AD userAccountControl ACCOUNTDISABLE flag. */
const UAC_DISABLED = 0x2;
/** LDAP_MATCHING_RULE_IN_CHAIN: transitive group membership in Active Directory. */
const IN_CHAIN = "1.2.840.113556.1.4.1941";

export interface DirectoryServiceOptions {
  db: Db;
  authKey: AuthKey;
  timeoutMs: number;
  clientFactory?: LdapClientFactory;
  now?: () => number;
}

export class DirectoryService {
  private readonly factory: LdapClientFactory;
  private readonly now: () => number;

  constructor(private readonly options: DirectoryServiceOptions) {
    this.factory = options.clientFactory ?? defaultLdapClientFactory;
    this.now = options.now ?? Date.now;
  }

  // ───────────── Settings ─────────────

  private stored(): StoredLdap {
    const row = this.options.db.select().from(appSettings).where(eq(appSettings.key, KEY)).get();
    const value = (row?.value ?? {}) as { config?: unknown; bindPassword?: unknown };
    const parsed = LdapConfigSchema.partial().safeParse(value.config ?? {});
    const config: LdapConfig = {
      ...DEFAULT_LDAP_CONFIG,
      ...(parsed.success ? defined(parsed.data) : {}),
    };
    let bindPassword: string | null = null;
    if (typeof value.bindPassword === "string" && value.bindPassword !== "") {
      bindPassword = this.options.authKey.open(
        "ldap:bind-password",
        Buffer.from(value.bindPassword, "base64"),
      );
    }
    return { config, bindPassword };
  }

  config(): LdapConfig {
    return this.stored().config;
  }

  enabled(): boolean {
    const config = this.config();
    return config.enabled && ldapConfigProblems(config).length === 0;
  }

  response(): LdapSettingsResponse {
    const { config, bindPassword } = this.stored();
    return {
      config,
      bindPasswordSet: bindPassword !== null,
      insecureTransport: config.url.startsWith("ldap://") && !config.startTls,
    };
  }

  /** Merge a partial update; `bindPassword` undefined keeps, null clears. Returns changed keys. */
  update(
    patch: LdapConfigPatch | undefined,
    bindPassword: string | null | undefined,
    userId: string | null,
  ): string[] {
    const current = this.stored();
    const config = LdapConfigSchema.parse({ ...current.config, ...defined(patch) });
    const changed = Object.keys(config).filter(
      (key) =>
        JSON.stringify(current.config[key as keyof LdapConfig]) !==
        JSON.stringify(config[key as keyof LdapConfig]),
    );
    let sealed: string | null =
      current.bindPassword === null
        ? null
        : this.options.authKey.seal("ldap:bind-password", current.bindPassword).toString("base64");
    if (bindPassword !== undefined) {
      sealed =
        bindPassword === null || bindPassword === ""
          ? null
          : this.options.authKey.seal("ldap:bind-password", bindPassword).toString("base64");
      changed.push("bindPassword");
    }
    const value = { config, bindPassword: sealed };
    const updatedAt = nowIso(this.now());
    this.options.db
      .insert(appSettings)
      .values({ key: KEY, value, updatedAt, updatedBy: userId })
      .onConflictDoUpdate({ target: appSettings.key, set: { value, updatedAt, updatedBy: userId } })
      .run();
    return changed;
  }

  /** Saved settings with unsaved test overrides on top. */
  withOverrides(patch: LdapConfigPatch | undefined, bindPassword: string | undefined): StoredLdap {
    const current = this.stored();
    return {
      config: LdapConfigSchema.parse({ ...current.config, ...defined(patch) }),
      bindPassword:
        bindPassword !== undefined && bindPassword !== "" ? bindPassword : current.bindPassword,
    };
  }

  // ───────────── Directory operations ─────────────

  private tlsOptions(config: LdapConfig): ConnectionOptions {
    const options: ConnectionOptions = {
      rejectUnauthorized: config.verifyCertificate,
      minVersion: "TLSv1.2",
    };
    if (config.caCertificate !== null && config.caCertificate.trim() !== "") {
      options.ca = [config.caCertificate];
    }
    const host = /^ldaps?:\/\/\[?([^\]/:]+)/i.exec(config.url)?.[1];
    if (host !== undefined && !/^[\d.]+$/.test(host) && !host.includes(":")) {
      options.servername = host;
    }
    return options;
  }

  /** Connect (and StartTLS) with a hard deadline on every step. */
  private async open(config: LdapConfig): Promise<LdapClientLike> {
    const tlsOptions = this.tlsOptions(config);
    const client = this.factory({
      url: config.url,
      timeout: this.options.timeoutMs,
      connectTimeout: this.options.timeoutMs,
      tlsOptions,
    });
    if (config.startTls && config.url.startsWith("ldap://")) {
      await this.deadline(client.startTLS(tlsOptions), "StartTLS");
    }
    return client;
  }

  private deadline<T>(promise: Promise<T>, what: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`${what} timed out after ${String(this.options.timeoutMs / 1000)} s`));
      }, this.options.timeoutMs + 500);
    });
    return Promise.race([promise, limit]).finally(() => {
      clearTimeout(timer);
    });
  }

  private async serviceBind(client: LdapClientLike, stored: StoredLdap): Promise<void> {
    if (stored.config.bindDn !== "") {
      // An empty password would be an anonymous ("unauthenticated") bind that always succeeds.
      if (stored.bindPassword === null || stored.bindPassword === "") {
        throw new Error("The bind DN is set but no bind password is stored.");
      }
      await this.deadline(client.bind(stored.config.bindDn, stored.bindPassword), "Bind");
    }
  }

  private async findUser(
    client: LdapClientLike,
    config: LdapConfig,
    username: string,
  ): Promise<LdapEntry[]> {
    const filter = config.userFilter.replaceAll("{username}", escapeFilterValue(username));
    const attributes = [
      config.usernameAttribute,
      config.groupAttribute,
      "userAccountControl",
      "displayName",
    ];
    const result = await this.deadline(
      client.search(config.userBaseDn, {
        scope: "sub",
        filter,
        attributes,
        sizeLimit: 2,
        timeLimit: Math.ceil(this.options.timeoutMs / 1000),
      }),
      "User search",
    );
    return result.searchEntries;
  }

  private async groupMember(
    client: LdapClientLike,
    config: LdapConfig,
    entry: LdapEntry,
    groups: string[],
    mapping: LdapGroupMapping,
  ): Promise<boolean> {
    if (mappingMatches(mapping, groups)) return true;
    // Nested membership only works with a full group DN.
    if (!config.nestedGroups || !mapping.group.includes("=")) return false;
    const result = await this.deadline(
      client.search(entry.dn, {
        scope: "base",
        filter: `(${config.groupAttribute}:${IN_CHAIN}:=${escapeFilterValue(mapping.group)})`,
        attributes: ["1.1"],
        sizeLimit: 1,
      }),
      "Group check",
    );
    return result.searchEntries.length > 0;
  }

  private async safeUnbind(client: LdapClientLike | null): Promise<void> {
    if (client === null) return;
    try {
      await this.deadline(client.unbind(), "Unbind");
    } catch {
      // Connection already gone.
    }
  }

  /**
   * Check a username and password against the directory and work out the role. Never throws:
   * network or configuration problems come back as `unavailable`.
   */
  async authenticate(
    username: string,
    password: string,
    stored = this.stored(),
  ): Promise<DirectoryLogin> {
    const detail = await this.check(username, password, stored);
    return detail.login;
  }

  private async check(
    username: string,
    password: string,
    stored: StoredLdap,
    steps?: LdapTestResult["steps"],
  ): Promise<{ login: DirectoryLogin; user?: NonNullable<LdapTestResult["user"]> }> {
    const { config } = stored;
    const problems = ldapConfigProblems({ ...config, enabled: true });
    if (problems.length > 0) {
      return { login: { ok: false, reason: "unavailable", message: problems.join("; ") } };
    }
    if (password === "") {
      return { login: { ok: false, reason: "invalid", message: "Empty password" } };
    }
    const step = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
      const started = this.now();
      try {
        const value = await run();
        steps?.push({ step: name, ok: true, message: "OK", ms: Math.max(0, this.now() - started) });
        return value;
      } catch (error) {
        steps?.push({
          step: name,
          ok: false,
          message: error instanceof Error ? error.message : String(error),
          ms: Math.max(0, this.now() - started),
        });
        throw error;
      }
    };
    let client: LdapClientLike | null = null;
    let userClient: LdapClientLike | null = null;
    try {
      try {
        client = await step("Connect", () => this.open(config));
        const service = client;
        await step(stored.config.bindDn === "" ? "Anonymous search" : "Service bind", () =>
          this.serviceBind(service, stored),
        );
      } catch (error) {
        return {
          login: {
            ok: false,
            reason: "unavailable",
            message: error instanceof Error ? error.message : String(error),
          },
        };
      }
      const service = client;
      let entries: LdapEntry[];
      try {
        entries = await step("Find user", () => this.findUser(service, config, username));
      } catch (error) {
        return {
          login: {
            ok: false,
            reason: "unavailable",
            message: error instanceof Error ? error.message : String(error),
          },
        };
      }
      if (entries.length !== 1) {
        steps?.push({
          step: "Match",
          ok: false,
          message:
            entries.length === 0 ? "No user matches the filter" : "More than one user matches",
          ms: 0,
        });
        return { login: { ok: false, reason: "invalid", message: "No unique directory user" } };
      }
      const entry = entries[0] as LdapEntry;
      const canonical = attributeValues(entry, config.usernameAttribute)[0] ?? username;
      const groups = attributeValues(entry, config.groupAttribute);
      const uac = Number(attributeValues(entry, "userAccountControl")[0] ?? "0");
      const disabled = Number.isFinite(uac) && (uac & UAC_DISABLED) !== 0;
      // Group checks run with the service account, before the user's own bind.
      const membership = new Map<LdapGroupMapping, boolean>();
      try {
        await step("Groups", async () => {
          for (const mapping of config.groupMappings) {
            membership.set(
              mapping,
              await this.groupMember(service, config, entry, groups, mapping),
            );
          }
        });
      } catch (error) {
        return {
          login: {
            ok: false,
            reason: "unavailable",
            message: error instanceof Error ? error.message : String(error),
          },
        };
      }
      const { role, matchedGroup } = resolveRole(config, (m) => membership.get(m) === true);
      const user = { dn: entry.dn, username: canonical, groups, role, matchedGroup, disabled };
      // Check the password with a bind as the user, on a fresh connection.
      try {
        const own = await this.open(config);
        userClient = own;
        await step("User bind", () => this.deadline(own.bind(entry.dn, password), "User bind"));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // AD reports a disabled account as a failed bind (data 533).
        if (disabled || /data 533/.test(message)) {
          return { login: { ok: false, reason: "disabled", message: "Account disabled" }, user };
        }
        if (/data 775/.test(message)) {
          return { login: { ok: false, reason: "disabled", message: "Account locked" }, user };
        }
        const code = (error as { code?: unknown }).code;
        if (code === 49 || /invalid credentials|data 52e/i.test(message)) {
          return { login: { ok: false, reason: "invalid", message: "Wrong password" }, user };
        }
        return { login: { ok: false, reason: "unavailable", message }, user };
      }
      if (disabled) {
        return { login: { ok: false, reason: "disabled", message: "Account disabled" }, user };
      }
      if (role === null) {
        return {
          login: { ok: false, reason: "no_role", message: "Not in any mapped group" },
          user,
        };
      }
      return { login: { ok: true, username: canonical, dn: entry.dn, role, groups }, user };
    } finally {
      await this.safeUnbind(userClient);
      await this.safeUnbind(client);
    }
  }

  /** Settings page "Test connection": connect, (StartTLS), bind, read the search base. */
  async testConnection(stored: StoredLdap): Promise<LdapTestResult> {
    const steps: LdapTestResult["steps"] = [];
    const problems = ldapConfigProblems({ ...stored.config, enabled: true });
    if (problems.length > 0) return { ok: false, message: problems.join("; "), steps };
    let client: LdapClientLike | null = null;
    const timed = async (name: string, run: () => Promise<unknown>): Promise<void> => {
      const started = this.now();
      try {
        await run();
        steps.push({ step: name, ok: true, message: "OK", ms: Math.max(0, this.now() - started) });
      } catch (error) {
        steps.push({
          step: name,
          ok: false,
          message: error instanceof Error ? error.message : String(error),
          ms: Math.max(0, this.now() - started),
        });
        throw error;
      }
    };
    try {
      await timed(stored.config.startTls ? "Connect + StartTLS" : "Connect", async () => {
        client = await this.open(stored.config);
      });
      const service = client as unknown as LdapClientLike;
      await timed(stored.config.bindDn === "" ? "Anonymous bind" : "Service bind", () =>
        this.serviceBind(service, stored),
      );
      await timed("Read search base", () =>
        this.deadline(
          service.search(stored.config.userBaseDn, {
            scope: "base",
            filter: "(objectClass=*)",
            attributes: ["1.1"],
            sizeLimit: 1,
          }),
          "Search",
        ),
      );
      return { ok: true, message: "Connected, signed in and read the search base.", steps };
    } catch (error) {
      return {
        ok: false,
        message: error instanceof Error ? error.message : String(error),
        steps,
      };
    } finally {
      await this.safeUnbind(client);
    }
  }

  /** Settings page "Test user login": full check without creating the user or a session. */
  async testUser(stored: StoredLdap, username: string, password: string): Promise<LdapTestResult> {
    const steps: LdapTestResult["steps"] = [];
    const { login, user } = await this.check(username, password, stored, steps);
    const message = login.ok
      ? `${login.username} would sign in as ${login.role}.`
      : login.reason === "no_role"
        ? "Password OK, but the user is in no mapped group and the default is deny."
        : login.reason === "disabled"
          ? "The account is disabled in the directory."
          : login.reason === "invalid"
            ? "Wrong username or password, or no unique match for the filter."
            : login.message;
    return user === undefined
      ? { ok: login.ok, message, steps }
      : { ok: login.ok, message, steps, user };
  }
}
