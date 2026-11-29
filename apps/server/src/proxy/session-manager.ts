import { Agent as HttpAgent } from "node:http";
import { runInVaultSession } from "../vault/scope.js";
import { Agent as HttpsAgent } from "node:https";
import { ConnectionOptionsSchemas, PROXY_PREFIX, resolveWebTarget } from "@pitikaconsole/shared";
import type { Connection, TunnelSession, WebSessionInfo } from "@pitikaconsole/shared";
import type { AuditEvent } from "../audit/audit-log.js";
import { HttpError, badRequest, notFound } from "../lib/errors.js";
import { nowIso, randomToken, sha256Hex, uuidv7 } from "../lib/ids.js";
import type { SecretReader, SshInventoryView } from "../ssh/params.js";
import type { SessionActor } from "../ssh/session-manager.js";
import { CookieJar } from "./cookie-jar.js";
import { ProxyUrlMapper } from "./url-map.js";

export interface WebSessionManagerOptions {
  inventory: SshInventoryView;
  readSecret: SecretReader;
  isVaultLocked: () => boolean;
  audit: (event: AuditEvent) => void;
  isAuthSessionActive: (authSessionId: string) => boolean;
  touchAuthSession: (authSessionId: string) => void;
  maxSessionsPerUser: number;
  idleMs: number;
  now?: () => number;
}

/** Per sign-in + connection: the device's cookies and localStorage, shared by that user's tabs. */
interface DeviceState {
  jar: CookieJar;
  local: Record<string, string>;
  refs: number;
}

/** Everything the proxy needs for one open web tab. */
export interface WebSessionRecord {
  info: TunnelSession;
  actor: SessionActor;
  tokenHash: string;
  target: URL;
  startPath: string;
  map: ProxyUrlMapper;
  ignoreCert: boolean;
  hostHeader: string | null;
  credentialId: string | null;
  agent: HttpAgent | HttpsAgent;
  state: DeviceState;
  session: Record<string, string>;
  lastActivity: number;
  lastTouch: number;
  requests: number;
  closed: boolean;
  /** Open WebSockets relayed for this tab, closed with it. */
  sockets: Set<{ close: () => void }>;
}

const SWEEP_INTERVAL_MS = 60_000;
const TOUCH_EVERY_MS = 30_000;
/** Total size of one tab's localStorage or sessionStorage copy. */
export const MAX_STORAGE_BYTES = 1024 * 1024;

/** Where a saved web connection points (scheme, host, port, start page), validated. */
export function webOptionsOf(
  connection: Connection,
  deviceHost: string,
): {
  url: URL;
  startPage: string;
  ignoreCert: boolean;
  hostHeader: string | null;
} {
  if (connection.protocol !== "web") throw badRequest("Not a web connection", "config_invalid");
  const parsed = ConnectionOptionsSchemas.web.safeParse(connection.options);
  if (!parsed.success) {
    throw badRequest(
      "This web connection is not set up correctly. Edit it first.",
      "config_invalid",
    );
  }
  const resolved = resolveWebTarget(connection, deviceHost);
  if ("error" in resolved) throw badRequest(`${resolved.error}. Edit it first.`, "config_invalid");
  return {
    url: new URL(resolved.target.origin),
    startPage: resolved.target.startPage,
    ignoreCert: parsed.data.ignoreCert,
    hostHeader: parsed.data.hostHeader ?? null,
  };
}

/**
 * Owns every web tab. A tab is a capability: `/proxy/<connectionId>/<token>/` where the random
 * token (stored hashed) is bound to the PitikaConsole sign-in that opened it and to exactly one
 * saved connection, whose URL origin is the only place the proxy will ever connect to.
 * Page contents are never logged or audited; opening and closing a tab are.
 */
export class WebSessionManager {
  private readonly sessions = new Map<string, WebSessionRecord>();
  private readonly byToken = new Map<string, WebSessionRecord>();
  private readonly devices = new Map<string, DeviceState>();
  private readonly now: () => number;
  private sweepTimer: NodeJS.Timeout | null = null;

  constructor(private readonly options: WebSessionManagerOptions) {
    this.now = options.now ?? Date.now;
  }

  start(): void {
    if (this.sweepTimer !== null) return;
    this.sweepTimer = setInterval(() => {
      this.sweep();
    }, SWEEP_INTERVAL_MS);
    this.sweepTimer.unref();
  }

