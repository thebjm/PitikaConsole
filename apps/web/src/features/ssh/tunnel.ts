import { API_ROUTES, TUNNEL_CLOSE, parseSshServerMessage } from "@pitikaconsole/shared";
import type {
  CreateSessionResponse,
  SshClientMessage,
  SshErrorCode,
  SshHostKeyPrompt,
} from "@pitikaconsole/shared";
import { apiClient } from "../../lib/api";
import { createSessionWithSignIn } from "../../lib/signIn";
import { platform } from "../../platform";

export type TunnelPhase =
  "idle" | "requesting" | "connecting" | "authenticating" | "hostkey" | "ready" | "closed";

export interface TunnelError {
  code: SshErrorCode | "request_failed" | "connection_lost";
  message: string;
  expected?: string;
  received?: string;
}

export interface TunnelState {
  phase: TunnelPhase;
  sessionId: string | null;
  prompt: SshHostKeyPrompt | null;
  error: TunnelError | null;
  exit: { code: number | null; signal: string | null } | null;
  /** WebSocket close code once closed. */
  closeCode: number | null;
  /** The server records this session (shows the REC badge). */
  recording: boolean;
  /**
   * Clipboard sharing allowed for this connection (PitikaEngine sessions report it; SSH leaves it
   * unset, which means allowed).
   */
  clipboard?: boolean;
}

export interface TunnelOptions {
  connectionId: string;
  onData: (bytes: Uint8Array) => void;
  onState: (state: TunnelState) => void;
  createSession?: (connectionId: string) => Promise<CreateSessionResponse>;
  createSocket?: (url: string) => WebSocket;
  /** Shown in the "Sign in with" login dialog. */
  title?: string;
}

const PING_INTERVAL_MS = 25_000;
/** Stay well below the server's 64 KiB frame limit (UTF-8 can use 4 bytes per char). */
const MAX_INPUT_CHARS = 8 * 1024;

export const initialTunnelState: TunnelState = {
  phase: "idle",
  sessionId: null,
  prompt: null,
  error: null,
  exit: null,
  closeCode: null,
  recording: false,
};

/** Split terminal input so no frame exceeds the server's limit, e.g. when pasting a big file. */
export function chunkInput(text: string, max = MAX_INPUT_CHARS): string[] {
  if (text.length <= max) return [text];
  const chunks: string[] = [];
  let index = 0;
  while (index < text.length) {
    let end = Math.min(index + max, text.length);
    // Do not cut a surrogate pair in half.
    const code = text.charCodeAt(end - 1);
    if (end < text.length && code >= 0xd800 && code <= 0xdbff) end -= 1;
    chunks.push(text.slice(index, end));
    index = end;
  }
  return chunks;
}

/** `instanceof ArrayBuffer` fails across realms (iframes, test environments). */
function isArrayBuffer(value: unknown): value is ArrayBuffer {
  return Object.prototype.toString.call(value) === "[object ArrayBuffer]";
}

/** True when the tunnel dropped without the server explaining why (worth a reconnect). */
export function isUnexpectedDrop(state: TunnelState): boolean {
  return (
    state.phase === "closed" &&
    state.error?.code === "connection_lost" &&
    state.closeCode !== TUNNEL_CLOSE.sessionEnded
  );
}

/**
 * One SSH session over the authenticated tunnel: POST /sessions for a single-use token, then
 * `WS /tunnels/ssh`. Binary frames carry terminal bytes; text frames carry JSON control messages.
 * Secrets never pass through here: the server reads them from the vault.
 */
export class SshTunnel {
  private state: TunnelState = { ...initialTunnelState };
  private socket: WebSocket | null = null;
  private pingTimer: ReturnType<typeof setInterval> | undefined;
  private disposed = false;
  private readonly encoder = new TextEncoder();

  constructor(private readonly options: TunnelOptions) {}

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
          ? await createSessionWithSignIn(this.options.connectionId, this.options.title ?? "SSH")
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

    const url = new URL(apiClient.wsUrl(API_ROUTES.sshTunnel, platform.getPageOrigin()));
    url.searchParams.set("token", created.token);
    url.searchParams.set("cols", String(Math.max(1, Math.round(cols))));
    url.searchParams.set("rows", String(Math.max(1, Math.round(rows))));
    const socket = (this.options.createSocket ?? ((u: string) => new WebSocket(u)))(url.toString());
    socket.binaryType = "arraybuffer";
    this.socket = socket;

    socket.addEventListener("open", () => {
      this.pingTimer = setInterval(() => {
        this.sendControl({ type: "ping" });
      }, PING_INTERVAL_MS);
    });
    socket.addEventListener("message", (event: MessageEvent) => {
      if (typeof event.data === "string") {
        this.onControl(event.data);
      } else if (isArrayBuffer(event.data)) {
        this.options.onData(new Uint8Array(event.data));
      }
    });
    socket.addEventListener("close", (event: CloseEvent) => {
      clearInterval(this.pingTimer);
      this.socket = null;
      let error = this.state.error;
      if (!error && event.code === TUNNEL_CLOSE.sessionEnded) {
        error = { code: "session_ended", message: "Your sign-in ended, so the session closed." };
      } else if (!error && event.code !== TUNNEL_CLOSE.normal && this.state.exit === null) {
        error = { code: "connection_lost", message: "The connection to the server was lost." };
      }
      this.update({ phase: "closed", prompt: null, closeCode: event.code, error });
    });
  }

  private onControl(raw: string): void {
    const parsed = parseSshServerMessage(raw);
    if (!parsed.ok) return;
    const message = parsed.message;
    switch (message.type) {
      case "status":
        this.update({
          phase: message.state,
          prompt: null,
          ...(message.recording !== undefined ? { recording: message.recording } : {}),
        });
        break;
      case "hostkey.prompt":
        this.update({ phase: "hostkey", prompt: message });
        break;
      case "error":
        this.update({
          error: {
            code: message.code,
            message: message.message,
            ...(message.expected !== undefined ? { expected: message.expected } : {}),
            ...(message.received !== undefined ? { received: message.received } : {}),
          },
        });
        break;
      case "exit":
        this.update({ exit: { code: message.code, signal: message.signal } });
        break;
      case "pong":
        break;
    }
  }

  private sendControl(message: SshClientMessage): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
  }

  /** Terminal input (keystrokes or pasted text). */
  send(text: string): void {
    if (this.state.phase !== "ready" || this.socket?.readyState !== WebSocket.OPEN) return;
    for (const chunk of chunkInput(text)) this.socket.send(this.encoder.encode(chunk));
  }

  resize(cols: number, rows: number): void {
    if (cols < 1 || rows < 1) return;
    this.sendControl({ type: "resize", cols: Math.min(cols, 1000), rows: Math.min(rows, 500) });
  }

  answerHostKey(accept: boolean): void {
    this.sendControl({ type: "hostkey.answer", accept });
    this.update({ prompt: null, phase: accept ? "connecting" : this.state.phase });
  }

  /** Close the session (the server ends the SSH connection and writes the audit entry). */
  close(): void {
    this.disposed = true;
    clearInterval(this.pingTimer);
    const socket = this.socket;
    this.socket = null;
    if (socket && socket.readyState <= WebSocket.OPEN) socket.close(TUNNEL_CLOSE.normal);
    else if (this.state.sessionId && this.state.phase !== "closed") {
      void apiClient.closeSession(this.state.sessionId).catch(() => undefined);
    }
  }
}
