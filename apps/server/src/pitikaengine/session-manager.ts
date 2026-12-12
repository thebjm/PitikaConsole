import type { WebSocket } from "ws";
import {
  ENGINE_BROWSER_FILE_OPS,
  ENGINE_BROWSER_MAY_RECEIVE,
  ENGINE_BROWSER_MAY_SEND,
  ENGINE_CLIPBOARD_PNG,
  ENGINE_CLIPBOARD_PNG_PART,
  ENGINE_MAX_CLIPBOARD_IMAGE_BYTES,
  ENGINE_OP,
  ENGINE_PROTOCOL_VERSION,
  EngineDecodeError,
  decodeEngineMessage,
  encodeEngineMessage,
} from "@pitikaconsole/shared";
import type { EngineMessage, EngineStatus, TunnelSession } from "@pitikaconsole/shared";
import type { EngineBrowserIo } from "./drive.js";
import type { AuditEvent } from "../audit/audit-log.js";
import { HttpError, notFound } from "../lib/errors.js";
import { nowIso, uuidv7 } from "../lib/ids.js";
import type { SessionActor } from "../ssh/session-manager.js";
import { TunnelTokenStore } from "../ssh/tunnel-tokens.js";
import { EngineProcess } from "./process.js";
import type { EngineExit } from "./process.js";
import { findEngine, probeEngine } from "./locate.js";
import type { EngineCapabilities } from "./locate.js";
import { connectionSessionSpec } from "./connections.js";
import type { EngineConnectionDeps } from "./connections.js";

/** What the browser told us about its viewport when it opened the tunnel. */
export interface EngineClientInfo {
  width: number;
  height: number;
  dpi: number;
  cols: number;
  rows: number;
}

/**
 * How one kind of session is set up. The manager owns the process, the socket and the relay;
 * a spec only decides what goes into START and taps the traffic (recording).
 */
export interface EngineSessionSpec {
  /** "demo" or a connection protocol such as "telnet". */
  protocol: string;
  /** Connection sessions appear in GET /sessions; the demo does not. */
  info: TunnelSession | null;
  clipboard: boolean;
  /** View-only: keyboard, mouse and clipboard from the browser are dropped here too. */
  viewOnly?: boolean;
  /** Shown on the tab once the session is ready (e.g. options PitikaEngine leaves out for now). */
  notice?: string;
  /**
   * START fields (host, port, username, password, options ...). Called once the browser is
   * attached; may throw HttpError (e.g. vault locked). The object is written to the engine's
   * stdin and dropped; it is never logged.
   */
  buildStart: (client: EngineClientInfo) => Record<string, unknown>;
  /** Called with every engine → browser message (after filtering), e.g. to record output. */
  onOutput?: (message: Buffer) => void;
  /** Called with every forwarded browser → engine message. */
  onInput?: (message: Buffer) => void;
  /** Called once the engine reported READY. */
  onReady?: (client: EngineClientInfo) => void;
  /** Called exactly once when the session ends, however it ends. */
  onClose?: () => void;
  /** E4: the browser tab is attached; `io` sends to it outside the relay (drive downloads). */
  onAttach?: (io: EngineBrowserIo) => void;
  /**
   * E4: a FILE_* message from the browser (RDP shared drive). Without this hook they are dropped.
   * Never called for view-only sessions.
   */
  onBrowserFile?: (message: EngineMessage) => void;
  /** E4: extra fields for the "ready" STATUS (e.g. drive on, upload limit). */
  readyStatus?: Pick<EngineStatus, "drive" | "maxUploadBytes">;
  /** Audit target and detail for session.open / session.close (connection sessions). */
  audit?: { deviceId: string | null; target: string; detail: Record<string, unknown> };
}

export interface EngineSessionManagerOptions {
  /** PITIKA_PITIKAENGINE_PATH (optional); otherwise the image path or a dev build is used. */
  binaryPath: string | undefined;
  audit: (event: AuditEvent) => void;
  isAuthSessionActive: (authSessionId: string) => boolean;
  touchAuthSession: (authSessionId: string) => void;
  maxSessionsPerUser: number;
  maxSessions: number;
  /** How long the engine may take to report READY (includes the remote connect). */
  connectTimeoutMs: number;
  tokenTtlMs?: number;
  now?: () => number;
  /** Tests: start something other than the real engine. */
  spawnEngine?: (binary: string) => EngineProcess;
  /** E4: ask the engine for compressed screen updates (default true). */
  compress?: boolean;
  /** Inventory and vault access for saved connections (Telnet from E1). */
  connections?: Omit<EngineConnectionDeps, "connectTimeoutMs" | "now">;
}

