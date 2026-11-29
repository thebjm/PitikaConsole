import { eq } from "drizzle-orm";
import { DEFAULT_MAIL_CONFIG, MailConfigSchema, mailConfigProblems } from "@pitikaconsole/shared";
import type { MailConfig, MailSettingsResponse } from "@pitikaconsole/shared";
import type { AuthKey } from "../auth/auth-key.js";
import type { Db } from "../db/index.js";
import { appSettings } from "../db/schema.js";
import { nowIso } from "../lib/ids.js";
import { SmtpError, sendMail } from "./smtp.js";

const KEY = "mail";
const PASSWORD_CONTEXT = "mail:smtp-password";

export interface MailServiceOptions {
  db: Db;
  authKey: AuthKey;
  timeoutMs: number;
  now?: () => number;
  /** Extra CA (PEM) to trust; tests use it for their fake server. */
  ca?: string;
}

interface StoredMail {
  config: MailConfig;
  password: string | null;
}

/** A partial config where present keys may still be undefined (zod partial output). */
export type MailConfigPatch = { [K in keyof MailConfig]?: MailConfig[K] | undefined };

function defined(value: MailConfigPatch | undefined): Partial<MailConfig> {
  if (value === undefined) return {};
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined));
}

/**
 * Optional outgoing mail (SMTP). Nothing depends on it: when it is off, authenticator recovery
 * uses recovery codes and admin resets only. The SMTP password is sealed with auth.key (mail is
 * needed before anyone unlocks the vault) and is never returned by the API.
 */
export class MailService {
  private readonly now: () => number;

  constructor(private readonly options: MailServiceOptions) {
    this.now = options.now ?? Date.now;
  }

  private stored(): StoredMail {
    const row = this.options.db.select().from(appSettings).where(eq(appSettings.key, KEY)).get();
    const value = (row?.value ?? {}) as { config?: unknown; password?: unknown };
    const parsed = MailConfigSchema.partial().safeParse(value.config ?? {});
    const config: MailConfig = {
      ...DEFAULT_MAIL_CONFIG,
      ...(parsed.success ? defined(parsed.data) : {}),
    };
    let password: string | null = null;
    if (typeof value.password === "string" && value.password !== "") {
      password = this.options.authKey.open(PASSWORD_CONTEXT, Buffer.from(value.password, "base64"));
    }
    return { config, password };
  }

  config(): MailConfig {
    return this.stored().config;
  }

  /** Configured and switched on: e-mail features (reset links) are offered. */
  ready(): boolean {
    const config = this.config();
    return config.enabled && mailConfigProblems(config).length === 0;
  }

  response(): MailSettingsResponse {
    const { config, password } = this.stored();
    return { config, passwordSet: password !== null };
  }

  /** Merge a partial update; `password` undefined keeps, null/"" clears. Returns changed keys. */
  update(
    patch: MailConfigPatch | undefined,
    password: string | null | undefined,
    userId: string | null,
  ): string[] {
    const current = this.stored();
    const config = MailConfigSchema.parse({ ...current.config, ...defined(patch) });
    const problems = mailConfigProblems(config);
    if (problems.length > 0) throw new SmtpError(problems.join("; "), "config");
    const changed = Object.keys(config).filter(
      (key) =>
        JSON.stringify(current.config[key as keyof MailConfig]) !==
        JSON.stringify(config[key as keyof MailConfig]),
    );
    let next = current.password;
    if (password !== undefined) {
      next = password === null || password === "" ? null : password;
      changed.push("password");
    }
    const value = {
      config,
      password:
        next === null ? null : this.options.authKey.seal(PASSWORD_CONTEXT, next).toString("base64"),
    };
    const updatedAt = nowIso(this.now());
    this.options.db
      .insert(appSettings)
      .values({ key: KEY, value, updatedAt, updatedBy: userId })
      .onConflictDoUpdate({ target: appSettings.key, set: { value, updatedAt, updatedBy: userId } })
      .run();
    return changed;
  }

  /** Send with the saved settings, or with unsaved overrides (the Test button). */
  async send(
    to: string,
    subject: string,
    text: string,
    overrides?: { config?: MailConfigPatch | undefined; password?: string | null | undefined },
  ): Promise<void> {
    const stored = this.stored();
    const config: MailConfig = { ...stored.config, ...defined(overrides?.config) };
    const password = overrides?.password !== undefined ? overrides.password : stored.password;
    if (config.host === "" || config.from === "") {
      throw new SmtpError("Enter the SMTP server and the From address first", "config");
    }
    await sendMail(
      {
        host: config.host.replace(/^\[|\]$/g, ""),
        port: config.port,
        security: config.security,
        verifyCertificate: config.verifyCertificate,
        username: config.username,
        password,
        timeoutMs: this.options.timeoutMs,
        ...(this.options.ca === undefined ? {} : { ca: this.options.ca }),
      },
      { from: config.from, fromName: config.fromName, to, subject, text },
    );
  }
}
