import type { DirectoryService } from "./auth/ldap.js";
import type { TlsManager } from "./tls/manager.js";
import type {
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
  preHandlerAsyncHookHandler,
} from "fastify";
import { API_PREFIX, CSRF_HEADER, roleAtLeast } from "@pitikaconsole/shared";
import type { Role, SessionState } from "@pitikaconsole/shared";
import type { z } from "zod";
import type { AuditLog } from "./audit/audit-log.js";
import type { AuthService, ClientInfo, ResolvedSession } from "./auth/service.js";
import type { ServerConfig } from "./config.js";
import type { Db } from "./db/index.js";
import type { EventHub, WsTicketStore } from "./events/hub.js";
import type { InventoryRepository } from "./inventory/repository.js";
import { HttpError, badRequest, forbidden, unauthorized } from "./lib/errors.js";
import { safeEqual } from "./lib/ids.js";
import type { RemoteSessionManager } from "./remote/session-manager.js";
import type { EngineSessionManager } from "./pitikaengine/session-manager.js";
import type { WebSessionManager } from "./proxy/session-manager.js";
import type { HostKeyStore } from "./ssh/host-keys.js";
import type { ServiceManager } from "./services/manager.js";
import type { SshSessionManager } from "./ssh/session-manager.js";
import type { StatusMonitor } from "./status/monitor.js";
import type { Vault } from "./vault/vault.js";
import type { DiscoveryManager } from "./discovery/manager.js";
import type { VulnScanService } from "./vulnscan/service.js";
import type { RecordingService } from "./recordings/service.js";
import type { StorageDeps } from "./recordings/targets.js";
import type { SettingsStore } from "./settings/store.js";
import type { AccessService } from "./access/service.js";
import type { MailService } from "./mail/service.js";
import type { AlertService } from "./alerts/service.js";
import type { BrandingService } from "./branding/service.js";
import type { MfaPolicyStore } from "./auth/mfa-policy.js";
import type { SignInMemory } from "./signin/memory.js";
import type { SignInResolver } from "./signin/resolver.js";
import type { PersonalCredentialStore } from "./vault/personal-store.js";

declare module "fastify" {
  interface FastifyRequest {
    /** Resolved from the session cookie by the onRequest hook; null when signed out. */
    auth: ResolvedSession | null;
  }
}

/** Everything route modules need, created once in buildApp. */
export interface AppContext {
  config: ServerConfig;
  db: Db;
  auth: AuthService;
  vault: Vault;
  audit: AuditLog;
  inventory: InventoryRepository;
  hub: EventHub;
  tickets: WsTicketStore;
  monitor: StatusMonitor;
  hostKeys: HostKeyStore;
  ssh: SshSessionManager;
  remote: RemoteSessionManager;
  /** PitikaEngine sessions (our own engine, beta). */
  engine: EngineSessionManager;
  web: WebSessionManager;
  services: ServiceManager;
  settings: SettingsStore;
  recordings: RecordingService;
  /** Builds recording storage adapters (folder / SFTP / SMB). */
  storageDeps: StorageDeps;
  discovery: DiscoveryManager;
  /** Vulnerability scans (Nuclei). */
  vulnscan: VulnScanService;
  /** AD / LDAP sign-in settings and directory checks. */
  directory: DirectoryService;
  /** The HTTPS certificate (built-in TLS). */
  tls: TlsManager;
  /** Device allocation by user and user group. */
  access: AccessService;
  /** Optional SMTP mail (authenticator reset links, test e-mails). */
  mail: MailService;
  /** Device / service down and up alerts: notifications, Ignore, alert e-mails. */
  alerts: AlertService;
  /** Tell users who can see these devices to refresh their Notifications menu. */
  notifyAlertsChanged: (deviceIds: string[]) => void;
  /** Organisation name + logo (superuser); the copyright notice itself is fixed in the code. */
  branding: BrandingService;
  /** Two-factor authentication policy (superuser). */
  mfaPolicy: MfaPolicyStore;
  /** In-memory AD pass-through and per-connection logins ("Sign in with"). */
  signin: SignInMemory;
  /** Works out the login a connection uses for the person connecting. */
  signinResolver: SignInResolver;
  /** Each user's own personal-vault logins. */
  personal: PersonalCredentialStore;
  /** End open tunnels to devices their user may no longer access (after a grant is removed). */
  closeUnauthorizedSessions: () => void;
  cookieName: string;
}

