import type { ClientChannel, SFTPWrapper } from "ssh2";
import { runInVaultSession } from "../vault/scope.js";
import type { WebSocket } from "ws";
import {
  SSH_TUNNEL_MAX_FRAME_BYTES,
  TUNNEL_CLOSE,
  parseSshClientMessage,
} from "@pitikaconsole/shared";
import type {
  Connection,
  SshErrorCode,
  SshServerMessage,
  TunnelSession,
} from "@pitikaconsole/shared";
import type { AuditEvent } from "../audit/audit-log.js";
import { HttpError, badRequest, notFound } from "../lib/errors.js";
import { nowIso, uuidv7 } from "../lib/ids.js";
import { VaultLockedError } from "../vault/vault.js";
import { SshConnectError, connectPlan, openSftp, openShell } from "./connector.js";
import type { HopRole, SshConnection } from "./connector.js";
import type { HostKeyStore } from "./host-keys.js";
import { SshConfigError, attachSecrets, resolveSshPlan } from "./params.js";
import { EPHEMERAL_PREFIX } from "../signin/memory.js";
import type { SecretReader, SshHop, SshInventoryView, SshPlanRef } from "./params.js";
import { TunnelTokenStore } from "./tunnel-tokens.js";
import type { RecordingService, SshRecorder } from "../recordings/service.js";

export interface SessionActor {
  userId: string;
  username: string;
  role: "admin" | "operator" | "viewer";
  authSessionId: string;
  clientIp: string | null;
}

export interface SshSessionManagerOptions {
  inventory: SshInventoryView;
  /** Decrypts a credential; throws VaultLockedError while the vault is locked. */
  readSecret: SecretReader;
  /** Forget an in-memory sign-in login once its session has closed (signin/memory.ts). */
  releaseCredential?: (credentialId: string) => void;
  isVaultLocked: () => boolean;
  hostKeys: HostKeyStore;
  audit: (event: AuditEvent) => void;
  isAuthSessionActive: (authSessionId: string) => boolean;
  touchAuthSession: (authSessionId: string) => void;
  maxSessionsPerUser: number;
  connectTimeoutMs: number;
  hostKeyPromptMs: number;
  tokenTtlMs?: number;
  /** Session recording (Phase 6); absent = never record. */
  recordings?: Pick<RecordingService, "wants" | "startSsh">;
  now?: () => number;
}

interface PendingPrompt {
  resolve: (accept: boolean) => void;
}

interface SessionRecord {
  info: TunnelSession;
  actor: SessionActor;
  /** The connection's "Sign in with" mode (audited; never the login itself). */
  signIn: Connection["signIn"];
  plan: SshPlanRef;
  connection: SshConnection | null;
  shell: ClientChannel | null;
  sftp: Promise<{ sftp: SFTPWrapper; home: string }> | null;
  socket: WebSocket | null;
  prompt: PendingPrompt | null;
  closed: boolean;
  openedAudited: boolean;
  bytesIn: number;
  bytesOut: number;
  pendingTimer: NodeJS.Timeout | null;
  initialSize: { cols: number; rows: number };
  recorder: SshRecorder | null;
}

/** Pause the SSH stream when the browser falls this far behind. */
const HIGH_WATER_BYTES = 1024 * 1024;
const LOW_WATER_BYTES = 256 * 1024;
const SWEEP_INTERVAL_MS = 60_000;

/**
 * Owns every SSH session: issues tunnel tokens, connects through the jump host, verifies host
 * keys (asking the browser on first use), bridges the shell to the WebSocket, and hands out the
 * SFTP channel of a ready session to its owner. Terminal contents are never logged.
 */
export class SshSessionManager {
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly tokens: TunnelTokenStore<string>;
  private readonly now: () => number;
  private sweepTimer: NodeJS.Timeout | null = null;

  constructor(private readonly options: SshSessionManagerOptions) {
    this.now = options.now ?? Date.now;
    this.tokens = new TunnelTokenStore<string>(options.tokenTtlMs ?? 30_000, this.now);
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
    for (const record of [...this.sessions.values()]) {
      this.close(record, { code: TUNNEL_CLOSE.normal, reason: "server shutting down" });
    }
  }

  /** Close sessions whose browser session has ended (expired, logged out, user disabled). */
  sweep(): void {
    for (const record of [...this.sessions.values()]) {
      if (!this.options.isAuthSessionActive(record.actor.authSessionId)) {
        this.close(record, { code: TUNNEL_CLOSE.sessionEnded, reason: "session ended" });
      }
    }
  }

