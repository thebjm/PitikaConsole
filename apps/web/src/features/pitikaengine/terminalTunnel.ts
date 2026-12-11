import {
  API_ROUTES,
  ENGINE_SUBPROTOCOL,
  EngineDecodeError,
  decodeEngineMessage,
  encodeEngineMessage,
} from "@pitikaconsole/shared";
import type {
  CreateSessionResponse,
  EngineMessage,
  EngineStatus,
  SshErrorCode,
} from "@pitikaconsole/shared";
import { apiClient } from "../../lib/api";
import { createSessionWithSignIn } from "../../lib/signIn";
import { platform } from "../../platform";
import { chunkInput, initialTunnelState } from "../ssh/tunnel";
import type { TunnelError, TunnelOptions, TunnelState } from "../ssh/tunnel";

const PING_INTERVAL_MS = 25_000;
/** WebSocket close codes the server uses (normal close / sign-in ended). */
const CLOSE_NORMAL = 1000;

/** Engine STATUS codes → the terminal's error codes (for wording and reconnect decisions). */
function errorCode(code: string | undefined): SshErrorCode {
  switch (code) {
    case "connect_failed":
    case "host_not_found":
      return "connect_failed";
    case "vault_locked":
      return "vault_locked";
    case "ready_timeout":
    case "timeout":
      return "timeout";
    case "bad_option":
    case "config_invalid":
      return "config_invalid";
    case "signed_out":
    case "terminated":
    case "closed":
      return "session_ended";
    default:
      return "internal_error";
  }
}

function isArrayBuffer(value: unknown): value is ArrayBuffer {
  return Object.prototype.toString.call(value) === "[object ArrayBuffer]";
}

/**
 * A terminal session carried by PitikaEngine (Telnet in E1), with the same surface as SshTunnel
 * so TerminalPanel can use either: POST /sessions for a single-use token, then
 * `WS /tunnels/engine` speaking the PitikaEngine protocol (TERM_OUTPUT / TERM_INPUT /
 * TERM_RESIZE). The credential stays on the server; the engine signs in there.
 */
export class EngineTerminalTunnel {
  private state: TunnelState = { ...initialTunnelState };
  private socket: WebSocket | null = null;
  private pingTimer: ReturnType<typeof setInterval> | undefined;
  private disposed = false;
  private readonly encoder = new TextEncoder();

  constructor(
    private readonly options: TunnelOptions & {
      createSocket?: (url: string, protocol: string) => WebSocket;
    },
  ) {}

  get current(): TunnelState {
    return this.state;
  }

  private update(patch: Partial<TunnelState>): void {
    this.state = { ...this.state, ...patch };
    if (!this.disposed) this.options.onState(this.state);
  }

  async connect(cols: number, rows: number): Promise<void> {
    this.update({ ...initialTunnelState, phase: "requesting" });
    let created: CreateSessionResponse;
    try {
      const create = this.options.createSession;
      created =
        create === undefined
          ? await createSessionWithSignIn(this.options.connectionId, this.options.title ?? "Telnet")
          : await create(this.options.connectionId);
    } catch (error) {
      this.update({
        phase: "closed",
        error: {
          code: "request_failed",
          message: error instanceof Error ? error.message : "Could not start the session.",
        },
      });
      return;
    }
    if (this.disposed) {
      void apiClient.closeSession(created.session.id).catch(() => undefined);
      return;
    }
    this.update({ phase: "connecting", sessionId: created.session.id });

    const url = new URL(apiClient.wsUrl(API_ROUTES.engineTunnel, platform.getPageOrigin()));
    url.searchParams.set("token", created.token);
    url.searchParams.set("cols", String(Math.max(1, Math.round(cols))));
    url.searchParams.set("rows", String(Math.max(1, Math.round(rows))));
    const socket = (this.options.createSocket ?? ((u: string, p: string) => new WebSocket(u, p)))(
      url.toString(),
      ENGINE_SUBPROTOCOL,
    );
    socket.binaryType = "arraybuffer";
    this.socket = socket;

    socket.addEventListener("open", () => {
      this.pingTimer = setInterval(() => {
        this.sendMessage({ type: "ping", data: new Uint8Array() });
      }, PING_INTERVAL_MS);
    });
    socket.addEventListener("message", (event: MessageEvent) => {
      if (!isArrayBuffer(event.data)) return;
      let message: EngineMessage;
      try {
        message = decodeEngineMessage(new Uint8Array(event.data));
      } catch (error) {
        if (error instanceof EngineDecodeError) return;
        throw error;
      }
      if (message.type === "termOutput") this.options.onData(message.data);
      else if (message.type === "status") this.onStatus(message.status);
    });
    socket.addEventListener("close", (event: CloseEvent) => {
      clearInterval(this.pingTimer);
      this.socket = null;
      let error = this.state.error;
      if (!error && this.state.exit === null && event.code !== CLOSE_NORMAL) {
        error = { code: "connection_lost", message: "The connection to the server was lost." };
      }
      this.update({ phase: "closed", closeCode: event.code, error });
    });
  }

  private onStatus(status: EngineStatus): void {
    if (status.state === "connecting") {
      this.update({ phase: "connecting" });
    } else if (status.state === "ready") {
      this.update({
        phase: "ready",
        recording: status.recording ?? false,
        clipboard: status.clipboard ?? true,
      });
    } else if (status.code === "ended") {
      // The remote computer closed the connection (logout): a normal end, like an SSH exit.
      this.update({ exit: { code: null, signal: null } });
    } else {
      const error: TunnelError = {
        code: errorCode(status.code),
        message: status.message ?? "The session ended.",
      };
      this.update({ error });
    }
  }

  private sendMessage(message: EngineMessage): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(encodeEngineMessage(message));
  }

  /** Terminal input (keystrokes or pasted text). */
  send(text: string): void {
    if (this.state.phase !== "ready") return;
    for (const chunk of chunkInput(text)) {
      this.sendMessage({ type: "termInput", data: this.encoder.encode(chunk) });
    }
  }

  resize(cols: number, rows: number): void {
    if (cols < 1 || rows < 1) return;
    this.sendMessage({ type: "termResize", cols: Math.min(cols, 1000), rows: Math.min(rows, 500) });
  }

  /** Telnet has no host keys; present so TerminalPanel can treat both tunnels alike. */
  answerHostKey(): void {
    // Nothing to answer.
  }

  close(): void {
    this.disposed = true;
    clearInterval(this.pingTimer);
    const socket = this.socket;
    this.socket = null;
    if (socket && socket.readyState <= WebSocket.OPEN) socket.close(CLOSE_NORMAL);
    else if (this.state.sessionId && this.state.phase !== "closed") {
      void apiClient.closeSession(this.state.sessionId).catch(() => undefined);
    }
  }
}