export function sessionCookieName(secure: boolean): string {
  // The __Host- prefix makes the browser refuse the cookie unless it is Secure, path=/ and
  // host-only, which rules out subdomain cookie injection.
  return secure ? "__Host-pitika_session" : "pitika_session";
}

export function clientInfo(request: FastifyRequest): ClientInfo {
  const agent = request.headers["user-agent"];
  return { ip: request.ip, userAgent: typeof agent === "string" ? agent : null };
}

export function setSessionCookie(ctx: AppContext, reply: FastifyReply, token: string): void {
  void reply.setCookie(ctx.cookieName, token, {
    httpOnly: true,
    secure: ctx.config.cookieSecure,
    sameSite: "strict",
    path: "/",
    maxAge: Math.floor(ctx.config.sessionTtlMs / 1000),
  });
}

export function clearSessionCookie(ctx: AppContext, reply: FastifyReply): void {
  void reply.clearCookie(ctx.cookieName, {
    httpOnly: true,
    secure: ctx.config.cookieSecure,
    sameSite: "strict",
    path: "/",
  });
}

/** Parse a body/query with a zod schema, turning the first issue into a 400. */
export function parse<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
  const result = schema.safeParse(value ?? {});
  if (!result.success) {
    const issue = result.error.issues[0];
    const path = issue?.path.length ? `${issue.path.join(".")}: ` : "";
    throw badRequest(`${path}${issue?.message ?? "Invalid request"}`, "validation_failed");
  }
  return result.data;
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export function isOriginAllowed(request: FastifyRequest, allowedOrigins: string[]): boolean {
  const origin = request.headers.origin;
  if (origin === undefined) return true;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (allowedOrigins.includes(parsed.origin)) return true;
  const host = request.headers.host;
  return host !== undefined && parsed.host === host;
}

/**
 * Root-level hooks: resolve the session from its cookie for every API request, and on every
 * state-changing request check the Origin and, when a session exists, the CSRF token header.
 */
export function installAuthHooks(app: FastifyInstance, ctx: AppContext): void {
  app.decorateRequest("auth", null);

  app.addHook("onRequest", (request, _reply, done) => {
    if (request.url.startsWith(API_PREFIX)) {
      const token = request.cookies[ctx.cookieName];
      request.auth = token === undefined ? null : ctx.auth.resolveSession(token);
    }
    done();
  });

  app.addHook("preHandler", (request, _reply, done) => {
    if (SAFE_METHODS.has(request.method) || !request.url.startsWith(API_PREFIX)) {
      done();
      return;
    }
    if (!isOriginAllowed(request, ctx.config.allowedOrigins)) {
      done(forbidden("Origin not allowed", "origin_not_allowed"));
      return;
    }
    if (request.auth !== null) {
      const header = request.headers[CSRF_HEADER];
      if (typeof header !== "string" || !safeEqual(header, request.auth.session.csrfToken)) {
        done(forbidden("Missing or invalid CSRF token", "csrf_invalid"));
        return;
      }
    }
    done();
  });
}

/** The signed-in user, or a 401/403 when the request may not proceed. */
export function requireRole(ctx: AppContext, minimum: Role): preHandlerAsyncHookHandler {
  // eslint-disable-next-line @typescript-eslint/require-await -- Fastify wants an async hook here.
  return async (request) => {
    const auth = request.auth;
    if (auth === null) throw unauthorized();
    if (auth.session.state === "mfa_enrollment_required") {
      throw forbidden("Set up two-factor authentication first", "mfa_enrollment_required");
    }
    if (auth.session.state !== "authenticated") throw unauthorized("Finish signing in first");
    if (auth.user.passwordChangeRequired) {
      throw forbidden("Choose a new password first", "password_change_required");
    }
    if (!roleAtLeast(auth.user.role, minimum)) {
      ctx.audit.record({
        action: "access.denied",
        result: "denied",
        userId: auth.user.id,
        username: auth.user.username,
        target: `${request.method} ${request.routeOptions.url ?? request.url.split("?")[0] ?? ""}`,
        detail: { required: minimum, role: auth.user.role },
        clientIp: request.ip,
      });
      throw forbidden();
    }
  };
}