const HIGH_WATER_BYTES = 4 * 1024 * 1024;
const LOW_WATER_BYTES = 1024 * 1024;
/** Largest browser → engine message. */
export const ENGINE_MAX_CLIENT_MESSAGE = 64 * 1024;
const SWEEP_INTERVAL_MS = 60_000;
const TOUCH_EVERY_MS = 30_000;
/** Extra time over connectTimeoutMs before a silent engine is given up on. */
const READY_SLACK_MS = 5000;

interface EngineRecord {
  id: string;
  actor: SessionActor;
  spec: EngineSessionSpec;
  socket: WebSocket | null;
  engine: EngineProcess | null;
  client: EngineClientInfo;
  state: "pending" | "connecting" | "ready" | "closed";
  readyAt: number | null;
  pendingTimer: NodeJS.Timeout | null;
  readyTimer: NodeJS.Timeout | null;
  lastTouch: number;
  /** The engine sent BYE or ERROR itself (vs. dying). */
  engineFinished: boolean;
  outputPaused: boolean;
  /** E4: parts of a clipboard image the browser is still sending. */
  clipParts: Buffer[];
  clipPartBytes: number;
}

/** Thrown for problems the browser should see as the closing STATUS. */
class EngineSessionError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function parseJson(bytes: Buffer): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(bytes.toString("utf8"));
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function text(value: unknown, fallback: string, max = 300): string {
  return typeof value === "string" && value !== "" ? value.slice(0, max) : fallback;
}

/** Plain-language reason for an engine that exited without saying goodbye. */
export function describeEngineExit(exit: EngineExit): string {
  const how =
    exit.signal !== null
      ? `was stopped by signal ${exit.signal}`
      : exit.code === null
        ? "could not be started"
        : `exited with code ${String(exit.code)}`;
  return `PitikaEngine ${how}. Only this session was affected; open it again to retry.`;
}

/**
 * Starts and supervises one `pitika-engine` process per session and relays PitikaEngine display
 * protocol messages between it and the browser. A crashed engine ends only its own session.
 * The browser can only send input-type messages (ENGINE_BROWSER_MAY_SEND); the engine's control
 * messages (READY, ERROR, BYE, LOG) never reach the browser, which gets STATUS instead.
 */
export class EngineSessionManager {
  private readonly sessions = new Map<string, EngineRecord>();
  private readonly tokens: TunnelTokenStore<string>;
  private readonly now: () => number;
  private sweepTimer: NodeJS.Timeout | null = null;
  private capabilities: Promise<EngineCapabilities> | null = null;
  private capabilitiesPath: string | null = null;

