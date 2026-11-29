// A small WinRM client: open a remote shell, run one command line, collect or stream its output,
// and clean up (terminate signal + shell delete) in every outcome.
import { StringDecoder } from "node:string_decoder";
import { WinrmHttp, WinrmTransportError } from "./http.js";
import type { WinrmEndpoint } from "./http.js";
import {
  ACTIONS,
  WSMAN_TIMED_OUT,
  bodies,
  decodeClixml,
  envelope,
  parseCommandId,
  parseFault,
  parseReceive,
  parseShellId,
} from "./soap.js";

export class WinrmFaultError extends Error {
  override readonly name = "WinrmFaultError";
  constructor(
    readonly wsmanCode: string | null,
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface WinrmRunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
}

export interface WinrmStreamHandle {
  /** Stop the command, delete the shell and close the connection. */
  close: () => Promise<void>;
}

export interface WinrmStreamHandlers {
  onStdout: (text: string) => void;
  onStderr: (text: string) => void;
  onExit: (code: number | null) => void;
  onError: (error: Error) => void;
}

/** Long-poll length for Receive; the HTTP request limit must be longer. */
const RECEIVE_TIMEOUT_S = 20;

export class WinrmClient {
  private readonly http: WinrmHttp;

  constructor(endpoint: WinrmEndpoint) {
    this.http = new WinrmHttp({
      ...endpoint,
      requestTimeoutMs: Math.max(endpoint.requestTimeoutMs, (RECEIVE_TIMEOUT_S + 10) * 1000),
    });
  }

  close(): void {
    this.http.close();
  }

  private async call(
    action: string,
    body: string,
    extra: { shellId?: string; options?: Record<string, string>; timeoutS?: number } = {},
  ): Promise<string> {
    const xml = envelope({
      to: this.http.url,
      action,
      body,
      ...(extra.shellId === undefined ? {} : { shellId: extra.shellId }),
      ...(extra.options === undefined ? {} : { options: extra.options }),
      operationTimeout: `PT${String(extra.timeoutS ?? 60)}S`,
    });
    const response = await this.http.post(xml);
    if (response.status >= 400 || /<(?:[\w.-]+:)?Fault\b/.test(response.body)) {
      const fault = parseFault(response.body);
      if (fault !== null)
        throw new WinrmFaultError(fault.wsmanCode, response.status, fault.message);
      throw new WinrmTransportError(
        "protocol_error",
        `WinRM answered HTTP ${String(response.status)}.`,
        response.status,
      );
    }
    return response.body;
  }

  async openShell(): Promise<string> {
    const reply = await this.call(ACTIONS.create, bodies.createShell(), {
      options: { WINRS_NOPROFILE: "TRUE", WINRS_CODEPAGE: "65001" },
    });
    const id = parseShellId(reply);
    if (id === null || id === "")
      throw new WinrmTransportError("protocol_error", "WinRM did not return a shell id.");
    return id;
  }

  async startCommand(shellId: string, commandLine: string): Promise<string> {
    const reply = await this.call(ACTIONS.command, bodies.command(commandLine), {
      shellId,
      options: { WINRS_CONSOLEMODE_STDIN: "TRUE", WINRS_SKIP_CMD_SHELL: "FALSE" },
    });
    const id = parseCommandId(reply);
    if (id === null || id === "")
      throw new WinrmTransportError("protocol_error", "WinRM did not return a command id.");
    return id;
  }

  /** One Receive; an operation timeout (no output yet) counts as an empty, unfinished read. */
  async receive(shellId: string, commandId: string) {
    try {
      const reply = await this.call(ACTIONS.receive, bodies.receive(commandId), {
        shellId,
        options: { WSMAN_CMDSHELL_OPTION_KEEPALIVE: "TRUE" },
        timeoutS: RECEIVE_TIMEOUT_S,
      });
      return parseReceive(reply);
    } catch (error) {
      if (error instanceof WinrmFaultError && error.wsmanCode === WSMAN_TIMED_OUT) {
        return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), done: false, exitCode: null };
      }
      throw error;
    }
  }

  async cleanup(shellId: string, commandId: string | null): Promise<void> {
    if (commandId !== null) {
      await this.call(ACTIONS.signal, bodies.signal(commandId), { shellId, timeoutS: 10 }).catch(
        () => undefined,
      );
    }
    await this.call(ACTIONS.delete, "", { shellId, timeoutS: 10 }).catch(() => undefined);
  }

  /** Run one command line to completion with output and time limits. */
  async run(
    commandLine: string,
    options: { timeoutMs: number; maxBytes: number },
  ): Promise<WinrmRunResult> {
    const deadline = Date.now() + options.timeoutMs;
    const shellId = await this.openShell();
    let commandId: string | null = null;
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let bytes = 0;
    let truncated = false;
    const take = (target: Buffer[], data: Buffer) => {
      if (data.length === 0) return;
      const room = options.maxBytes - bytes;
      if (room <= 0) {
        truncated = true;
        return;
      }
      const piece = data.length > room ? data.subarray(0, room) : data;
      if (piece.length < data.length) truncated = true;
      bytes += piece.length;
      target.push(piece);
    };
    try {
      commandId = await this.startCommand(shellId, commandLine);
      for (;;) {
        if (Date.now() > deadline) {
          throw new WinrmTransportError(
            "timeout",
            "The Windows machine did not finish the command in time.",
          );
        }
        const chunk = await this.receive(shellId, commandId);
        take(out, chunk.stdout);
        take(err, chunk.stderr);
        if (chunk.done) {
          const done = commandId;
          commandId = null;
          await this.cleanup(shellId, done);
          return {
            code: chunk.exitCode,
            stdout: Buffer.concat(out).toString("utf8"),
            stderr: decodeClixml(Buffer.concat(err).toString("utf8")),
            truncated,
          };
        }
      }
    } catch (error) {
      await this.cleanup(shellId, commandId);
      throw error;
    }
  }

  /** Start a long-running command line and stream its output until it ends or close() is called. */
  async stream(commandLine: string, handlers: WinrmStreamHandlers): Promise<WinrmStreamHandle> {
    const shellId = await this.openShell();
    let commandId: string;
    try {
      commandId = await this.startCommand(shellId, commandLine);
    } catch (error) {
      await this.cleanup(shellId, null);
      throw error;
    }
    let closed = false;
    let finished = false;
    const outText = new StringDecoder("utf8");
    const errText = new StringDecoder("utf8");
    // Read through a call so the check after the await is not narrowed away.
    const isClosed = () => closed;
    const loop = async () => {
      try {
        while (!isClosed()) {
          const chunk = await this.receive(shellId, commandId);
          if (isClosed()) break;
          if (chunk.stdout.length > 0) handlers.onStdout(outText.write(chunk.stdout));
          if (chunk.stderr.length > 0) handlers.onStderr(errText.write(chunk.stderr));
          if (chunk.done) {
            finished = true;
            handlers.onExit(chunk.exitCode);
            break;
          }
        }
      } catch (error) {
        if (!isClosed())
          handlers.onError(error instanceof Error ? error : new Error(String(error)));
      }
    };
    const running = loop();
    return {
      close: async () => {
        if (closed) return;
        closed = true;
        // Drop the pending long-poll, then clean up over a fresh (re-authenticated) connection.
        this.http.abortInflight();
        await running;
        await this.cleanup(shellId, finished ? null : commandId);
        this.http.close();
      },
    };
  }
}
