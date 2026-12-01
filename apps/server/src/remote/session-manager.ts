import { connect as tcpConnect } from "node:net";
import { runInVaultSession } from "../vault/scope.js";
import type { Socket } from "node:net";
import { StringDecoder } from "node:string_decoder";
import type { WebSocket } from "ws";
import { REMOTE_SIZE_LIMITS, REMOTE_STATUS } from "@pitikaconsole/shared";
import type { Connection, TunnelSession } from "@pitikaconsole/shared";
import type { AuditEvent } from "../audit/audit-log.js";
import { HttpError, badRequest, notFound } from "../lib/errors.js";
import { nowIso, uuidv7 } from "../lib/ids.js";
import type { SecretReader, SshInventoryView } from "../ssh/params.js";
import type { SessionActor } from "../ssh/session-manager.js";
import { TunnelTokenStore } from "../ssh/tunnel-tokens.js";
import { VaultLockedError } from "../vault/vault.js";
import type { RecordingService } from "../recordings/service.js";
import {
  RemoteConfigError,
  buildRemoteParams,
  connectValues,
  passwordFor,
  resolveRemotePlan,
  sessionDrivePath,
} from "./params.js";
import { EPHEMERAL_PREFIX } from "../signin/memory.js";
import type { RemoteClientInfo, RemotePlanRef } from "./params.js";
import {
  RemoteParser,
  RemoteProtocolError,
  base64DecodedLength,
  encodeInstruction,
} from "./protocol.js";
import type { RemoteInstruction } from "./protocol.js";

export interface EngineAddress {
  host: string;
  port: number;
}

export interface RemoteSessionManagerOptions {
  inventory: SshInventoryView;
  readSecret: SecretReader;
  /** Forget an in-memory sign-in login once its session has closed (signin/memory.ts). */
  releaseCredential?: (credentialId: string) => void;
  isVaultLocked: () => boolean;
  audit: (event: AuditEvent) => void;
  isAuthSessionActive: (authSessionId: string) => boolean;
  touchAuthSession: (authSessionId: string) => void;
  engine: EngineAddress;
  maxSessionsPerUser: number;
  /** TCP connect + engine handshake. */
  connectTimeoutMs: number;
  /** engine-side folder that holds per-session RDP drives; null disables drive redirection. */
  driveRoot: string | null;
  maxUploadBytes: number;
  maxDownloadBytes: number;
  /** Called when a session ends so a shared drive folder can be removed (optional). */
  cleanupDrive?: (drivePath: string) => void;
  /** Session recording (Phase 6); absent = never record. */
  recordings?: Pick<RecordingService, "wants" | "startRemote" | "finishRemote">;
  tokenTtlMs?: number;
  now?: () => number;
}

/** Client → engine instructions forwarded as-is (after the checks in onClientInstruction). */
const PASSTHROUGH = new Set(["key", "mouse", "touch", "nop", "sync", "disconnect"]);
/** Parameters the remote login prompt (engine "required") may set through `argv`. */
const ARGV_NAMES = new Set(["username", "password", "domain"]);

const HIGH_WATER_BYTES = 4 * 1024 * 1024;
const LOW_WATER_BYTES = 1024 * 1024;
const SWEEP_INTERVAL_MS = 60_000;
const TOUCH_EVERY_MS = 30_000;
/** Largest browser frame / engine instruction accepted. */
export const REMOTE_MAX_INSTRUCTION = 64 * 1024;

type ClientStreamKind = "clipboard" | "upload" | "argv";

interface ClientStream {
  kind: ClientStreamKind;
  name: string;
  bytes: number;
  aborted: boolean;
}

interface Download {
  name: string;
  bytes: number;
  aborted: boolean;
}

interface SessionRecord {
  info: TunnelSession;
  actor: SessionActor;
  /** The connection's "Sign in with" mode (audited; never the login itself). */
  signIn: Connection["signIn"];
  plan: RemotePlanRef;
  socket: WebSocket | null;
  engine: Socket | null;
  closed: boolean;
  openedAudited: boolean;
  pendingTimer: NodeJS.Timeout | null;
  client: RemoteClientInfo;
  clientParser: RemoteParser;
  clientStreams: Map<string, ClientStream>;
  blockedStreams: Set<string>;
  downloads: Map<string, Download>;
  drivePath: string | null;
  recordingId: string | null;
  lastTouch: number;
  bytesIn: number;
  bytesOut: number;
  /** engine ended the session itself (`disconnect` or `error`) rather than just hanging up. */
  engineSaidGoodbye: boolean;
}

