import { existsSync } from "node:fs";
import type http from "node:http";
import https from "node:https";
import { join, resolve } from "node:path";
import Fastify from "fastify";
import type { FastifyError, FastifyInstance, FastifyServerOptions } from "fastify";
import cookie from "@fastify/cookie";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import websocket from "@fastify/websocket";
import { API_PREFIX, SSH_TUNNEL_MAX_FRAME_BYTES } from "@pitikaconsole/shared";
import type { ApiErrorBody, Connection } from "@pitikaconsole/shared";
import { AuditLog } from "./audit/audit-log.js";
import { auditRoutes } from "./audit/routes.js";
import { AuthKey } from "./auth/auth-key.js";
import { PasswordHasher } from "./auth/password.js";
import type { PasswordHashParams } from "./auth/password.js";
import { authRoutes } from "./auth/routes.js";
import { passwordResetRoutes } from "./auth/password-reset-routes.js";
import { AuthService, DEFAULT_AUTH_POLICY } from "./auth/service.js";
import { userRoutes } from "./auth/user-routes.js";
import type { ServerConfig } from "./config.js";
import type { AppContext } from "./context.js";
import { installAuthHooks, sessionCookieName } from "./context.js";
import { openDatabase } from "./db/index.js";
import { EventHub, WsTicketStore } from "./events/hub.js";
import { cleanupDriveFolder } from "./remote/drive.js";
import { remoteRoutes } from "./remote/routes.js";
import { engineRoutes } from "./pitikaengine/routes.js";
import { EngineSessionManager } from "./pitikaengine/session-manager.js";
import { RemoteSessionManager } from "./remote/session-manager.js";
import { InventoryRepository } from "./inventory/repository.js";
import { inventoryRoutes } from "./inventory/routes.js";
import { HttpError } from "./lib/errors.js";
import { loggerOptions } from "./logger.js";
import { ESCAPE_CSP, ESCAPE_PAGE, isFrameEscape, webProxyRoutes } from "./proxy/routes.js";
import { WebSessionManager } from "./proxy/session-manager.js";
import { ServiceManager } from "./services/manager.js";
import { serviceRoutes } from "./services/routes.js";
import { healthRoute } from "./routes/health.js";
import { wsRoute } from "./routes/ws.js";
import { HostKeyStore } from "./ssh/host-keys.js";
import { sshRoutes } from "./ssh/routes.js";
import { SshSessionManager } from "./ssh/session-manager.js";
import { StatusMonitor } from "./status/monitor.js";
import { AlertService } from "./alerts/service.js";
import { alertRoutes } from "./alerts/routes.js";
import type { Probe } from "./status/monitor.js";
import type { KdfParams } from "./vault/crypto.js";
import { Vault, VaultLockedError } from "./vault/vault.js";
import { vaultRoutes } from "./vault/routes.js";
import { currentVaultScope, runInVaultSession } from "./vault/scope.js";
import { SignInMemory } from "./signin/memory.js";
import { LoginRequiredError, SignInResolver } from "./signin/resolver.js";
import { PersonalCredentialStore } from "./vault/personal-store.js";
import { personalRoutes } from "./vault/personal-routes.js";
import { AccessService } from "./access/service.js";
import { accessRoutes } from "./access/routes.js";
import { accountRoutes } from "./auth/account-routes.js";
import { MailService } from "./mail/service.js";
import { SERVER_VERSION } from "./version.js";
import { BrandingService } from "./branding/service.js";
import { brandingRoutes } from "./branding/routes.js";
import { preferenceRoutes } from "./auth/preference-routes.js";
import { DiscoveryManager } from "./discovery/manager.js";
import { discoveryRoutes } from "./discovery/routes.js";
import { VulnScanService } from "./vulnscan/service.js";
import { vulnScanRoutes } from "./vulnscan/routes.js";
import type { NucleiSpawner } from "./vulnscan/nuclei.js";
import type { HostResolver } from "./vulnscan/targets.js";
import type { HintProbes } from "./discovery/hints.js";
import type { TcpProbe } from "./discovery/scanner.js";
import { importRoutes } from "./import/routes.js";
import { RecordingService } from "./recordings/service.js";
import { SmbClientDetector } from "./recordings/smb.js";
import { storageAdapter } from "./recordings/targets.js";
import type { StorageDeps } from "./recordings/targets.js";
import { recordingStorageRoutes } from "./recordings/storage-routes.js";
import { recordingRoutes } from "./recordings/routes.js";
import { SettingsStore } from "./settings/store.js";
import { adminSettingsRoutes } from "./settings/admin-routes.js";
import { MfaPolicyStore, initialMfaPolicy } from "./auth/mfa-policy.js";
import { mfaPolicyRoutes } from "./auth/mfa-policy-routes.js";
import { DirectoryService } from "./auth/ldap.js";
import type { LdapClientFactory } from "./auth/ldap.js";
import { TlsManager } from "./tls/manager.js";
import { effectiveVaultIdleMs, settingsRoutes } from "./settings/routes.js";