  constructor(private readonly options: EngineSessionManagerOptions) {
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
      this.close(record, {
        state: "closed",
        code: "server_stopping",
        message: "The server is shutting down.",
      });
    }
  }

  sweep(): void {
    for (const record of [...this.sessions.values()]) {
      if (!this.options.isAuthSessionActive(record.actor.authSessionId)) {
        this.close(record, { state: "closed", code: "signed_out", message: "Session ended." });
      }
    }
  }

  /** The engine program in use, or null when none is installed. */
  binary(): string | null {
    return findEngine(this.options.binaryPath);
  }

  /** What the installed engine can do (cached per path); rejects when it is missing or broken. */
  async info(): Promise<EngineCapabilities & { path: string }> {
    const path = this.binary();
    if (path === null) throw new Error("PitikaEngine is not installed on this server.");
    if (this.capabilities === null || this.capabilitiesPath !== path) {
      this.capabilitiesPath = path;
      this.capabilities = probeEngine(path);
      this.capabilities.catch(() => {
        // Probe again next time (the program may be installed or replaced meanwhile).
        this.capabilities = null;
      });
    }
    return { ...(await this.capabilities), path };
  }

  // ───────────── REST side ─────────────

  /** Register a session; the browser opens it with the returned single-use token. */
  open(
    actor: SessionActor,
    spec: EngineSessionSpec,
  ): { id: string; token: string; expiresAt: number } {
    const open = [...this.sessions.values()];
    if (open.length >= this.options.maxSessions) {
      throw new HttpError(
        503,
        "engine_busy",
        "PitikaEngine is at its session limit. Try again later.",
      );
    }
    const mine = open.filter((record) => record.actor.userId === actor.userId).length;
    if (mine >= this.options.maxSessionsPerUser) {
      throw new HttpError(
        429,
        "too_many_sessions",
        `You already have ${String(mine)} open PitikaEngine sessions. Close one first.`,
      );
    }
    if (this.binary() === null) {
      throw new HttpError(
        503,
        "engine_missing",
        "PitikaEngine is not installed on this server. Set the connection's Engine to Classic.",
      );
    }
    const id = spec.info?.id ?? uuidv7(this.now());
    const record: EngineRecord = {
      id,
      actor,
      spec,
      socket: null,
      engine: null,
      client: { width: 1024, height: 768, dpi: 96, cols: 80, rows: 24 },
      state: "pending",
      readyAt: null,
      pendingTimer: null,
      readyTimer: null,
      lastTouch: 0,
      engineFinished: false,
      outputPaused: false,
      clipParts: [],
      clipPartBytes: 0,
    };
    const issued = this.tokens.issue(id);
    record.pendingTimer = setTimeout(
      () => {
        if (record.socket === null)
          this.close(record, { state: "closed", code: "unused", message: "unused" });
      },
      issued.expiresAt - this.now() + 1000,
    );
    record.pendingTimer.unref();
    this.sessions.set(id, record);
    return { id, token: issued.token, expiresAt: issued.expiresAt };
  }

  /**
   * Open a saved connection whose Engine is PitikaEngine (POST /sessions). Same contract as the
   * Classic managers: a TunnelSession plus a single-use token for the WebSocket.
   */
  create(
    actor: SessionActor,
    connectionId: string,
    credentialOverride: string | null = null,
  ): { session: TunnelSession; token: string; expiresAt: number } {
    const deps = this.options.connections;
    if (deps === undefined) {
      throw new HttpError(503, "engine_missing", "PitikaEngine is not set up on this server.");
    }
    const spec = connectionSessionSpec(
      { ...deps, connectTimeoutMs: this.options.connectTimeoutMs, now: this.now },
      actor,
      connectionId,
      credentialOverride,
    );
    let opened;
    try {
      opened = this.open(actor, spec);
    } catch (error) {
      spec.onClose?.();
      throw error;
    }
    return {
      session: { ...(spec.info as TunnelSession) },
      token: opened.token,
      expiresAt: opened.expiresAt,
    };
  }

  has(id: string): boolean {
    return this.sessions.has(id);
  }

  list(actor: SessionActor): TunnelSession[] {
    return [...this.sessions.values()]
      .filter((record) => record.spec.info !== null)
      .filter((record) => actor.role === "admin" || record.actor.userId === actor.userId)
      .map((record) => ({ ...(record.spec.info as TunnelSession) }));
  }

  terminate(actor: SessionActor, id: string): TunnelSession | null {
    const record = this.sessions.get(id);
    if (record === undefined) throw notFound("Session not found");
    if (record.actor.userId !== actor.userId && actor.role !== "admin") {
      throw notFound("Session not found");
    }
    const info = record.spec.info === null ? null : { ...record.spec.info };
    const byAdmin = record.actor.userId !== actor.userId;
    this.close(record, {
      state: "closed",
      code: byAdmin ? "terminated" : "closed",
      message: byAdmin ? "Session terminated by an admin." : "Session closed.",
      ...(byAdmin ? { terminatedBy: actor.username } : {}),
    });
    return info;
  }

  closeWhere(
    predicate: (client: { sessionId: string; userId: string; deviceId?: string }) => boolean,
  ): void {
    for (const record of [...this.sessions.values()]) {
      const deviceId = record.spec.info?.deviceId;
      if (
        predicate({
          sessionId: record.actor.authSessionId,
          userId: record.actor.userId,
          ...(deviceId !== undefined ? { deviceId } : {}),
        })
      ) {
        this.close(record, { state: "closed", code: "ended", message: "Session ended." });
      }
    }
  }

  get openCount(): number {
    return this.sessions.size;
  }

  // ───────────── WebSocket side ─────────────

  consumeToken(token: string): string | null {
    const id = this.tokens.consume(token);
    if (id === null) return null;
    const record = this.sessions.get(id);
    if (record === undefined || record.socket !== null) return null;
    if (!this.options.isAuthSessionActive(record.actor.authSessionId)) {
      this.close(record, { state: "closed", code: "signed_out", message: "Session ended." });
      return null;
    }
    return id;
  }

  attach(id: string, socket: WebSocket, client: EngineClientInfo): void {
    const record = this.sessions.get(id);
    if (record === undefined) {
      socket.close(1008, "unknown session");
      return;
    }
    record.socket = socket;
    record.client = client;
    if (record.pendingTimer !== null) clearTimeout(record.pendingTimer);
    record.pendingTimer = null;
    socket.on("message", (data, isBinary) => {
      this.onBrowserMessage(record, data, isBinary);
    });
    socket.on("close", () => {
      record.socket = null;
      this.close(record, {
        state: "closed",
        code: "tab_closed",
        message: "browser closed the tab",
      });
    });
    socket.on("error", () => {
      this.close(record, { state: "closed", code: "socket_error", message: "socket error" });
    });
    record.spec.onAttach?.({
      send: (bytes) => {
        this.sendToBrowser(record, bytes);
      },
      buffered: () => record.socket?.bufferedAmount ?? 0,
      open: () => record.state !== "closed" && record.socket !== null,
    });
    this.launch(record);
  }

  private status(record: EngineRecord, status: EngineStatus): void {
    this.sendToBrowser(record, encodeEngineMessage({ type: "status", status }));
  }

  private sendToBrowser(record: EngineRecord, bytes: Uint8Array): void {
    const socket = record.socket;
    if (socket === null || socket.readyState !== socket.OPEN) return;
    socket.send(bytes, { binary: true }, () => {
      if (record.outputPaused && socket.bufferedAmount < LOW_WATER_BYTES) {
        record.outputPaused = false;
        record.engine?.resumeOutput();
      }
    });
    if (!record.outputPaused && socket.bufferedAmount > HIGH_WATER_BYTES) {
      record.outputPaused = true;
      record.engine?.pauseOutput();
    }
  }

  private launch(record: EngineRecord): void {
    const binary = this.binary();
    let start: Record<string, unknown>;
    try {
      if (binary === null)
        throw new EngineSessionError(
          "engine_missing",
          "PitikaEngine is not installed on this server.",
        );
      start = record.spec.buildStart(record.client);
    } catch (error) {
      const known = this.known(error);
      this.auditOpenFailure(record, known);
      this.close(record, { state: "closed", code: known.code, message: known.message });
      return;
    }
    record.state = "connecting";
    if (record.spec.info !== null) record.spec.info.state = "pending";
    this.status(record, { state: "connecting", clipboard: record.spec.clipboard });
    const engine = (this.options.spawnEngine ?? ((path) => new EngineProcess(path)))(binary);
    record.engine = engine;
    engine.on("message", (message) => {
      this.onEngineMessage(record, message);
    });
    engine.on("protocolError", () => {
      this.close(record, {
        state: "closed",
        code: "engine_protocol",
        message: "PitikaEngine sent data this server could not read. The session was closed.",
      });
    });
    engine.on("exit", (exit) => {
      if (record.state === "closed") return;
      record.engine = null;
      const message = record.engineFinished ? "Session ended." : describeEngineExit(exit);
      if (!record.engineFinished) {
        this.auditOpenFailure(record, new EngineSessionError("engine_crashed", message));
      }
      this.close(record, { state: "closed", code: "engine_exited", message });
    });
    const payload = {
      v: ENGINE_PROTOCOL_VERSION,
      protocol: record.spec.protocol,
      ...record.client,
      ...start,
      connectTimeoutMs: this.options.connectTimeoutMs,
      compress: this.options.compress ?? true,
    };
    engine.send(Uint8Array.of(ENGINE_OP.start, ...Buffer.from(JSON.stringify(payload), "utf8")));
    record.readyTimer = setTimeout(() => {
      if (record.state !== "connecting") return;
      const error = new EngineSessionError(
        "engine_timeout",
        "PitikaEngine did not connect in time.",
      );
      this.auditOpenFailure(record, error);
      this.close(record, { state: "closed", code: error.code, message: error.message });
    }, this.options.connectTimeoutMs + READY_SLACK_MS);
    record.readyTimer.unref();
  }

  private known(error: unknown): EngineSessionError {
    if (error instanceof EngineSessionError) return error;
    if (error instanceof HttpError) return new EngineSessionError(error.code, error.message);
    return new EngineSessionError(
      "internal_error",
      error instanceof Error ? error.message.slice(0, 200) : "Unexpected error",
    );
  }

  private onEngineMessage(record: EngineRecord, message: Buffer): void {
    if (record.state === "closed") return;
    const opcode = message[0] ?? 0;
    const payload = message.subarray(1);
    switch (opcode) {
      case ENGINE_OP.ready: {
        if (record.state !== "connecting") return;
        if (record.readyTimer !== null) clearTimeout(record.readyTimer);
        record.readyTimer = null;
        record.state = "ready";
        record.readyAt = this.now();
        const ready = parseJson(payload);
        const kind = ready.kind === "terminal" ? "terminal" : "display";
        if (record.spec.info !== null) {
          record.spec.info.state = "ready";
          record.spec.info.readyAt = nowIso(this.now());
        }
        record.spec.onReady?.(record.client);
        this.auditOpen(record);
        this.status(record, {
          state: "ready",
          kind,
          clipboard: record.spec.clipboard,
          recording: record.spec.info?.recording ?? false,
          ...(record.spec.notice !== undefined ? { notice: record.spec.notice } : {}),
          ...(record.spec.readyStatus ?? {}),
        });
        return;
      }
      case ENGINE_OP.error: {
        const body = parseJson(payload);
        record.engineFinished = true;
        const error = new EngineSessionError(
          text(body.code, "engine_error", 64),
          text(body.message, "PitikaEngine reported an error."),
        );
        if (record.state === "connecting") this.auditOpenFailure(record, error);
        this.close(record, { state: "closed", code: error.code, message: error.message });
        return;
      }
      case ENGINE_OP.bye: {
        const body = parseJson(payload);
        record.engineFinished = true;
        this.close(record, {
          state: "closed",
          code: "ended",
          message: text(body.reason, "Session ended."),
        });
        return;
      }
      case ENGINE_OP.log:
        // Diagnostics only; dropped (the engine never puts secrets or user data in them).
        return;
      default:
        break;
    }
    if (!ENGINE_BROWSER_MAY_RECEIVE.has(opcode)) return;
    if (opcode === ENGINE_OP.clipboard && !record.spec.clipboard) return;
    record.spec.onOutput?.(message);
    this.sendToBrowser(record, message);
  }

  private onBrowserMessage(record: EngineRecord, data: unknown, isBinary: boolean): void {
    if (record.state === "closed" || !isBinary) return;
    const bytes = Array.isArray(data)
      ? Buffer.concat(data as Buffer[])
      : data instanceof ArrayBuffer
        ? Buffer.from(data)
        : (data as Buffer);
    if (bytes.length === 0) return;
    if (bytes.length > ENGINE_MAX_CLIENT_MESSAGE) {
      this.close(record, {
        state: "closed",
        code: "message_too_large",
        message: "The browser sent a message that was too large.",
      });
      return;
    }
    const opcode = bytes[0] ?? 0;
    if (opcode === ENGINE_OP.ping) {
      this.sendToBrowser(record, Uint8Array.of(ENGINE_OP.pong, ...bytes.subarray(1, 65)));
      return;
    }
    if (ENGINE_BROWSER_FILE_OPS.has(opcode)) {
      this.onBrowserFile(record, bytes);
      return;
    }
    if (!ENGINE_BROWSER_MAY_SEND.has(opcode)) return;
    if (opcode === ENGINE_OP.clipboard && !record.spec.clipboard) return;
    if (
      record.spec.viewOnly === true &&
      (opcode === ENGINE_OP.key || opcode === ENGINE_OP.mouse || opcode === ENGINE_OP.clipboard)
    ) {
      return;
    }
    if (record.state !== "ready") return;
    let forward: Buffer = bytes;
    if (opcode === ENGINE_OP.clipboard) {
      const joined = this.joinClipboard(record, bytes);
      if (joined === null) return;
      forward = joined;
    }
    const now = this.now();
    if (now - record.lastTouch > TOUCH_EVERY_MS) {
      record.lastTouch = now;
      this.options.touchAuthSession(record.actor.authSessionId);
    }
    record.spec.onInput?.(forward);
    record.engine?.send(forward);
  }

  /**
   * Clipboard images arrive in parts (each browser message is at most 64 KiB): keep the parts
   * (kind 2) and hand the engine one whole PNG (kind 1). Returns what to forward, or null.
   */
  private joinClipboard(record: EngineRecord, bytes: Buffer): Buffer | null {
    const kind = bytes[1];
    if (kind === ENGINE_CLIPBOARD_PNG_PART || kind === ENGINE_CLIPBOARD_PNG) {
      const part = bytes.subarray(2);
      record.clipPartBytes += part.length;
      if (record.clipPartBytes > ENGINE_MAX_CLIPBOARD_IMAGE_BYTES) {
        // Too large: drop the whole image (the browser checks the size before sending too).
        record.clipParts = [];
        record.clipPartBytes = kind === ENGINE_CLIPBOARD_PNG ? 0 : Number.POSITIVE_INFINITY;
        return null;
      }
      if (kind === ENGINE_CLIPBOARD_PNG_PART) {
        record.clipParts.push(Buffer.from(part));
        return null;
      }
      const whole = Buffer.concat([
        Buffer.from([ENGINE_OP.clipboard, ENGINE_CLIPBOARD_PNG]),
        ...record.clipParts,
        part,
      ]);
      record.clipParts = [];
      record.clipPartBytes = 0;
      return whole;
    }
    // Anything else (text) also ends an unfinished image.
    record.clipParts = [];
    record.clipPartBytes = 0;
    return bytes;
  }

  private onBrowserFile(record: EngineRecord, bytes: Buffer): void {
    const handler = record.spec.onBrowserFile;
    if (handler === undefined || record.spec.viewOnly === true || record.state !== "ready") return;
    let message: EngineMessage;
    try {
      message = decodeEngineMessage(bytes);
    } catch (error) {
      if (error instanceof EngineDecodeError) return;
      throw error;
    }
    const now = this.now();
    if (now - record.lastTouch > TOUCH_EVERY_MS) {
      record.lastTouch = now;
      this.options.touchAuthSession(record.actor.authSessionId);
    }
    handler(message);
  }

  private auditOpen(record: EngineRecord): void {
    const audit = record.spec.audit;
    if (audit === undefined) return;
    this.audit(record, {
      action: "session.open",
      result: "success",
      deviceId: audit.deviceId,
      target: audit.target,
      detail: { session: record.id, engine: "pitika", ...audit.detail },
    });
  }

  private auditOpenFailure(record: EngineRecord, error: EngineSessionError): void {
    const audit = record.spec.audit;
    if (audit === undefined || record.state === "ready") return;
    this.audit(record, {
      action: "session.open",
      result: "failure",
      deviceId: audit.deviceId,
      target: audit.target,
      detail: {
        session: record.id,
        engine: "pitika",
        code: error.code,
        reason: error.message.slice(0, 300),
      },
    });
  }

  private audit(
    record: EngineRecord,
    event: Omit<AuditEvent, "userId" | "username" | "clientIp">,
  ): void {
    this.options.audit({
      protocol: record.spec.protocol,
      ...event,
      userId: record.actor.userId,
      username: record.actor.username,
      clientIp: record.actor.clientIp,
    });
  }

  private close(
    record: EngineRecord,
    how: { state: "closed"; code: string; message: string; terminatedBy?: string },
  ): void {
    if (record.state === "closed") return;
    const wasReady = record.state === "ready";
    record.state = "closed";
    if (record.spec.info !== null) record.spec.info.state = "closed";
    if (record.pendingTimer !== null) clearTimeout(record.pendingTimer);
    if (record.readyTimer !== null) clearTimeout(record.readyTimer);
    this.tokens.revokeWhere((id) => id === record.id);
    this.sessions.delete(record.id);
    const socket = record.socket;
    record.socket = null;
    if (socket !== null && socket.readyState === socket.OPEN) {
      socket.send(
        encodeEngineMessage({
          type: "status",
          status: {
            state: "closed",
            code: how.code.slice(0, 64),
            message: how.message.slice(0, 500),
          },
        }),
        { binary: true },
        () => {
          socket.close(1000, "closed");
        },
      );
    }
    const engine = record.engine;
    record.engine = null;
    if (engine !== null && engine.alive) {
      engine.send(Uint8Array.of(ENGINE_OP.stop));
      engine.stop();
    }
    try {
      record.spec.onClose?.();
    } catch {
      // A failing recorder must not keep the session open.
    }
    const audit = record.spec.audit;
    if (audit !== undefined && wasReady) {
      const opened = record.readyAt ?? this.now();
      this.audit(record, {
        action: "session.close",
        result: "success",
        deviceId: audit.deviceId,
        target: audit.target,
        detail: {
          session: record.id,
          engine: "pitika",
          reason: how.message.slice(0, 200),
          durationSeconds: Math.max(0, Math.round((this.now() - opened) / 1000)),
          ...(how.terminatedBy !== undefined ? { terminatedBy: how.terminatedBy } : {}),
        },
      });
    }
  }
}