  // ───────────── REST side ─────────────

  /**
   * `credentialOverride`: the login resolved for this person (AD / personal / typed in, see
   * signin/resolver.ts) instead of the connection's shared credential.
   */
  create(
    actor: SessionActor,
    connectionId: string,
    credentialOverride: string | null = null,
  ): { session: TunnelSession; token: string; expiresAt: number } {
    const open = [...this.sessions.values()].filter(
      (record) => record.actor.userId === actor.userId && !record.closed,
    );
    if (open.length >= this.options.maxSessionsPerUser) {
      throw new HttpError(
        429,
        "too_many_sessions",
        `You already have ${String(open.length)} open sessions. Close one first.`,
      );
    }
    const saved = this.options.inventory.getConnection(connectionId);
    const connection =
      credentialOverride === null ? saved : { ...saved, credentialId: credentialOverride };
    let plan: SshPlanRef;
    try {
      plan = resolveSshPlan(this.options.inventory, connection);
    } catch (error) {
      if (error instanceof SshConfigError) throw badRequest(error.message, "config_invalid");
      throw error;
    }
    const needsVault = [plan.target, plan.jump].some(
      (hop) => hop !== null && !hop.credentialId.startsWith(EPHEMERAL_PREFIX),
    );
    if (needsVault && runInVaultSession(actor.authSessionId, () => this.options.isVaultLocked())) {
      throw new HttpError(
        423,
        "vault_locked",
        "The vault is locked. Unlock it with your own master password before sessions can use saved credentials.",
      );
    }
    const device = this.options.inventory.getDevice(connection.deviceId);
    const id = uuidv7(this.now());
    const info: TunnelSession = {
      id,
      protocol: "ssh",
      connectionId: connection.id,
      deviceId: device.id,
      deviceName: device.name,
      host: device.host,
      port: connection.port,
      userId: actor.userId,
      username: actor.username,
      state: "pending",
      createdAt: nowIso(this.now()),
      readyAt: null,
      jumpHost: plan.jump?.label ?? null,
      sftpOpen: false,
      recording: this.options.recordings?.wants("ssh", connection.options) ?? false,
    };
    const record: SessionRecord = {
      info,
      actor,
      signIn: saved.signIn,
      plan,
      connection: null,
      shell: null,
      sftp: null,
      socket: null,
      prompt: null,
      closed: false,
      openedAudited: false,
      bytesIn: 0,
      bytesOut: 0,
      pendingTimer: null,
      initialSize: { cols: 80, rows: 24 },
      recorder: null,
    };
    const issued = this.tokens.issue(id);
    // A session whose tunnel is never opened disappears once its token can no longer be used.
    record.pendingTimer = setTimeout(
      () => {
        if (record.socket === null)
          this.close(record, { code: TUNNEL_CLOSE.normal, reason: "unused" });
      },
      issued.expiresAt - this.now() + 1000,
    );
    record.pendingTimer.unref();
    this.sessions.set(id, record);
    return { session: { ...info }, token: issued.token, expiresAt: issued.expiresAt };
  }

  list(actor: SessionActor): TunnelSession[] {
    return [...this.sessions.values()]
      .filter((record) => !record.closed)
      .filter((record) => actor.role === "admin" || record.actor.userId === actor.userId)
      .map((record) => ({ ...record.info }));
  }

  /** Owner or admin. */
  terminate(actor: SessionActor, id: string): TunnelSession {
    const record = this.sessions.get(id);
    if (record === undefined || record.closed) throw notFound("Session not found");
    if (record.actor.userId !== actor.userId && actor.role !== "admin") {
      throw notFound("Session not found");
    }
    const info = { ...record.info };
    this.close(record, {
      code: TUNNEL_CLOSE.sessionEnded,
      reason: record.actor.userId === actor.userId ? "closed" : "terminated by an admin",
      terminatedBy: actor.userId === record.actor.userId ? null : actor,
    });
    return info;
  }