export interface BuildAppOptions {
  config: ServerConfig;
  /** Override the logger, e.g. a capture stream in tests. Defaults to the redacting pino logger. */
  logger?: FastifyServerOptions["logger"];
  startedAt?: number;
  /** Test hooks: cheaper Argon2 parameters, a fake clock and a fake reachability probe. */
  kdfParams?: KdfParams;
  passwordHashParams?: PasswordHashParams;
  now?: () => number;
  probe?: Probe;
  /** Test hooks for discovery: a fake TCP probe and fake banner / DNS probes. */
  discoveryProbe?: TcpProbe;
  discoveryHints?: HintProbes;
  /** Test hooks for vulnerability scans: a fake engine launcher and a fake DNS resolver. */
  nucleiSpawner?: NucleiSpawner;
  vulnResolver?: HostResolver;
  /** Test hook: a fake LDAP client. */
  ldapClientFactory?: LdapClientFactory;
  /** Test hook: extra CA (PEM) trusted for SMTP, for an in-process fake mail server. */
  smtpCa?: string;
}

declare module "fastify" {
  interface FastifyInstance {
    /** Services behind the routes; exposed for tests and the entry point. */
    ctx: AppContext;
  }
}

/**
 * Strict CSP for the app itself. connect-src 'self' covers same-origin ws:/wss: in current
 * browsers. frame-src 'self' allows only the web-tab iframes, which load /proxy/... from this
 * origin; those responses carry their own sandbox CSP (see proxy/routes.ts). The app itself can
 * never be framed (frame-ancestors 'none').
 */
export const CONTENT_SECURITY_POLICY = {
  useDefaults: false,
  directives: {
    defaultSrc: ["'self'"],
    baseUri: ["'self'"],
    scriptSrc: ["'self'"],
    styleSrc: ["'self'"],
    // blob: is @pitikaconsole/remote-client's fallback for drawing RDP/VNC images in browsers without
    // createImageBitmap (images it decodes itself, never remote URLs).
    imgSrc: ["'self'", "data:", "blob:"],
    fontSrc: ["'self'"],
    connectSrc: ["'self'"],
    manifestSrc: ["'self'"],
    workerSrc: ["'self'"],
    frameSrc: ["'self'"],
    frameAncestors: ["'none'"],
    objectSrc: ["'none'"],
    formAction: ["'self'"],
    upgradeInsecureRequests: null,
  },
};

/**
 * Cache policy for the built web app. Vite's hashed bundles under /assets/ never change, so they
 * may be cached for a year; everything else (index.html, sw.js, the manifest, icons) is
 * revalidated on every load so a new release, and its service worker, are picked up at once.
 */
export function staticCacheControl(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/");
  if (/\/assets\/[^/]+-[A-Za-z0-9_-]{8,}\.[a-z0-9]+$/.test(normalized)) {
    return "public, max-age=31536000, immutable";
  }
  return "no-cache";
}

