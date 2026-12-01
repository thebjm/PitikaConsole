// Shared test support. Lives under src/test/ and is excluded from the production build.
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from "fastify";
import { CSRF_HEADER } from "@pitikaconsole/shared";
import type { BuildAppOptions } from "../app.js";
import { buildApp } from "../app.js";
import type { PasswordHashParams } from "../auth/password.js";
import { totpCode } from "../auth/totp.js";
import { loadConfig } from "../config.js";
import type { ServerConfig } from "../config.js";
import type { Probe } from "../status/monitor.js";
import type { KdfParams } from "../vault/crypto.js";
import type { Db } from "../db/index.js";

/** Small Argon2 costs so tests run fast; production defaults are much higher. */
export const FAST_KDF: KdfParams = { memoryKib: 1024, iterations: 1, parallelism: 1 };
export const FAST_HASH: PasswordHashParams = { memoryKib: 1024, iterations: 1, parallelism: 1 };

export const ADMIN = {
  username: "admin",
  password: "Correct-Horse-Battery-9",
  masterPassword: "Vault master passphrase 2026!",
};

export const offlineProbe: Probe = () => Promise.resolve({ online: false, latencyMs: null });

export function testConfig(env: Record<string, string> = {}): ServerConfig {
  return loadConfig({
    NODE_ENV: "test",
    PITIKA_LOG_LEVEL: "silent",
    PITIKA_DATA_DIR: ":memory:",
    PITIKA_STATUS_INTERVAL_SECONDS: "0",
    ...env,
  });
}

export async function testApp(
  overrides: Partial<BuildAppOptions> & { env?: Record<string, string> } = {},
): Promise<FastifyInstance> {
  const { env, ...rest } = overrides;
  return buildApp({
    config: testConfig(env),
    kdfParams: FAST_KDF,
    passwordHashParams: FAST_HASH,
    probe: offlineProbe,
    ...rest,
  });
}

/** A browser stand-in: keeps the session cookie and CSRF token between requests. */
export class TestClient {
  cookie: string | undefined;
  csrfToken: string | undefined;

  constructor(readonly app: FastifyInstance) {}

  async request(options: InjectOptions & { csrf?: boolean }): Promise<LightMyRequestResponse> {
    const { csrf = true, ...rest } = options;
    const headers: Record<string, string> = {
      ...(rest.headers as Record<string, string> | undefined),
    };
    if (this.cookie !== undefined) headers.cookie = this.cookie;
    const method = (rest.method ?? "GET").toUpperCase();
    if (csrf && method !== "GET" && this.csrfToken !== undefined)
      headers[CSRF_HEADER] = this.csrfToken;
    const response = await this.app.inject({ ...rest, headers });
    const setCookie = response.cookies.find((c) => c.name === this.app.ctx.cookieName);
    if (setCookie !== undefined) {
      this.cookie = setCookie.value === "" ? undefined : `${setCookie.name}=${setCookie.value}`;
    }
    if (
      response.statusCode < 300 &&
      response.headers["content-type"]?.toString().startsWith("application/json")
    ) {
      const body: unknown = response.json();
      if (typeof body === "object" && body !== null && "csrfToken" in body) {
        this.csrfToken = String(body.csrfToken);
      }
    }
    return response;
  }

  get(url: string): Promise<LightMyRequestResponse> {
    return this.request({ method: "GET", url });
  }
  post(url: string, payload?: unknown): Promise<LightMyRequestResponse> {
    return this.request({
      method: "POST",
      url,
      ...(payload === undefined ? {} : { payload: payload as object }),
    });
  }
  patch(url: string, payload: unknown): Promise<LightMyRequestResponse> {
    return this.request({ method: "PATCH", url, payload: payload as object });
  }
  put(url: string, payload: unknown): Promise<LightMyRequestResponse> {
    return this.request({ method: "PUT", url, payload: payload as object });
  }
  delete(url: string): Promise<LightMyRequestResponse> {
    return this.request({ method: "DELETE", url });
  }
}

