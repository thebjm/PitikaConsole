// Small transport helpers for the Services panel: run one command over an SSH connection with
// output and time limits, and speak HTTP to the Docker Engine API over any duplex stream.
import { request as httpRequest } from "node:http";
import type { IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import type { Duplex } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import type { Client, ClientChannel } from "ssh2";
import { SudoPromptWatcher } from "./sudo.js";
import type { OneTimeSudoPassword } from "./sudo.js";

export interface ExecResult {
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  /** How many times sudo prompted (0 = it did not ask; 2+ = the password was rejected). */
  sudoPrompts: number;
}

export class ExecTimeoutError extends Error {
  override readonly name = "ExecTimeoutError";
}

/**
 * Run `command` (no pty) and collect its output, killing the channel on timeout. With
 * `sudoPassword`, sudo's marker prompt (see sudo.ts) is answered once from stdin and stdin is
 * then closed, so a wrong password ends the command instead of waiting for another try.
 */
export function execCollect(
  client: Client,
  command: string,
  options: { timeoutMs: number; maxBytes: number; sudoPassword?: OneTimeSudoPassword | null },
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    client.exec(command, (error, stream) => {
      if (error) {
        reject(error);
        return;
      }
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let bytes = 0;
      let truncated = false;
      let code: number | null = null;
      let signal: string | null = null;
      let settled = false;
      const take = (target: Buffer[]) => (data: Buffer) => {
        if (bytes >= options.maxBytes) {
          truncated = true;
          return;
        }
        const room = options.maxBytes - bytes;
        const piece = data.length > room ? data.subarray(0, room) : data;
        if (piece.length < data.length) truncated = true;
        bytes += piece.length;
        target.push(piece);
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        stream.close();
        reject(new ExecTimeoutError("The command did not finish in time."));
      }, options.timeoutMs);
      // sudo -S prompts on stderr; watch both streams (each holds its own partial marker).
      let prompts = 0;
      const onPrompt = () => {
        prompts += 1;
        if (prompts > 1) return; // rejected: stdin is already closed, sudo gives up by itself
        const line = options.sudoPassword?.take() ?? null;
        if (line === null) {
          stream.end();
          return;
        }
        stream.write(line, () => {
          line.fill(0);
        });
        stream.end();
      };
      const outWatcher = new SudoPromptWatcher(onPrompt);
      const errWatcher = new SudoPromptWatcher(onPrompt);
      const outText = new StringDecoder("utf8");
      const errText = new StringDecoder("utf8");
      const takeOut = take(out);
      const takeErr = take(err);
      stream.on("data", (data: Buffer) => {
        takeOut(Buffer.from(outWatcher.feed(outText.write(data)), "utf8"));
      });
      stream.stderr.on("data", (data: Buffer) => {
        takeErr(Buffer.from(errWatcher.feed(errText.write(data)), "utf8"));
      });
      stream.on("exit", (exitCode: number | null, exitSignal?: string) => {
        code = exitCode;
        signal = exitSignal ?? null;
      });
      stream.on("close", () => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        resolve({
          code,
          signal,
          stdout: Buffer.concat(out).toString("utf8") + outWatcher.flush(),
          stderr: Buffer.concat(err).toString("utf8") + errWatcher.flush(),
          truncated,
          sudoPrompts: prompts,
        });
      });
      stream.on("error", (streamError: Error) => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        reject(streamError);
      });
    });
  });
}

/** Start a long-running command (logs). A pty makes sshd hang up the process when we close. */
export function execStream(client: Client, command: string, pty: boolean): Promise<ClientChannel> {
  return new Promise((resolve, reject) => {
    const callback = (error: Error | undefined, stream: ClientChannel) => {
      if (error) reject(error);
      else resolve(stream);
    };
    if (pty) client.exec(command, { pty: { term: "dumb", cols: 400, rows: 50 } }, callback);
    else client.exec(command, callback);
  });
}