const STATUS_CODES: Record<number, string> = {
  400: "bad_request",
  401: "unauthorized",
  403: "forbidden",
  404: "not_found",
  405: "method_not_allowed",
  409: "conflict",
  413: "payload_too_large",
  415: "unsupported_media_type",
  423: "locked",
  429: "rate_limited",
};

export async function buildApp(options: BuildAppOptions): Promise<FastifyInstance> {
  const { config } = options;
  const now = options.now ?? Date.now;
  // The database and auth.key come first: the HTTPS certificate lives there and the server
  // cannot be created without it.
  const database = openDatabase(config.dataDir);
  const authKey = await AuthKey.load(config.dataDir);
  const tls = new TlsManager({
    db: database.db,
    authKey,
    extraSans: config.tlsSans,
    enabled: config.tlsEnabled,
    httpRedirectPort: config.httpRedirectPort,
    now,
  });
  let httpsServer: https.Server | null = null;
  const app = Fastify({
    logger: options.logger ?? loggerOptions(config),
    trustProxy: config.trustProxy,
    bodyLimit: 1024 * 1024,
    ...(config.tlsEnabled
      ? {
          // Built-in HTTPS. A custom server (rather than Fastify's `https` option) keeps the
          // instance typed as a plain HTTP server for every route plugin, and gives us the
          // tls.Server for setSecureContext (certificate changes without a restart).
          serverFactory: (handler: http.RequestListener) => {
            httpsServer = https.createServer(
              { ...tls.init(), minVersion: "TLSv1.2", ALPNProtocols: ["http/1.1"] },
              handler,
            );
            const server = httpsServer;
            tls.attach((secure) => {
              server.setSecureContext(secure);
            });
            return server;
          },
        }
      : {}),
  });

  // ───────────── Services ─────────────
  const audit = new AuditLog(database.db, now);
  const hub = new EventHub();
  const inventory = new InventoryRepository(database.db, now);
  const auth = new AuthService(
    database.db,
    new PasswordHasher(options.passwordHashParams),
    authKey,
    {
      ...DEFAULT_AUTH_POLICY,
      sessionTtlMs: config.sessionTtlMs,
      sessionIdleMs: config.sessionIdleMs,
      mfaRequiredForAll: config.requireMfaForAll,
    },
    now,
  );
  const directory = new DirectoryService({
    db: database.db,
    authKey,
    timeoutMs: config.ldapTimeoutMs,
    now,
    ...(options.ldapClientFactory ? { clientFactory: options.ldapClientFactory } : {}),
  });
  auth.directory = directory;
  // The superuser's 2FA policy decides who must use an authenticator. Until one is saved, the
  // starting default comes from PITIKA_REQUIRE_MFA_FOR_ALL / LAN mode (config.requireMfaForAll).
  const mfaPolicy = new MfaPolicyStore(database.db, initialMfaPolicy(config.requireMfaForAll), now);
  auth.mfaPolicy = mfaPolicy;
  const vault = new Vault({
    db: database.db,
    idleTimeoutMs: config.vaultIdleMs,
    now,
    ...(options.kdfParams ? { kdfParams: options.kdfParams } : {}),
    sessionExists: (id) => auth.sessionExists(id),
    onChange: ({ sessionId, userId, locked, reason }) => {
      // Vault state is per browser session now: only that session's sockets hear about it.
      hub.sendToSession(sessionId, { type: "vault.state", locked });
      if (reason === "idle" || reason === "access_revoked" || reason === "access_reset") {
        const user = auth.findUser(userId);
        audit.record({
          action: reason === "idle" ? "vault.autolock" : "vault.lock",
          result: "success",
          userId,
          username: user?.username ?? null,
          ...(reason === "idle" ? {} : { detail: { reason } }),
        });
      }
    },
  });
  auth.vaultAccessOf = (userId) => vault.accessState(userId);
  auth.personalVaultOf = (userId) => vault.personalState(userId);
  const signin = new SignInMemory({ sessionExists: (id) => auth.sessionExists(id), now });
  inventory.ephemeral = signin;
  const personal = new PersonalCredentialStore(database.db, vault, now);
  const signinResolver = new SignInResolver(signin, personal);
  auth.onSessionRotated = (oldId, newId) => {
    vault.renameSession(oldId, newId);
    signin.renameSession(oldId, newId);
  };
  /**
   * Service panels: the connection as the person asking (the request's vault scope) uses it.
   * Shared → as saved. AD → the AD password held for this session. Personal → their remembered
   * personal login. Ask (or anything missing) → the login typed into the panel, else 409.
   */
  const signInForServices = (connection: Connection): Connection => {
    if (connection.signIn === "shared") return connection;
    const scope = currentVaultScope();
    if (scope?.kind !== "session") throw new LoginRequiredError("ask", null, false);
    const panel = signin.panelLogin(scope.sessionId, connection.id);
    if (panel !== null) return { ...connection, credentialId: panel };
    const userId = auth.sessionUserId(scope.sessionId);
    const user = userId === null ? undefined : auth.findUser(userId);
    if (user === undefined) throw new LoginRequiredError("ask", null, false);
    const id = signinResolver.resolve(
      {
        userId: user.id,
        sessionId: scope.sessionId,
        username: user.username,
        source: user.source,
        externalDn: user.externalDn,
      },
      connection,
    );
    if (id === null) return connection;
    signin.setPanelLogin(scope.sessionId, connection.id, id);
    return { ...connection, credentialId: id };
  };
  const access = new AccessService(database.db, now);
  auth.onDirectoryLogin = (user, groups) => {
    const { added, removed } = access.syncDirectoryGroups(user.id, groups);
    if (added.length > 0 || removed.length > 0) {
      audit.record({
        action: "usergroup.sync",
        result: "success",
        userId: user.id,
        username: user.username,
        detail: { added, removed },
      });
    }
  };
  /** Device status goes only to clients whose user may see that device. */
  const mayAccess = (userId: string, deviceId: string): boolean => {
    const user = auth.findUser(userId);
    return user !== undefined && !user.disabled && access.canAccessDevice(user, deviceId);
  };
  const notifyAlertsChanged = (deviceIds: string[]): void => {
    hub.broadcastWhere({ type: "notifications.changed" }, (client) =>
      deviceIds.some((deviceId) => mayAccess(client.userId, deviceId)),
    );
  };
  // Filled in below, once mail exists (the monitor only calls it after a sweep).
  let alerts: AlertService | null = null;
  const monitor = new StatusMonitor({
    listTargets: () => inventory.monitorTargets(),
    onChange: (status) => {
      hub.broadcastWhere({ type: "device.status", ...status }, (client) =>
        mayAccess(client.userId, status.deviceId),
      );
    },
    onAlerts: (events) => {
      alerts?.handle(events);
    },
    isIgnored: (deviceId, connectionId) => alerts?.isIgnored(deviceId, connectionId) ?? false,
    intervalMs: config.statusIntervalMs,
    timeoutMs: config.statusTimeoutMs,
    confirmChecks: config.alertConfirmChecks,
    now,
    ...(options.probe ? { probe: options.probe } : {}),
  });
  const hostKeys = new HostKeyStore(database.db, now);
  const settings = new SettingsStore(database.db, now);
  // New Telnet/VNC/RDP connections get the engine from Settings → PitikaEngine (default:
  // PitikaEngine). Existing connections are never changed by this.
  inventory.defaultEngine = () => settings.get().engine.defaultEngine;
  auth.passwordPolicies = () => {
    const security = settings.get().security;
    return { login: security.loginPasswordPolicy, master: security.masterPasswordPolicy };
  };
  const mail = new MailService({
    db: database.db,
    authKey,
    timeoutMs: config.ldapTimeoutMs,
    now,
    ...(options.smtpCa === undefined ? {} : { ca: options.smtpCa }),
  });
  alerts = new AlertService({
    db: database.db,
    mail,
    targets: () => inventory.monitorTargets(),
    canSee: mayAccess,
    notify: notifyAlertsChanged,
    onMailError: (error, recipient) => {
      app.log.warn({ err: error, recipient }, "alert e-mail failed");
    },
    now,
  });
  const smbDetector = new SmbClientDetector(config.smbclientPath, now);
  const storageDeps: StorageDeps = {
    stagingDir: config.recordingDir,
    remoteStagingDir: config.engineRecordingDir === null ? null : config.recordingLocalDir,
    inventory,
    readSecret: (credentialId) => inventory.revealSecretForServerUse(credentialId, vault),
    isVaultLocked: () => vault.isLocked(),
    hostKeys,
    audit: (event) => {
      audit.record(event);
    },
    connectTimeoutMs: config.sshConnectTimeoutMs,
    smbDetector,
    smbclientPath: config.smbclientPath,
    storageTimeoutMs: config.storageTimeoutMs,
  };
  const MB = 1024 * 1024;
  const recordings = new RecordingService({
    db: database.db,
    settings: () => settings.get(),
    recordingDir: config.recordingDir,
    engineDir: config.engineRecordingDir,
    localDir: config.recordingLocalDir,
    // Panel values win; the environment gives the defaults.
    maxBytes: () => {
      const mb = settings.get().recordings.maxRecordingMb;
      return mb === null ? config.recordingMaxBytes : mb * MB;
    },
    maxTotalBytes: () => {
      const mb = settings.get().recordings.maxTotalMb;
      return mb === null ? config.recordingMaxTotalBytes : mb * MB;
    },
    audit: (event) => {
      audit.record(event);
    },
    storageFor: (storage, format) => storageAdapter(storageDeps, storage, { format }),
    now,
  });
  const discovery = new DiscoveryManager({
    audit: (event) => {
      audit.record(event);
    },
    findDevices: (hosts) => inventory.devicesByHost(hosts),
    maxHosts: config.discoveryMaxHosts,
    concurrency: config.discoveryConcurrency,
    timeoutMs: config.discoveryTimeoutMs,
    ratePerSecond: config.discoveryRatePerSecond,
    ...(options.discoveryProbe === undefined ? {} : { probe: options.discoveryProbe }),
    ...(options.discoveryHints === undefined ? {} : { hints: options.discoveryHints }),
    now,
  });
  const vulnscan = new VulnScanService({
    db: database.db,
    audit: (event) => {
      audit.record(event);
    },
    allowPublic: () => settings.get().discovery.allowPublicRanges,
    nucleiPath: config.nucleiPath,
    bundledTemplatesDir: config.nucleiTemplatesDir,
    workDir: config.dataDir === ":memory:" ? null : join(config.dataDir, "vulnscan"),
    ...(options.nucleiSpawner === undefined ? {} : { spawner: options.nucleiSpawner }),
    ...(options.vulnResolver === undefined ? {} : { resolver: options.vulnResolver }),
    now,
  });
  const ssh = new SshSessionManager({
    inventory,
    releaseCredential: (id) => {
      signin.release(id);
    },
    readSecret: (credentialId) => inventory.revealSecretForServerUse(credentialId, vault),
    isVaultLocked: () => vault.isLocked(),
    hostKeys,
    audit: (event) => {
      audit.record(event);
    },
    isAuthSessionActive: (id) => auth.isSessionActive(id),
    touchAuthSession: (id) => {
      auth.touchSession(id);
    },
    maxSessionsPerUser: config.sshMaxSessionsPerUser,
    connectTimeoutMs: config.sshConnectTimeoutMs,
    hostKeyPromptMs: config.sshHostKeyPromptMs,
    recordings,
    now,
  });
  hub.link((predicate) => {
    ssh.closeWhere(predicate);
  });
  const remoteDriveLocalDir = config.engineDriveLocalDir;
  const remote = new RemoteSessionManager({
    inventory,
    releaseCredential: (id) => {
      signin.release(id);
    },
    readSecret: (credentialId) => inventory.revealSecretForServerUse(credentialId, vault),
    isVaultLocked: () => vault.isLocked(),
    audit: (event) => {
      audit.record(event);
    },
    isAuthSessionActive: (id) => auth.isSessionActive(id),
    touchAuthSession: (id) => {
      auth.touchSession(id);
    },
    engine: { host: config.engineHost, port: config.enginePort },
    maxSessionsPerUser: config.remoteMaxSessionsPerUser,
    connectTimeoutMs: config.engineConnectTimeoutMs,
    driveRoot: config.engineDriveRoot,
    maxUploadBytes: config.remoteMaxUploadBytes,
    maxDownloadBytes: config.remoteMaxDownloadBytes,
    recordings,
    ...(remoteDriveLocalDir !== undefined && config.engineDriveRoot !== null
      ? {
          cleanupDrive: (drivePath: string) => {
            cleanupDriveFolder(config.engineDriveRoot ?? "", remoteDriveLocalDir, drivePath);
          },
        }
      : {}),
    now,
  });
  hub.link((predicate) => {
    remote.closeWhere(predicate);
  });
  const engine = new EngineSessionManager({
    binaryPath: config.pitikaEnginePath,
    audit: (event) => {
      audit.record(event);
    },
    isAuthSessionActive: (id) => auth.isSessionActive(id),
    touchAuthSession: (id) => {
      auth.touchSession(id);
    },
    maxSessions: config.pitikaEngineMaxSessions,
    maxSessionsPerUser: config.pitikaEngineMaxSessionsPerUser,
    connectTimeoutMs: config.pitikaEngineConnectTimeoutMs,
    connections: {
      inventory,
      readSecret: (credentialId) => inventory.revealSecretForServerUse(credentialId, vault),
      isVaultLocked: () => vault.isLocked(),
      releaseCredential: (id) => {
        signin.release(id);
      },
      recordings,
      // E4: the RDP shared drive. The engine runs inside this server's container, so the
      // folder this server sees is the one the engine serves to Windows.
      ...(config.engineDriveRoot !== null
        ? {
            drive: {
              root: remoteDriveLocalDir ?? config.engineDriveRoot,
              maxUploadBytes: config.remoteMaxUploadBytes,
              maxDownloadBytes: config.remoteMaxDownloadBytes,
            },
          }
        : {}),
      audit: (event) => {
        audit.record(event);
      },
    },
    compress: config.pitikaEngineCompress,
    now,
  });
  hub.link((predicate) => {
    engine.closeWhere(predicate);
  });
  const web = new WebSessionManager({
    inventory,
    readSecret: (credentialId) => inventory.revealSecretForServerUse(credentialId, vault),
    isVaultLocked: () => vault.isLocked(),
    audit: (event) => {
      audit.record(event);
    },
    isAuthSessionActive: (id) => auth.isSessionActive(id),
    touchAuthSession: (id) => {
      auth.touchSession(id);
    },
    maxSessionsPerUser: config.webMaxSessionsPerUser,
    idleMs: config.webIdleMs,
    now,
  });
  hub.link((predicate) => {
    web.closeWhere(predicate);
  });
  const services = new ServiceManager({
    inventory,
    signInFor: signInForServices,
    readSecret: (credentialId) => inventory.revealSecretForServerUse(credentialId, vault),
    isVaultLocked: () => vault.isLocked(),
    hostKeys,
    audit: (event) => {
      audit.record(event);
    },
    isAuthSessionActive: (id) => auth.isSessionActive(id),
    commandTimeoutMs: config.servicesCommandTimeoutMs,
    connectTimeoutMs: config.sshConnectTimeoutMs,
    maxLogStreamsPerUser: config.servicesMaxLogStreamsPerUser,
    logTailLines: config.servicesLogTailLines,
    logMaxLinesPerSecond: config.servicesLogMaxLinesPerSecond,
    logMaxMs: config.servicesLogMaxMs,
    now,
  });
  hub.link((predicate) => {
    services.closeWhere(predicate);
  });
  const ctx: AppContext = {
    config,
    db: database.db,
    auth,
    vault,
    audit,
    inventory,
    hub,
    tickets: new WsTicketStore(30_000, now),
    monitor,
    hostKeys,
    ssh,
    remote,
    engine,
    web,
    services,
    settings,
    mfaPolicy,
    signin,
    signinResolver,
    personal,
    recordings,
    storageDeps,
    discovery,
    vulnscan,
    directory,
    tls,
    access,
    mail,
    alerts,
    notifyAlertsChanged,
    branding: new BrandingService(database.db, SERVER_VERSION, now),
    closeUnauthorizedSessions: () => {
      hub.closeWhere(
        (client) => client.deviceId !== undefined && !mayAccess(client.userId, client.deviceId),
      );
    },
    cookieName: sessionCookieName(config.cookieSecure),
  };
  app.decorate("ctx", ctx);

  const sessionPurge = setInterval(() => {
    auth.purgeExpiredSessions();
  }, 10 * 60_000);
  sessionPurge.unref();

  app.addHook("onReady", (done) => {
    vault.setIdleTimeoutMs(effectiveVaultIdleMs(ctx));
    vault.startAutoLock();
    monitor.start();
    ssh.start();
    remote.start();
    engine.start();
    web.start();
    services.start();
    recordings.start();
    discovery.start();
    vulnscan.start();
    const mfa = mfaPolicy.get();
    app.log.info(
      { mode: mfa.policy.mode, source: mfa.source },
      mfa.source === "saved"
        ? "Two-factor authentication policy (set in Settings)"
        : "Two-factor authentication policy (starting default; the superuser can change it in Settings)",
    );
    done();
  });
  app.addHook("onClose", (_instance, done) => {
    clearInterval(sessionPurge);
    monitor.stop();
    ssh.stop();
    remote.stop();
    engine.stop();
    web.stop();
    services.stop();
    recordings.stop();
    discovery.stop();
    vulnscan.stop();
    vault.stop();
    signin.stop();
    hub.closeAll();
    database.close();
    done();
  });

  // ───────────── HTTP plumbing ─────────────
  await app.register(helmet, {
    contentSecurityPolicy: CONTENT_SECURITY_POLICY,
    crossOriginEmbedderPolicy: false,
    hsts: config.env === "production",
  });
  await app.register(cookie);
  await app.register(rateLimit, { global: false });
  // The SSH tunnel carries terminal bytes, so the socket-level cap is the tunnel frame size. The
  // control channel enforces its own 4 KiB limit per message (see routes/ws.ts).
  await app.register(websocket, { options: { maxPayload: SSH_TUNNEL_MAX_FRAME_BYTES } });

  // JSON only: a text/plain body is a "simple" cross-site request that skips CORS preflight.
  app.removeContentTypeParser("text/plain");

  app.setErrorHandler((error: FastifyError | HttpError | Error, request, reply) => {
    if (error instanceof HttpError) {
      return reply.code(error.statusCode).headers(error.headers).send(error.toBody());
    }
    if (error instanceof VaultLockedError) {
      const body: ApiErrorBody = {
        error: {
          code: "vault_locked",
          message: "The vault is locked. Unlock it with your own master password first.",
        },
      };
      return reply.code(423).send(body);
    }
    const statusCode = "statusCode" in error ? error.statusCode : undefined;
    const status = statusCode !== undefined && statusCode >= 400 ? statusCode : 500;
    if (status >= 500) request.log.error({ err: error }, "request failed");
    const body: ApiErrorBody = {
      error: {
        code: status >= 500 ? "internal_error" : (STATUS_CODES[status] ?? "bad_request"),
        message:
          status >= 500
            ? "Internal server error"
            : status === 429
              ? "Too many requests. Wait a minute and try again."
              : error.message,
      },
    };
    return reply.code(status).send(body);
  });

  // Web tabs: a device page that navigated its frame to "/something" outside /proxy/.
  app.addHook("onRequest", (request, reply, done) => {
    if (!isFrameEscape(request)) {
      done();
      return;
    }
    reply.raw.removeHeader("content-security-policy");
    void reply
      .header("content-security-policy", ESCAPE_CSP)
      .header("cache-control", "no-store")
      .header("referrer-policy", "no-referrer")
      .type("text/html; charset=utf-8")
      .send(ESCAPE_PAGE);
  });

  installAuthHooks(app, ctx);

  // Every route handler runs with its browser session's vault key (see vault/scope.ts): code
  // reading a saved credential for this request can only use this session's unlocked key.
  app.addHook("onRoute", (route) => {
    const handler = route.handler as (this: unknown, ...args: unknown[]) => unknown;
    route.handler = function (this: unknown, ...args: unknown[]) {
      const request = args.find(
        (arg): arg is { auth: { session: { id: string } } | null } =>
          typeof arg === "object" && arg !== null && "auth" in arg,
      );
      return runInVaultSession(request?.auth?.session.id ?? null, () => handler.apply(this, args));
    };
  });

  // ───────────── Routes ─────────────
  await app.register(healthRoute, {
    version: SERVER_VERSION,
    startedAt: options.startedAt ?? now(),
  });
  await app.register(authRoutes, { ctx });
  await app.register(passwordResetRoutes, { ctx });
  await app.register(userRoutes, { ctx });
  await app.register(vaultRoutes, { ctx });
  await app.register(personalRoutes, { ctx });
  await app.register(accountRoutes, { ctx });
  await app.register(accessRoutes, { ctx });
  await app.register(inventoryRoutes, { ctx });
  await app.register(auditRoutes, { ctx });
  await app.register(wsRoute, { ctx });
  await app.register(sshRoutes, { ctx });
  await app.register(remoteRoutes, { ctx });
  await app.register(engineRoutes, { ctx });
  await app.register(webProxyRoutes, { ctx });
  await app.register(serviceRoutes, { ctx });
  await app.register(preferenceRoutes, { ctx, now });
  await app.register(settingsRoutes, { ctx });
  await app.register(adminSettingsRoutes, { ctx });
  await app.register(mfaPolicyRoutes, { ctx });
  await app.register(alertRoutes, { ctx });
  await app.register(discoveryRoutes, { ctx });
  await app.register(vulnScanRoutes, { ctx });
  await app.register(importRoutes, { ctx });
  await app.register(recordingRoutes, { ctx });
  await app.register(recordingStorageRoutes, { ctx });
  await app.register(brandingRoutes, { ctx });

  const webRoot = config.webDistDir === undefined ? undefined : resolve(config.webDistDir);
  if (webRoot !== undefined) {
    if (!existsSync(resolve(webRoot, "index.html"))) {
      throw new Error(`PITIKA_WEB_DIST_DIR has no index.html: ${webRoot}`);
    }
    await app.register(fastifyStatic, {
      root: webRoot,
      index: ["index.html"],
      wildcard: false,
      // fastify-static's own Cache-Control is replaced by staticCacheControl() below.
      cacheControl: false,
      setHeaders: (reply, filePath) => {
        void reply.header("cache-control", staticCacheControl(filePath));
      },
    });
  }

  app.setNotFoundHandler((request, reply) => {
    const path = request.url.split("?")[0] ?? "";
    // Single-page app: unknown non-API GETs get index.html so client routes survive a reload.
    if (webRoot !== undefined && request.method === "GET" && !path.startsWith(API_PREFIX)) {
      return reply.type("text/html").header("cache-control", "no-cache").sendFile("index.html");
    }
    const body: ApiErrorBody = { error: { code: "not_found", message: "Not found" } };
    return reply.code(404).send(body);
  });

  return app;
}