/**
 * Shared vault access: the user holds their own copy of the shared vault key (given by the
 * superuser). A pending grant (taken up at their next unlock) does not count yet. Without it
 * nobody, admins included, can see, add, change, delete or attach shared credentials.
 */
export function hasSharedVaultAccess(ctx: AppContext, userId: string): boolean {
  const state = ctx.vault.accessState(userId);
  return state === "active" || state === "must_change";
}

export const NO_SHARED_VAULT_ACCESS_MESSAGE =
  "You don't have shared vault access. Only the superuser can give it.";

export const SHARED_VAULT_LOCKED_MESSAGE = "Unlock the vault to see or manage shared credentials.";

/**
 * Throws 403 no_shared_vault_access (audited) when the caller has no shared vault access, and
 * 423 vault_locked when they have it but the shared vault is not unlocked in this browser session:
 * listing, adding, changing, deleting or attaching shared credentials all need the shared key in
 * memory for this session, not just a grant.
 */
export function assertSharedVaultAccess(ctx: AppContext, request: FastifyRequest): void {
  const auth = request.auth;
  if (auth === null) throw unauthorized();
  if (hasSharedVaultAccess(ctx, auth.user.id)) {
    if (ctx.vault.isLocked(auth.session.id)) {
      throw new HttpError(423, "vault_locked", SHARED_VAULT_LOCKED_MESSAGE);
    }
    return;
  }
  ctx.audit.record({
    action: "access.denied",
    result: "denied",
    userId: auth.user.id,
    username: auth.user.username,
    target: `${request.method} ${request.routeOptions.url ?? request.url.split("?")[0] ?? ""}`,
    detail: { required: "shared_vault_access" },
    clientIp: request.ip,
  });
  throw forbidden(NO_SHARED_VAULT_ACCESS_MESSAGE, "no_shared_vault_access");
}

/** Role check plus shared vault access (for the shared credential routes). */
export function requireSharedVaultAccess(
  ctx: AppContext,
  minimum: Role,
): preHandlerAsyncHookHandler[] {
  // eslint-disable-next-line @typescript-eslint/require-await -- Fastify wants an async hook here.
  const shared: preHandlerAsyncHookHandler = async (request) => {
    assertSharedVaultAccess(ctx, request);
  };
  return [requireRole(ctx, minimum), shared];
}

/** For the MFA endpoints: any session in one of the listed states. */
export function requireSessionState(states: SessionState[]): preHandlerAsyncHookHandler {
  // eslint-disable-next-line @typescript-eslint/require-await -- Fastify wants an async hook here.
  return async (request) => {
    const auth = request.auth;
    if (auth === null) throw unauthorized();
    if (!states.includes(auth.session.state)) {
      throw new HttpError(409, "wrong_session_state", "This step does not apply to your session");
    }
  };
}

/** Narrow request.auth after a guard ran. */
export function authOf(request: FastifyRequest): ResolvedSession {
  if (request.auth === null) throw unauthorized();
  return request.auth;
}

/** Audit helper with the actor and client IP filled in from the request. */
/** Who is connecting, for "Sign in with" (signin/resolver.ts). */
export function signInActorOf(request: FastifyRequest) {
  const auth = authOf(request);
  return {
    userId: auth.user.id,
    sessionId: auth.session.id,
    username: auth.user.username,
    source: auth.user.source,
    externalDn: auth.user.externalDn,
  };
}

export function auditFor(ctx: AppContext, request: FastifyRequest) {
  return (event: Omit<Parameters<AuditLog["record"]>[0], "userId" | "username" | "clientIp">) => {
    ctx.audit.record({
      ...event,
      userId: request.auth?.user.id ?? null,
      username: request.auth?.user.username ?? null,
      clientIp: request.ip,
    });
  };
}