export function openStreamLocal(client: Client, socketPath: string): Promise<ClientChannel> {
  return new Promise((resolve, reject) => {
    client.openssh_forwardOutStreamLocal(socketPath, (error, stream) => {
      if (error) reject(error);
      else resolve(stream);
    });
  });
}

// ───────────────────────────── Docker Engine API ─────────────────────────────

export interface DockerTls {
  host: string;
  port: number;
  ca?: string | undefined;
  cert?: string | undefined;
  key?: string | undefined;
  rejectUnauthorized: boolean;
}

/** How to reach the daemon: a fresh stream per request (SSH socket forward) or TLS. */
export type DockerTransport =
  { type: "stream"; open: () => Promise<Duplex> } | { type: "tls"; tls: DockerTls };

export class DockerHttpError extends Error {
  override readonly name = "DockerHttpError";
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Make a duplex stream look enough like a net.Socket for Node's HTTP client. */
function socketLike(stream: Duplex): Duplex {
  const target = stream as Duplex & Record<string, unknown>;
  for (const method of ["setTimeout", "setNoDelay", "setKeepAlive", "ref", "unref"]) {
    if (typeof target[method] !== "function") {
      target[method] = () => target;
    }
  }
  return stream;
}

/** Open a request and resolve with the response stream once headers arrive. */
export async function dockerRequest(
  transport: DockerTransport,
  method: "GET" | "POST",
  path: string,
  timeoutMs: number,
): Promise<IncomingMessage> {
  const headers = { host: "docker", accept: "application/json", "content-length": "0" };
  const make = async () => {
    if (transport.type === "tls") {
      return httpsRequest({
        host: transport.tls.host,
        port: transport.tls.port,
        method,
        path,
        headers,
        ca: transport.tls.ca,
        cert: transport.tls.cert,
        key: transport.tls.key,
        rejectUnauthorized: transport.tls.rejectUnauthorized,
        agent: false,
        // Self-signed daemon certificates are usually issued for an IP; allow any name only
        // when certificate checks are off.
        ...(transport.tls.rejectUnauthorized ? {} : { checkServerIdentity: () => undefined }),
      });
    }
    const stream = socketLike(await transport.open());
    return httpRequest({
      method,
      path,
      headers,
      // createConnection is only used when no agent is set (agent: false would ignore it).
      createConnection: () => stream,
    });
  };
  const req = await make();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      req.destroy(new DockerHttpError(504, "Docker did not answer in time."));
    }, timeoutMs);
    req.on("response", (response) => {
      clearTimeout(timer);
      resolve(response);
    });
    req.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    req.end();
  });
}

/** Read a whole (small) response body with a size cap. */
export function readBody(response: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    response.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        response.destroy(new DockerHttpError(502, "Docker's reply was too large."));
        return;
      }
      chunks.push(chunk);
    });
    response.on("end", () => {
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    response.on("error", reject);
  });
}

/** Request + JSON body, turning non-2xx into DockerHttpError with Docker's own message. */
export async function dockerJson(
  transport: DockerTransport,
  method: "GET" | "POST",
  path: string,
  options: { timeoutMs: number; maxBytes: number },
): Promise<{ status: number; data: unknown }> {
  const response = await dockerRequest(transport, method, path, options.timeoutMs);
  const text = await readBody(response, options.maxBytes);
  const status = response.statusCode ?? 0;
  let data: unknown = undefined;
  if (text.trim() !== "") {
    try {
      data = JSON.parse(text);
    } catch {
      data = undefined;
    }
  }
  if (status >= 400) {
    const message =
      typeof data === "object" &&
      data !== null &&
      typeof (data as { message?: unknown }).message === "string"
        ? (data as { message: string }).message
        : `Docker answered HTTP ${String(status)}`;
    throw new DockerHttpError(status, message.slice(0, 300));
  }
  return { status, data };
}