  /** Close every session matching the predicate (logout, user disabled, role change). */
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
        this.close(record, { code: TUNNEL_CLOSE.sessionEnded, reason: "session ended" });
      }
    }
  }

  get openCount(): number {
    return [...this.sessions.values()].filter((record) => !record.closed).length;
  }

  /** The SFTP channel of a ready session, for its owner only. Opened on first use. */
  async sftpFor(
    sessionId: string,
    userId: string,
  ): Promise<{ sftp: SFTPWrapper; home: string; session: TunnelSession }> {
    const record = this.sessions.get(sessionId);
    if (record === undefined || record.closed || record.actor.userId !== userId) {
      throw notFound("Session not found. Open a terminal to the device first.");
    }
    const connection = record.connection;
    if (record.info.state !== "ready" || connection === null) {
      throw new HttpError(409, "session_not_ready", "The SSH session is not connected yet");
    }
    record.sftp ??= openSftp(connection.client).then(
      async (sftp) => {
        const home = await new Promise<string>((resolve) => {
          sftp.realpath(".", (error, path) => {
            resolve(error ? "/" : path);
          });
        });
        sftp.on("close", () => {
          record.sftp = null;
          record.info.sftpOpen = false;
        });
        record.info.sftpOpen = true;
        return { sftp, home };
      },
      (error: unknown) => {
        record.sftp = null;
        throw new HttpError(
          502,
          "sftp_unavailable",
          `The device refused SFTP: ${error instanceof Error ? error.message : String(error)}`,
        );
      },
    );
    const { sftp, home } = await record.sftp;
    return { sftp, home, session: { ...record.info } };
  }

  // ───────────── WebSocket side ─────────────

  /** Validates a tunnel token; returns the session id or null. Used in the upgrade handshake. */
  consumeToken(token: string): string | null {
    const id = this.tokens.consume(token);
    if (id === null) return null;
    const record = this.sessions.get(id);
    if (record === undefined || record.closed || record.socket !== null) return null;
    if (!this.options.isAuthSessionActive(record.actor.authSessionId)) {
      this.close(record, { code: TUNNEL_CLOSE.sessionEnded, reason: "session ended" });
      return null;
    }
    return id;
  }

  attach(sessionId: string, socket: WebSocket, size?: { cols: number; rows: number }): void {
    const record = this.sessions.get(sessionId);
    if (record === undefined || record.closed) {
      socket.close(TUNNEL_CLOSE.invalidToken, "unknown session");
      return;
    }
    record.socket = socket;
    if (size !== undefined) record.initialSize = size;
    if (record.pendingTimer !== null) clearTimeout(record.pendingTimer);
    record.pendingTimer = null;

    socket.on("message", (data, isBinary) => {
      this.onClientFrame(record, data, isBinary);
    });
    socket.on("close", () => {
      record.socket = null;
      this.close(record, { code: TUNNEL_CLOSE.normal, reason: "browser closed the tab" });
    });
    socket.on("error", () => {
      this.close(record, { code: TUNNEL_CLOSE.error, reason: "socket error" });
    });
    void this.connect(record);
  }

  private send(record: SessionRecord, message: SshServerMessage): void {
    const socket = record.socket;
    if (socket !== null && socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
  }

  private onClientFrame(record: SessionRecord, data: unknown, isBinary: boolean): void {
    const chunk = Array.isArray(data)
      ? Buffer.concat(data as Buffer[])
      : Buffer.isBuffer(data)
        ? data
        : Buffer.from(data as ArrayBuffer);
    if (chunk.byteLength > SSH_TUNNEL_MAX_FRAME_BYTES) {
      this.fail(record, "invalid_message", "Frame too large");
      return;
    }
    if (isBinary) {
      if (record.shell !== null && record.info.state === "ready") {
        record.bytesIn += chunk.byteLength;
        record.shell.write(chunk);
        this.options.touchAuthSession(record.actor.authSessionId);
      }
      return;
    }
    const parsed = parseSshClientMessage(chunk.toString("utf8"));
    if (!parsed.ok) {
      this.send(record, { type: "error", code: "invalid_message", message: "Invalid message" });
      return;
    }
    const message = parsed.message;
    switch (message.type) {
      case "resize":
        record.initialSize = { cols: message.cols, rows: message.rows };
        record.shell?.setWindow(message.rows, message.cols, 0, 0);
        record.recorder?.resize(message.cols, message.rows);
        break;
      case "hostkey.answer": {
        const prompt = record.prompt;
        record.prompt = null;
        prompt?.resolve(message.accept);
        break;
      }
      case "ping":
        this.send(record, { type: "pong" });
        break;
    }
  }

  private askHostKey(
    record: SessionRecord,
    hop: SshHop,
    role: HopRole,
    algorithm: string,
    fingerprint: string,
  ): Promise<boolean> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        record.prompt = null;
        resolve(false);
      }, this.options.hostKeyPromptMs);
      timer.unref();
      record.prompt = {
        resolve: (accept) => {
          clearTimeout(timer);
          resolve(accept);
        },
      };
      this.send(record, {
        type: "hostkey.prompt",
        role,
        host: hop.host,
        port: hop.port,
        algorithm,
        fingerprint,
      });
    });
  }

  private audit(
    record: SessionRecord,
    event: Omit<AuditEvent, "userId" | "username" | "clientIp">,
  ): void {
    this.options.audit({
      deviceId: record.info.deviceId,
      protocol: "ssh",
      ...event,
      userId: record.actor.userId,
      username: record.actor.username,
      clientIp: record.actor.clientIp,
    });
  }

  private async connect(record: SessionRecord): Promise<void> {
    record.info.state = "connecting";
    const verifyHostKey = async (hop: SshHop, role: HopRole, key: Buffer): Promise<boolean> => {
      const check = this.options.hostKeys.check(hop.host, hop.port, key);
      if (check.status === "trusted") return true;
      if (check.status === "mismatch") {
        this.audit(record, {
          action: "hostkey.mismatch",
          result: "failure",
          target: `${hop.host}:${String(hop.port)}`,
          detail: {
            role,
            expected: check.record.fingerprint,
            received: check.fingerprint,
            algorithm: check.algorithm,
          },
        });
        throw new SshConnectError(
          "hostkey_mismatch",
          `The host key of ${hop.label} has CHANGED since it was first trusted. This can mean ` +
            "someone is intercepting the connection, or the device was reinstalled. The " +
            "connection was refused. If the change is expected, an admin can forget the old key " +
            "under Sessions → Known host keys, then connect again.",
          { expected: check.record.fingerprint, received: check.fingerprint },
        );
      }
      const accepted = await this.askHostKey(record, hop, role, check.algorithm, check.fingerprint);
      if (record.closed) return false;
      if (!accepted) {
        this.audit(record, {
          action: "hostkey.reject",
          result: "denied",
          target: `${hop.host}:${String(hop.port)}`,
          detail: { role, fingerprint: check.fingerprint, algorithm: check.algorithm },
        });
        throw new SshConnectError(
          "hostkey_rejected",
          `The host key of ${hop.label} was not trusted, so the connection was not opened.`,
        );
      }
      this.options.hostKeys.trust(hop.host, hop.port, key, hop.deviceId);
      this.audit(record, {
        action: "hostkey.trust",
        result: "success",
        target: `${hop.host}:${String(hop.port)}`,
        detail: { role, fingerprint: check.fingerprint, algorithm: check.algorithm },
      });
      return true;
    };

    try {
      let plan;
      try {
        plan = runInVaultSession(record.actor.authSessionId, () =>
          attachSecrets(this.options.inventory, record.plan, this.options.readSecret),
        );
      } catch (error) {
        if (error instanceof VaultLockedError) {
          throw new SshConnectError(
            "vault_locked",
            "The vault is locked. Unlock it with your own master password before sessions can use saved credentials.",
          );
        }
        throw error;
      }
      const connection = await connectPlan(plan, {
        verifyHostKey,
        timeoutMs: this.options.connectTimeoutMs,
        promptMs: this.options.hostKeyPromptMs,
        onStatus: (state, message) => {
          this.send(record, { type: "status", state, message });
        },
      });
      if (record.closed) {
        connection.close();
        return;
      }
      record.connection = connection;
      connection.client.on("close", () => {
        this.close(record, { code: TUNNEL_CLOSE.normal, reason: "connection closed" });
      });
      connection.client.on("error", () => {
        this.close(record, { code: TUNNEL_CLOSE.error, reason: "connection error" });
      });
      const shell = await openShell(
        connection.client,
        record.plan.term,
        record.initialSize.cols,
        record.initialSize.rows,
      );
      // The tab may have closed while the shell channel was opening (TS cannot see that).
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
      if (record.closed) {
        shell.close();
        return;
      }
      record.shell = shell;
      if (record.info.recording === true) {
        record.recorder =
          this.options.recordings?.startSsh(
            {
              sessionId: record.info.id,
              protocol: "ssh",
              userId: record.actor.userId,
              username: record.actor.username,
              deviceId: record.info.deviceId,
              deviceName: record.info.deviceName,
              connectionId: record.info.connectionId,
              host: record.info.host,
            },
            { ...record.initialSize, term: record.plan.term },
          ) ?? null;
        // Could not create the file: say so honestly rather than show a REC badge.
        record.info.recording = record.recorder !== null;
      }
      record.info.state = "ready";
      record.info.readyAt = nowIso(this.now());
      record.openedAudited = true;
      this.audit(record, {
        action: "session.open",
        result: "success",
        target: `connection:${record.info.connectionId}`,
        detail: {
          session: record.info.id,
          host: record.plan.target.host,
          port: record.plan.target.port,
          remoteUser: record.plan.target.username,
          jumpHost: record.plan.jump?.label ?? null,
          ...(record.recorder ? { recording: record.recorder.id } : {}),
          signIn: record.signIn,
        },
      });
      this.send(record, {
        type: "status",
        state: "ready",
        recording: record.recorder !== null,
      });
      this.pipeShell(record, shell);
    } catch (error) {
      if (record.closed) return;
      const known =
        error instanceof SshConnectError
          ? error
          : new SshConnectError(
              "internal_error",
              error instanceof Error ? error.message.slice(0, 200) : "Unexpected error",
            );
      this.audit(record, {
        action: "session.open",
        result: "failure",
        target: `connection:${record.info.connectionId}`,
        detail: { session: record.info.id, code: known.code, reason: known.message.slice(0, 300) },
      });
      this.fail(record, known.code, known.message, known.extra);
    }
  }

  private pipeShell(record: SessionRecord, shell: ClientChannel): void {
    let paused = false;
    const onData = (chunk: Buffer): void => {
      // Recorded before the socket check so the recording matches what the remote side sent.
      record.recorder?.output(chunk);
      const socket = record.socket;
      if (socket === null || socket.readyState !== socket.OPEN) return;
      record.bytesOut += chunk.byteLength;
      socket.send(chunk, { binary: true }, () => {
        if (paused && socket.bufferedAmount < LOW_WATER_BYTES) {
          paused = false;
          shell.resume();
        }
      });
      if (!paused && socket.bufferedAmount > HIGH_WATER_BYTES) {
        paused = true;
        shell.pause();
      }
    };
    shell.on("data", onData);
    shell.stderr.on("data", onData);
    shell.on("exit", (code: number | null, signal?: string) => {
      this.send(record, {
        type: "exit",
        code: typeof code === "number" ? code : null,
        signal: typeof signal === "string" ? signal : null,
      });
    });
    shell.on("close", () => {
      this.close(record, { code: TUNNEL_CLOSE.normal, reason: "shell exited" });
    });
  }

  private fail(
    record: SessionRecord,
    code: SshErrorCode,
    message: string,
    extra: { expected?: string; received?: string } = {},
  ): void {
    this.send(record, { type: "error", code, message, ...extra });
    this.close(record, { code: TUNNEL_CLOSE.error, reason: code });
  }

  private close(
    record: SessionRecord,
    how: { code: number; reason: string; terminatedBy?: SessionActor | null },
  ): void {
    if (record.closed) return;
    record.closed = true;
    for (const hop of [record.plan.target, record.plan.jump]) {
      if (hop !== null && hop.credentialId.startsWith(EPHEMERAL_PREFIX)) {
        this.options.releaseCredential?.(hop.credentialId);
      }
    }
    const wasReady = record.info.state === "ready";
    record.info.state = "closed";
    if (record.pendingTimer !== null) clearTimeout(record.pendingTimer);
    record.prompt?.resolve(false);
    record.prompt = null;
    this.tokens.revokeWhere((id) => id === record.info.id);
    if (how.code === TUNNEL_CLOSE.sessionEnded && record.socket !== null) {
      this.send(record, { type: "error", code: "session_ended", message: `Session ${how.reason}` });
    }
    const socket = record.socket;
    record.socket = null;
    if (socket !== null && socket.readyState === socket.OPEN) {
      socket.close(how.code, how.reason.slice(0, 120));
    }
    void record.sftp?.then(
      ({ sftp }) => {
        sftp.end();
      },
      () => undefined,
    );
    record.shell?.close();
    record.connection?.close();
    const recordingId = record.recorder?.id;
    record.recorder?.close();
    record.recorder = null;
    this.sessions.delete(record.info.id);
    if (record.openedAudited || wasReady) {
      const opened = record.info.readyAt === null ? this.now() : Date.parse(record.info.readyAt);
      this.audit(record, {
        action: "session.close",
        result: "success",
        target: `connection:${record.info.connectionId}`,
        detail: {
          session: record.info.id,
          reason: how.reason,
          durationSeconds: Math.max(0, Math.round((this.now() - opened) / 1000)),
          bytesIn: record.bytesIn,
          bytesOut: record.bytesOut,
          ...(recordingId !== undefined ? { recording: recordingId } : {}),
          ...(how.terminatedBy ? { terminatedBy: how.terminatedBy.username } : {}),
        },
      });
    }
  }
}