/** Unique-step TOTP: each call moves the fake clock forward so codes are never replays. */
export class FakeClock {
  constructor(public ms = Date.UTC(2026, 10, 28, 12, 0, 0)) {}
  now = (): number => this.ms;
  advance(ms: number): void {
    this.ms += ms;
  }
}

export interface Enrolled {
  client: TestClient;
  totpSecret: string;
}

/** Enrol TOTP for the client's current session; returns the base32 secret. */
export async function enrollMfa(client: TestClient, clock: FakeClock): Promise<string> {
  const enroll = await client.post("/api/v1/auth/mfa/enroll");
  if (enroll.statusCode !== 200) throw new Error(`enroll failed: ${enroll.body}`);
  const { secret } = enroll.json<{ secret: string }>();
  const verify = await client.post("/api/v1/auth/mfa/verify", {
    code: totpCode(secret, clock.now()),
  });
  if (verify.statusCode !== 200) throw new Error(`verify failed: ${verify.body}`);
  clock.advance(30_000);
  return secret;
}

/** First-run setup + MFA enrolment: returns an authenticated admin client. */
export async function setupAdmin(app: FastifyInstance, clock: FakeClock): Promise<Enrolled> {
  const client = new TestClient(app);
  const setup = await client.post("/api/v1/setup", ADMIN);
  if (setup.statusCode !== 200) throw new Error(`setup failed: ${setup.body}`);
  const totpSecret = await enrollMfa(client, clock);
  return { client, totpSecret };
}

/** Password + (optional) TOTP login for an existing account. */
export async function login(
  app: FastifyInstance,
  username: string,
  password: string,
  clock: FakeClock,
  totpSecret?: string,
): Promise<TestClient> {
  const client = new TestClient(app);
  const response = await client.post("/api/v1/auth/login", { username, password });
  if (response.statusCode !== 200) throw new Error(`login failed: ${response.body}`);
  if (totpSecret !== undefined) {
    const mfa = await client.post("/api/v1/auth/mfa", { code: totpCode(totpSecret, clock.now()) });
    if (mfa.statusCode !== 200) throw new Error(`mfa failed: ${mfa.body}`);
    clock.advance(30_000);
  }
  return client;
}

/** Insert a bare user row (for unit tests that need a users.id foreign key). */
export function insertTestUser(
  db: Db,
  id: string,
  role: "admin" | "operator" | "viewer" = "admin",
  username = id,
): void {
  const now = new Date(0).toISOString();
  db.$client
    .prepare(
      "INSERT INTO users (id, username, password_hash, role, created_at, updated_at) VALUES (?, ?, 'x', ?, ?, ?)",
    )
    .run(id, username, role, now, now);
}

/**
 * Give `userId` vault access from the admin's (unlocked) session and unlock it for `user`,
 * replacing the temporary master password with `masterPassword`.
 */
export async function giveVaultAccess(
  admin: TestClient,
  userId: string,
  user: TestClient,
  masterPassword = "Own master password 2026!",
): Promise<void> {
  let grant = await admin.post(`/api/v1/users/${userId}/vault-access`);
  if (grant.statusCode === 403 && grant.body.includes("Designate the superuser")) {
    // Only the superuser gives shared vault access: make the granting admin the superuser.
    const me = await admin.get("/api/v1/auth/me");
    const adminId = me.json<{ user: { id: string } }>().user.id;
    const made = await admin.post("/api/v1/superuser", {
      userId: adminId,
      email: "head@example.test",
    });
    if (made.statusCode !== 200) throw new Error(`superuser failed: ${made.body}`);
    grant = await admin.post(`/api/v1/users/${userId}/vault-access`);
  }
  if (grant.statusCode !== 200) throw new Error(`grant failed: ${grant.body}`);
  const { temporaryMasterPassword } = grant.json<{ temporaryMasterPassword: string }>();
  const unlock = await user.post("/api/v1/vault/unlock", {
    masterPassword: temporaryMasterPassword,
    newMasterPassword: masterPassword,
  });
  if (unlock.statusCode !== 200) throw new Error(`unlock failed: ${unlock.body}`);
}