  stop(): void {
    if (this.sweepTimer !== null) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
    for (const record of [...this.sessions.values()]) this.end(record, "server shutting down");
  }

  sweep(): void {
    const now = this.now();
    for (const record of [...this.sessions.values()]) {
      if (!this.options.isAuthSessionActive(record.actor.authSessionId)) {
        this.end(record, "signed out");
      } else if (now - record.lastActivity > this.options.idleMs) {
        this.end(record, "idle");
      }
    }
    this.purgeDeviceState();
  }

  create(
    actor: SessionActor,
    connectionId: string,
  ): { session: TunnelSession; token: string; expiresAt: number; web: WebSessionInfo } {
    const open = [...this.sessions.values()].filter(
      (record) => record.actor.userId === actor.userId,
    );
    if (open.length >= this.options.maxSessionsPerUser) {
      throw new HttpError(
        429,
        "too_many_sessions",
        `You already have ${String(open.length)} open web tabs. Close one first.`,
      );
    }
    const connection = this.options.inventory.getConnection(connectionId);
    const device = this.options.inventory.getDevice(connection.deviceId);
    const { url, startPage, ignoreCert, hostHeader } = webOptionsOf(connection, device.host);
    if (connection.credentialId !== null) {
      const credential = this.options.inventory.getCredential(connection.credentialId);
      if (credential.secretType !== "password" || credential.username === null) {
        throw badRequest(
          "Web connections can only use a password credential with a user name (HTTP basic auth).",
          "config_invalid",
        );
      }
      if (runInVaultSession(actor.authSessionId, () => this.options.isVaultLocked())) {
        throw new HttpError(
          423,
          "vault_locked",
          "The vault is locked. Unlock it with your own master password before web tabs can use saved credentials.",
        );
      }
    }
    const id = uuidv7(this.now());
    const token = randomToken(32);
    const prefix = `${PROXY_PREFIX}/${connection.id}/${token}`;
    const target = new URL(url.origin);
    const stateKey = `${actor.authSessionId}\u0000${connection.id}`;
    let state = this.devices.get(stateKey);
    if (state === undefined) {
      state = { jar: new CookieJar(this.now), local: {}, refs: 0 };
      this.devices.set(stateKey, state);
    }
    state.refs += 1;
    const agentOptions = { keepAlive: true, maxSockets: 16, timeout: 120_000 };
    const agent =
      target.protocol === "https:"
        ? new HttpsAgent({ ...agentOptions, rejectUnauthorized: !ignoreCert })
        : new HttpAgent(agentOptions);
    const port = Number(target.port || (target.protocol === "https:" ? 443 : 80));
    const info: TunnelSession = {
      id,
      protocol: "web",
      connectionId: connection.id,
      deviceId: device.id,
      deviceName: device.name,
      host: target.hostname,
      port,
      userId: actor.userId,
      username: actor.username,
      state: "ready",
      createdAt: nowIso(this.now()),
      readyAt: nowIso(this.now()),
      jumpHost: null,
      sftpOpen: false,
    };
    const record: WebSessionRecord = {
      info,
      actor,
      tokenHash: sha256Hex(token),
      target,
      startPath: startPage,
      map: new ProxyUrlMapper(target, prefix),
      ignoreCert,
      hostHeader,
      credentialId: connection.credentialId,
      agent,
      state,
      session: {},
      lastActivity: this.now(),
      lastTouch: 0,
      requests: 0,
      closed: false,
      sockets: new Set(),
    };
    this.sessions.set(id, record);
    this.byToken.set(record.tokenHash, record);
    this.audit(record, {
      action: "web.open",
      result: "success",
      target: `session:${id}`,
      detail: { origin: target.origin },
    });
    return {
      session: { ...info },
      token,
      expiresAt: this.now() + this.options.idleMs,
      web: { proxyBase: prefix, startPath: record.startPath, targetOrigin: target.origin },
    };
  }

  /** The open tab for a proxy request, or null (unknown token, other connection, signed out). */
  resolve(connectionId: string, token: string): WebSessionRecord | null {
    if (token.length < 20 || token.length > 100) return null;
    const record = this.byToken.get(sha256Hex(token));
    if (record === undefined || record.closed) return null;
    if (record.info.connectionId !== connectionId) return null;
    if (!this.options.isAuthSessionActive(record.actor.authSessionId)) {
      this.end(record, "signed out");
      return null;
    }
    if (this.now() - record.lastActivity > this.options.idleMs) {
      this.end(record, "idle");
      return null;
    }
    return record;
  }