export class RemoteConnectError extends Error {
  override readonly name = "RemoteConnectError";
  constructor(
    readonly status: number,
    message: string,
    readonly code: string,
  ) {
    super(message);
  }
}

function describeSocketError(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string") return code;
  return error instanceof Error ? error.message.slice(0, 120) : "error";
}

/**
 * Owns every RDP/VNC/Telnet session. The server is the only RemoteClient client engine ever talks
 * to: it performs the handshake with parameters built from the inventory and the vault, then
 * relays instructions between the browser and engine, filtering what the browser may send.
 * Keystrokes, clipboard contents and file data are never logged; file transfers are audited by
 * name and size.
 */
export class RemoteSessionManager {
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly tokens: TunnelTokenStore<string>;
  private readonly now: () => number;
  private sweepTimer: NodeJS.Timeout | null = null;

  constructor(private readonly options: RemoteSessionManagerOptions) {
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
      this.close(record, { status: REMOTE_STATUS.success, reason: "server shutting down" });
    }
  }

  sweep(): void {
    for (const record of [...this.sessions.values()]) {
      if (!this.options.isAuthSessionActive(record.actor.authSessionId)) {
        this.endSession(record, "session ended");
      }
    }
  }

  get engineAddress(): EngineAddress {
    return { ...this.options.engine };
  }

  // ───────────── REST side ─────────────

  /** `credentialOverride`: see SshSessionManager.create. */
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
        `You already have ${String(open.length)} open remote desktop sessions. Close one first.`,
      );
    }
    const saved = this.options.inventory.getConnection(connectionId);
    const connection =
      credentialOverride === null ? saved : { ...saved, credentialId: credentialOverride };
    let plan: RemotePlanRef;
    try {
      plan = resolveRemotePlan(this.options.inventory, connection, this.options.driveRoot !== null);
    } catch (error) {
      if (error instanceof RemoteConfigError) throw badRequest(error.message, "config_invalid");
      throw error;
    }
    if (
      plan.credentialId !== null &&
      !plan.credentialId.startsWith(EPHEMERAL_PREFIX) &&
      runInVaultSession(actor.authSessionId, () => this.options.isVaultLocked())
    ) {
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
      protocol: plan.protocol,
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
      jumpHost: null,
      sftpOpen: false,
      recording: this.options.recordings?.wants(plan.protocol, connection.options) ?? false,
    };
    const record: SessionRecord = {
      info,
      actor,
      signIn: saved.signIn,
      plan,
      socket: null,
      engine: null,
      closed: false,
      openedAudited: false,
      pendingTimer: null,
      client: { width: 1024, height: 768, dpi: 96, timezone: null },
      clientParser: new RemoteParser({ maxInstructionLength: REMOTE_MAX_INSTRUCTION }),
      clientStreams: new Map(),
      blockedStreams: new Set(),
      downloads: new Map(),
      drivePath: null,
      recordingId: null,
      lastTouch: 0,
      bytesIn: 0,
      bytesOut: 0,
      engineSaidGoodbye: false,
    };
    const issued = this.tokens.issue(id);
    record.pendingTimer = setTimeout(
      () => {
        if (record.socket === null) {
          this.close(record, { status: REMOTE_STATUS.success, reason: "unused" });
        }
      },
      issued.expiresAt - this.now() + 1000,
    );
    record.pendingTimer.unref();
    this.sessions.set(id, record);
    return { session: { ...info }, token: issued.token, expiresAt: issued.expiresAt };
  }

  has(id: string): boolean {
    const record = this.sessions.get(id);
    return record !== undefined && !record.closed;
  }

  list(actor: SessionActor): TunnelSession[] {
    return [...this.sessions.values()]
      .filter((record) => !record.closed)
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
    this.endSession(record, byAdmin ? "terminated by an admin" : "closed", byAdmin ? actor : null);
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
        this.endSession(record, "session ended");
      }
    }
  }

  get openCount(): number {
    return [...this.sessions.values()].filter((record) => !record.closed).length;
  }

  // ───────────── WebSocket side ─────────────

  consumeToken(token: string): string | null {
    const id = this.tokens.consume(token);
    if (id === null) return null;
    const record = this.sessions.get(id);
    if (record === undefined || record.closed || record.socket !== null) return null;
    if (!this.options.isAuthSessionActive(record.actor.authSessionId)) {
      this.endSession(record, "session ended");
      return null;
    }
    return id;
  }

  attach(sessionId: string, socket: WebSocket, client: RemoteClientInfo): void {
    const record = this.sessions.get(sessionId);
    if (record === undefined || record.closed) {
      socket.close(1008, String(REMOTE_STATUS.clientUnauthorized));
      return;
    }
    record.socket = socket;
    record.client = client;
    if (record.pendingTimer !== null) clearTimeout(record.pendingTimer);
    record.pendingTimer = null;
    // @pitikaconsole/remote-client treats the first internal instruction as the tunnel UUID.
    this.sendText(record, encodeInstruction("", record.info.id));

    socket.on("message", (data, isBinary) => {
      this.onClientFrame(record, data, isBinary);
    });
    socket.on("close", () => {
      record.socket = null;
      this.close(record, { status: REMOTE_STATUS.success, reason: "browser closed the tab" });
    });
    socket.on("error", () => {
      this.close(record, { status: REMOTE_STATUS.serverError, reason: "socket error" });
    });
    void this.connect(record);
  }

  private sendText(record: SessionRecord, text: string, after?: () => void): void {
    const socket = record.socket;
    if (socket === null || socket.readyState !== socket.OPEN) return;
    record.bytesOut += text.length;
    socket.send(text, { binary: false }, after);
  }

  private sendToEngine(record: SessionRecord, text: string): void {
    const engine = record.engine;
    if (engine === null || engine.destroyed) return;
    record.bytesIn += text.length;
    engine.write(text);
  }

  /** Error instruction to the browser, then close; the tab shows `message`. */
  private fail(record: SessionRecord, status: number, message: string): void {
    this.sendText(record, encodeInstruction("error", message, status));
    this.close(record, { status, reason: message });
  }

  /** Session closed by PitikaConsole (logout, admin, close button). */
  private endSession(record: SessionRecord, reason: string, by: SessionActor | null = null): void {
    if (record.socket !== null) {
      this.sendText(
        record,
        encodeInstruction("error", `Session ${reason}`, REMOTE_STATUS.sessionClosed),
      );
    }
    this.close(record, { status: REMOTE_STATUS.sessionClosed, reason, terminatedBy: by });
  }

  private audit(
    record: SessionRecord,
    event: Omit<AuditEvent, "userId" | "username" | "clientIp">,
  ): void {
    this.options.audit({
      deviceId: record.info.deviceId,
      protocol: record.plan.protocol,
      ...event,
      userId: record.actor.userId,
      username: record.actor.username,
      clientIp: record.actor.clientIp,
    });
  }

  // ───────────── engine connection ─────────────

  private openEngine(): Promise<Socket> {
    const { host, port } = this.options.engine;
    return new Promise((resolve, reject) => {
      const socket = tcpConnect({ host, port });
      const timer = setTimeout(() => {
        socket.destroy();
        reject(
          new RemoteConnectError(
            REMOTE_STATUS.upstreamTimeout,
            `engine at ${host}:${String(port)} did not answer in time.`,
            "engine_timeout",
          ),
        );
      }, this.options.connectTimeoutMs);
      socket.once("connect", () => {
        clearTimeout(timer);
        socket.setNoDelay(true);
        resolve(socket);
      });
      socket.once("error", (error) => {
        clearTimeout(timer);
        reject(
          new RemoteConnectError(
            REMOTE_STATUS.upstreamUnavailable,
            `Cannot reach engine at ${host}:${String(port)} (${describeSocketError(error)}). ` +
              "Check that the remote engine is running and PITIKA_ENGINE_HOST/PORT point to it.",
            "engine_unreachable",
          ),
        );
      });
    });
  }

  /** Reads instructions from engine until `opcode` arrives (handshake only). */
  private expect(
    socket: Socket,
    parser: RemoteParser,
    decoder: StringDecoder,
    opcode: string,
    deadline: number,
  ): Promise<{ instruction: RemoteInstruction; rest: RemoteInstruction[] }> {
    return new Promise((resolve, reject) => {
      const cleanup = (): void => {
        socket.pause();
        clearTimeout(timer);
        socket.off("data", onData);
        socket.off("close", onClose);
        socket.off("error", onClose);
      };
      const timer = setTimeout(
        () => {
          cleanup();
          reject(
            new RemoteConnectError(
              REMOTE_STATUS.upstreamTimeout,
              `engine did not complete the handshake (waiting for "${opcode}").`,
              "engine_timeout",
            ),
          );
        },
        Math.max(1, deadline - Date.now()),
      );
      const onClose = (): void => {
        cleanup();
        reject(
          new RemoteConnectError(
            REMOTE_STATUS.upstreamError,
            "The remote engine closed the connection during the handshake. Its log (docker logs pitikaconsole) " +
              "has the reason; a common one is a protocol it was built without.",
            "engine_handshake",
          ),
        );
      };
      const onData = (chunk: Buffer): void => {
        let instructions: RemoteInstruction[];
        try {
          instructions = parser.receive(decoder.write(chunk));
        } catch {
          cleanup();
          reject(
            new RemoteConnectError(
              REMOTE_STATUS.upstreamError,
              "The remote engine sent malformed data.",
              "engine",
            ),
          );
          return;
        }
        const index = instructions.findIndex((i) => i.opcode === opcode || i.opcode === "error");
        if (index === -1) return;
        cleanup();
        const found = instructions[index] as RemoteInstruction;
        if (found.opcode === "error" && opcode !== "error") {
          reject(
            new RemoteConnectError(
              Number(found.args[1]) || REMOTE_STATUS.upstreamError,
              `engine refused the connection: ${(found.args[0] ?? "").slice(0, 200)}`,
              "engine_error",
            ),
          );
          return;
        }
        resolve({ instruction: found, rest: instructions.slice(index + 1) });
      };
      socket.on("data", onData);
      socket.once("close", onClose);
      socket.once("error", onClose);
      socket.resume();
    });
  }

  private async connect(record: SessionRecord): Promise<void> {
    record.info.state = "connecting";
    try {
      let password: string | null = null;
      try {
        password = runInVaultSession(record.actor.authSessionId, () =>
          passwordFor(record.plan, this.options.readSecret),
        );
      } catch (error) {
        if (error instanceof VaultLockedError) {
          throw new RemoteConnectError(
            REMOTE_STATUS.clientUnauthorized,
            "The vault is locked. Unlock it with your own master password before sessions can use saved credentials.",
            "vault_locked",
          );
        }
        throw error;
      }
      const drivePath =
        record.plan.drive && this.options.driveRoot !== null
          ? sessionDrivePath(this.options.driveRoot, record.info.id)
          : null;
      let recording: { path: string; name: string } | null = null;
      if (record.info.recording === true) {
        const target =
          this.options.recordings?.startRemote({
            sessionId: record.info.id,
            protocol: record.plan.protocol,
            userId: record.actor.userId,
            username: record.actor.username,
            deviceId: record.info.deviceId,
            deviceName: record.info.deviceName,
            connectionId: record.info.connectionId,
            host: record.info.host,
          }) ?? null;
        record.recordingId = target?.id ?? null;
        record.info.recording = target !== null;
        recording = target === null ? null : { path: target.path, name: target.name };
      }
      const params = buildRemoteParams(record.plan, {
        client: record.client,
        password,
        drivePath,
        recording,
      });

      const deadline = Date.now() + this.options.connectTimeoutMs;
      const socket = await this.openEngine();
      if (record.closed) {
        socket.destroy();
        return;
      }
      record.engine = socket;
      socket.on("error", () => undefined);
      const parser = new RemoteParser({ maxInstructionLength: 1024 * 1024 });
      const decoder = new StringDecoder("utf8");
      socket.write(encodeInstruction("select", record.plan.protocol));
      const { instruction: args } = await this.expect(socket, parser, decoder, "args", deadline);
      const version = args.args[0] ?? "";
      const client = record.client;
      const handshake = [
        encodeInstruction("size", client.width, client.height, client.dpi),
        encodeInstruction("audio", "audio/L16", "audio/L8"),
        encodeInstruction("video"),
        encodeInstruction("image", "image/png", "image/jpeg", "image/webp"),
      ];
      // timezone arrived in protocol 1.1.0 and name in 1.3.0; VERSION_1_0_0 or none skips them.
      const modern = version.startsWith("VERSION_") && version !== "VERSION_1_0_0";
      if (modern && client.timezone !== null) {
        handshake.push(encodeInstruction("timezone", client.timezone));
      }
      if (modern && version !== "VERSION_1_1_0") {
        handshake.push(encodeInstruction("name", record.actor.username));
      }
      handshake.push(encodeInstruction("connect", ...connectValues(args.args, params)));
      socket.write(handshake.join(""));
      params.clear();
      const { rest } = await this.expect(socket, parser, decoder, "ready", deadline);
      // closed can flip while awaiting (tab closed, logout); TS cannot see that.
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
      if (record.closed) return;

      record.drivePath = drivePath;
      record.info.state = "ready";
      record.info.readyAt = nowIso(this.now());
      record.openedAudited = true;
      this.audit(record, {
        action: "session.open",
        result: "success",
        target: `connection:${record.info.connectionId}`,
        detail: {
          session: record.info.id,
          host: record.plan.host,
          port: record.plan.port,
          remoteUser: record.plan.username,
          engineVersion: version,
          drive: drivePath !== null,
          ...(record.recordingId !== null ? { recording: record.recordingId } : {}),
          signIn: record.signIn,
        },
      });
      this.relayFromEngine(record, socket, parser, decoder, rest);
    } catch (error) {
      if (record.closed) return;
      const known =
        error instanceof RemoteConnectError
          ? error
          : error instanceof RemoteConfigError
            ? new RemoteConnectError(
                REMOTE_STATUS.clientBadRequest,
                error.message,
                "config_invalid",
              )
            : new RemoteConnectError(
                REMOTE_STATUS.serverError,
                error instanceof Error ? error.message.slice(0, 200) : "Unexpected error",
                "internal_error",
              );
      this.audit(record, {
        action: "session.open",
        result: "failure",
        target: `connection:${record.info.connectionId}`,
        detail: { session: record.info.id, code: known.code, reason: known.message.slice(0, 300) },
      });
      this.fail(record, known.status, known.message);
    }
  }

  private relayFromEngine(
    record: SessionRecord,
    socket: Socket,
    parser: RemoteParser,
    decoder: StringDecoder,
    initial: RemoteInstruction[],
  ): void {
    let paused = false;
    const forward = (instructions: RemoteInstruction[]): void => {
      const out: string[] = [];
      for (const instruction of instructions) {
        if (instruction.opcode === "disconnect" || instruction.opcode === "error") {
          record.engineSaidGoodbye = true;
        }
        if (this.filterFromEngine(record, instruction)) out.push(instruction.raw);
      }
      if (out.length === 0) return;
      const ws = record.socket;
      if (ws === null || ws.readyState !== ws.OPEN) return;
      this.sendText(record, out.join(""), () => {
        if (paused && ws.bufferedAmount < LOW_WATER_BYTES) {
          paused = false;
          socket.resume();
        }
      });
      if (!paused && ws.bufferedAmount > HIGH_WATER_BYTES) {
        paused = true;
        socket.pause();
      }
    };
    forward(initial);
    socket.resume();
    socket.on("data", (chunk: Buffer) => {
      let instructions: RemoteInstruction[];
      try {
        instructions = parser.receive(decoder.write(chunk));
      } catch (error) {
        const message = error instanceof RemoteProtocolError ? error.message : "malformed data";
        this.fail(record, REMOTE_STATUS.upstreamError, `engine sent ${message}.`);
        return;
      }
      forward(instructions);
    });
    socket.on("close", () => {
      if (record.closed) return;
      if (record.engineSaidGoodbye) {
        this.close(record, { status: REMOTE_STATUS.success, reason: "connection closed" });
        return;
      }
      // engine hung up without a word: its connection process crashed or was killed (a known
      // engine 1.6.0 failure mode around RDP display resizes). Say so, instead of closing the
      // tunnel as "success" and leaving a frozen picture in the tab.
      this.fail(
        record,
        REMOTE_STATUS.upstreamError,
        "The remote engine dropped the connection unexpectedly. Check its log (docker logs pitikaconsole).",
      );
    });
  }

  /** engine → browser. Returns false to drop the instruction. */
  private filterFromEngine(record: SessionRecord, instruction: RemoteInstruction): boolean {
    const [stream = ""] = instruction.args;
    switch (instruction.opcode) {
      case "file": {
        record.downloads.set(stream, {
          name: (instruction.args[2] ?? "").slice(0, 255),
          bytes: 0,
          aborted: false,
        });
        return true;
      }
      case "blob": {
        const download = record.downloads.get(stream);
        if (download === undefined) return true;
        if (download.aborted) return false;
        download.bytes += base64DecodedLength(instruction.args[1] ?? "");
        if (download.bytes > this.options.maxDownloadBytes) {
          download.aborted = true;
          this.sendToEngine(
            record,
            encodeInstruction(
              "ack",
              stream,
              "Download larger than the server limit",
              REMOTE_STATUS.clientOverrun,
            ),
          );
          this.sendText(record, encodeInstruction("end", stream));
          this.auditFile(record, "file.download", download, "failure", "too_large");
          return false;
        }
        return true;
      }
      case "end": {
        const download = record.downloads.get(stream);
        if (download === undefined) return true;
        record.downloads.delete(stream);
        if (download.aborted) return false;
        this.auditFile(record, "file.download", download, "success");
        return true;
      }
      case "clipboard":
        return record.plan.clipboard;
      default:
        return true;
    }
  }

  private auditFile(
    record: SessionRecord,
    action: "file.upload" | "file.download",
    file: { name: string; bytes: number },
    result: "success" | "failure",
    reason?: string,
  ): void {
    this.audit(record, {
      action,
      result,
      target: `session:${record.info.id}`,
      detail: { name: file.name, bytes: file.bytes, ...(reason ? { reason } : {}) },
    });
  }

  // ───────────── Browser → engine ─────────────

  private onClientFrame(record: SessionRecord, data: unknown, isBinary: boolean): void {
    const chunk = Array.isArray(data)
      ? Buffer.concat(data as Buffer[])
      : Buffer.isBuffer(data)
        ? data
        : Buffer.from(data as ArrayBuffer);
    if (isBinary || chunk.byteLength > REMOTE_MAX_INSTRUCTION) {
      this.fail(record, REMOTE_STATUS.clientBadRequest, "Invalid tunnel message");
      return;
    }
    let instructions: RemoteInstruction[];
    try {
      instructions = record.clientParser.receive(chunk.toString("utf8"));
    } catch {
      this.fail(record, REMOTE_STATUS.clientBadRequest, "Invalid tunnel message");
      return;
    }
    const out: string[] = [];
    for (const instruction of instructions) {
      const forwarded = this.onClientInstruction(record, instruction);
      if (forwarded !== null) out.push(forwarded);
      if (record.closed) return;
    }
    if (out.length > 0 && record.info.state === "ready") {
      this.sendToEngine(record, out.join(""));
      const now = this.now();
      if (now - record.lastTouch > TOUCH_EVERY_MS) {
        record.lastTouch = now;
        this.options.touchAuthSession(record.actor.authSessionId);
      }
    }
  }

  /** Returns the text to forward to engine, or null to drop it. */
  private onClientInstruction(
    record: SessionRecord,
    instruction: RemoteInstruction,
  ): string | null {
    const { opcode, args } = instruction;
    const [stream = ""] = args;
    if (opcode === "") {
      // Tunnel-internal ping: answer it here; engine never sees it.
      if (args[0] === "ping") this.sendText(record, instruction.raw);
      return null;
    }
    if (PASSTHROUGH.has(opcode)) return instruction.raw;
    switch (opcode) {
      case "size": {
        const width = Number(args[0]);
        const height = Number(args[1]);
        if (
          !Number.isInteger(width) ||
          !Number.isInteger(height) ||
          width < REMOTE_SIZE_LIMITS.minWidth ||
          width > REMOTE_SIZE_LIMITS.maxWidth ||
          height < REMOTE_SIZE_LIMITS.minHeight ||
          height > REMOTE_SIZE_LIMITS.maxHeight
        ) {
          return null;
        }
        return instruction.raw;
      }
      case "ack": {
        const download = record.downloads.get(stream);
        if (download?.aborted === true) return null;
        return instruction.raw;
      }
      case "clipboard":
        return this.openClientStream(record, stream, "clipboard", "", record.plan.clipboard)
          ? instruction.raw
          : null;
      case "file": {
        const name = (args[2] ?? "").slice(0, 255);
        const allowed = record.plan.drive && record.drivePath !== null;
        if (!allowed) {
          this.sendText(
            record,
            encodeInstruction(
              "ack",
              stream,
              "File transfer is off for this connection",
              REMOTE_STATUS.clientForbidden,
            ),
          );
        }
        return this.openClientStream(record, stream, "upload", name, allowed)
          ? instruction.raw
          : null;
      }
      case "argv": {
        const allowed =
          record.plan.protocol !== "telnet" && ARGV_NAMES.has(args[2] ?? "") && args.length === 3;
        return this.openClientStream(record, stream, "argv", args[2] ?? "", allowed)
          ? instruction.raw
          : null;
      }
      case "blob": {
        const open = record.clientStreams.get(stream);
        if (open === undefined || open.aborted) return null;
        open.bytes += base64DecodedLength(args[1] ?? "");
        if (open.kind === "upload" && open.bytes > this.options.maxUploadBytes) {
          open.aborted = true;
          this.sendText(
            record,
            encodeInstruction(
              "ack",
              stream,
              "Upload larger than the server limit",
              REMOTE_STATUS.clientOverrun,
            ),
          );
          this.auditFile(record, "file.upload", open, "failure", "too_large");
          return encodeInstruction("end", stream);
        }
        if (open.kind !== "upload" && open.bytes > REMOTE_MAX_INSTRUCTION * 4) {
          open.aborted = true;
          return encodeInstruction("end", stream);
        }
        return instruction.raw;
      }
      case "end": {
        const open = record.clientStreams.get(stream);
        record.clientStreams.delete(stream);
        if (open === undefined || open.aborted) return null;
        if (open.kind === "upload") this.auditFile(record, "file.upload", open, "success");
        return instruction.raw;
      }
      default:
        // select/connect/args/audio/pipe/get/put/... are never accepted from the browser.
        return null;
    }
  }

  private openClientStream(
    record: SessionRecord,
    stream: string,
    kind: ClientStreamKind,
    name: string,
    allowed: boolean,
  ): boolean {
    if (!/^\d{1,6}$/.test(stream)) return false;
    if (!allowed) {
      record.clientStreams.set(stream, { kind, name, bytes: 0, aborted: true });
      return false;
    }
    record.clientStreams.set(stream, { kind, name, bytes: 0, aborted: false });
    return true;
  }

  // ───────────── Teardown ─────────────

  private close(
    record: SessionRecord,
    how: { status: number; reason: string; terminatedBy?: SessionActor | null },
  ): void {
    if (record.closed) return;
    record.closed = true;
    if (record.plan.credentialId?.startsWith(EPHEMERAL_PREFIX) === true) {
      this.options.releaseCredential?.(record.plan.credentialId);
    }
    const wasReady = record.info.state === "ready";
    record.info.state = "closed";
    if (record.pendingTimer !== null) clearTimeout(record.pendingTimer);
    this.tokens.revokeWhere((id) => id === record.info.id);
    const socket = record.socket;
    record.socket = null;
    if (socket !== null && socket.readyState === socket.OPEN) {
      // @pitikaconsole/remote-client reads the close reason as a numeric RemoteClient status.
      socket.close(1000, String(how.status));
    }
    const engine = record.engine;
    record.engine = null;
    if (engine !== null && !engine.destroyed) {
      engine.end(encodeInstruction("disconnect"));
      setTimeout(() => engine.destroy(), 2000).unref();
    }
    for (const [stream, download] of record.downloads) {
      if (!download.aborted) {
        this.auditFile(record, "file.download", download, "failure", "interrupted");
      }
      record.downloads.delete(stream);
    }
    for (const open of record.clientStreams.values()) {
      if (open.kind === "upload" && !open.aborted) {
        this.auditFile(record, "file.upload", open, "failure", "interrupted");
      }
    }
    record.clientStreams.clear();
    this.sessions.delete(record.info.id);
    if (record.recordingId !== null) this.options.recordings?.finishRemote(record.recordingId);
    if (record.drivePath !== null && this.options.cleanupDrive !== undefined) {
      try {
        this.options.cleanupDrive(record.drivePath);
      } catch {
        // Best effort; the folder is per session and private to engine.
      }
    }
    if (record.openedAudited || wasReady) {
      const opened = record.info.readyAt === null ? this.now() : Date.parse(record.info.readyAt);
      this.audit(record, {
        action: "session.close",
        result: "success",
        target: `connection:${record.info.connectionId}`,
        detail: {
          session: record.info.id,
          reason: how.reason.slice(0, 200),
          durationSeconds: Math.max(0, Math.round((this.now() - opened) / 1000)),
          ...(record.recordingId !== null ? { recording: record.recordingId } : {}),
          ...(how.terminatedBy ? { terminatedBy: how.terminatedBy.username } : {}),
        },
      });
    }
  }
}