  /**
   * Record activity on a tab. Page navigations and form posts count as the user being active
   * (they keep the PitikaConsole sign-in alive); background polling by the device UI does not.
   */
  activity(record: WebSessionRecord, userAction: boolean): void {
    const now = this.now();
    record.requests += 1;
    if (!userAction) return;
    record.lastActivity = now;
    if (now - record.lastTouch >= TOUCH_EVERY_MS) {
      record.lastTouch = now;
      this.options.touchAuthSession(record.actor.authSessionId);
    }
  }

  /** `Authorization` for HTTP basic auth from the attached credential (null when none). */
  basicAuth(record: WebSessionRecord): string | null {
    if (record.credentialId === null) return null;
    const credential = this.options.inventory.getCredential(record.credentialId);
    const credentialId = record.credentialId;
    const { secret } = runInVaultSession(record.actor.authSessionId, () =>
      this.options.readSecret(credentialId),
    );
    const pair = `${credential.username ?? ""}:${secret}`;
    return `Basic ${Buffer.from(pair, "utf8").toString("base64")}`;
  }

  has(id: string): boolean {
    const record = this.sessions.get(id);
    return record !== undefined && !record.closed;
  }

  list(actor: SessionActor): TunnelSession[] {
    return [...this.sessions.values()]
      .filter((record) => actor.role === "admin" || record.actor.userId === actor.userId)
      .map((record) => ({ ...record.info }));
  }

  terminate(actor: SessionActor, id: string): TunnelSession {
    const record = this.sessions.get(id);
    if (record === undefined || record.closed) throw notFound("Session not found");
    if (record.actor.userId !== actor.userId && actor.role !== "admin") {
      throw notFound("Session not found");
    }
    const info = { ...record.info };
    const byAdmin = record.actor.userId !== actor.userId;
    this.end(record, byAdmin ? "terminated by an admin" : "closed", byAdmin ? actor : null);
    return info;
  }

  closeWhere(
    predicate: (client: { sessionId: string; userId: string; deviceId?: string }) => boolean,
  ): void {
    for (const record of [...this.sessions.values()]) {
      if (
        predicate({
          sessionId: record.actor.authSessionId,
          userId: record.actor.userId,
          deviceId: record.info.deviceId,
        })
      ) {
        this.end(record, "signed out");
      }
    }
    this.purgeDeviceState();
  }

  get openCount(): number {
    return this.sessions.size;
  }

  /** Replace a tab's localStorage (shared per sign-in + connection) or sessionStorage copy. */
  saveStorage(record: WebSessionRecord, kind: "local" | "session", data: Record<string, string>) {
    if (kind === "local") record.state.local = data;
    else record.session = data;
  }

  private end(record: WebSessionRecord, reason: string, by: SessionActor | null = null): void {
    if (record.closed) return;
    record.closed = true;
    this.sessions.delete(record.info.id);
    this.byToken.delete(record.tokenHash);
    for (const socket of [...record.sockets]) socket.close();
    record.sockets.clear();
    record.agent.destroy();
    record.state.refs -= 1;
    const stateKey = `${record.actor.authSessionId}\u0000${record.info.connectionId}`;
    // The device login (cookies) outlives a closed tab while the user stays signed in, so
    // reopening the tab does not ask for the device password again.
    if (record.state.refs <= 0 && !this.options.isAuthSessionActive(record.actor.authSessionId)) {
      this.devices.delete(stateKey);
    }
    this.audit(record, {
      action: "web.close",
      result: "success",
      target: `session:${record.info.id}`,
      detail: {
        reason,
        requests: record.requests,
        ...(by ? { terminatedBy: by.username } : {}),
      },
    });
  }

  /** Forget device cookies/storage of sign-ins that ended (called by the sweep and on logout). */
  purgeDeviceState(): void {
    for (const [key, state] of this.devices) {
      const authSessionId = key.split("\u0000")[0] ?? "";
      if (state.refs <= 0 && !this.options.isAuthSessionActive(authSessionId)) {
        this.devices.delete(key);
      }
    }
  }

  private audit(
    record: WebSessionRecord,
    event: Omit<AuditEvent, "userId" | "username" | "clientIp">,
  ): void {
    this.options.audit({
      deviceId: record.info.deviceId,
      protocol: "web",
      ...event,
      userId: record.actor.userId,
      username: record.actor.username,
      clientIp: record.actor.clientIp,
    });
  }
}
