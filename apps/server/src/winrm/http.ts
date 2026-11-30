// HTTP(S) transport for WS-Management: one kept-alive connection per client, NTLM (connection
// based) or Basic authentication, and NTLM message sealing on plain HTTP so the SOAP bodies are
// encrypted even without TLS. Basic over plain HTTP is refused: the password would travel in
// the clear.
import { createHash, X509Certificate } from "node:crypto";
import { Agent as HttpAgent, request as httpRequest } from "node:http";
import type { ClientRequest, IncomingMessage } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import type { Socket } from "node:net";
import { TLSSocket } from "node:tls";
import {
  NtlmError,
  authenticateMessage,
  channelBindingHash,
  negotiateMessage,
  parseChallenge,
} from "./ntlm.js";
import type { NtlmSession } from "./ntlm.js";

export type WinrmAuth = "ntlm" | "basic";

export interface WinrmEndpoint {
  host: string;
  port: number;
  https: boolean;
  /** Default "/wsman". */
  path?: string;
  auth: WinrmAuth;
  username: string;
  password: string;
  /** PEM CA certificate(s) to trust for the listener's certificate. */
  ca?: string | undefined;
  /** false = accept any certificate (self-signed listeners without a pasted CA). */
  rejectUnauthorized: boolean;
  /** Per-request time limit (must exceed the WS-Man operation timeout). */
  requestTimeoutMs: number;
  maxResponseBytes?: number;
}

export type WinrmTransportErrorCode =
  "auth_failed" | "connect_failed" | "timeout" | "tls_failed" | "protocol_error" | "config_invalid";

export class WinrmTransportError extends Error {
  override readonly name = "WinrmTransportError";
  constructor(
    readonly code: WinrmTransportErrorCode,
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

export interface WinrmHttpResponse {
  status: number;
  body: string;
}

const BOUNDARY = "Encrypted Boundary";
const ENCRYPTED_PROTOCOL = "application/HTTP-SPNEGO-session-encrypted";
const ENCRYPTED_CONTENT_TYPE = `multipart/encrypted;protocol="${ENCRYPTED_PROTOCOL}";boundary="${BOUNDARY}"`;
const SOAP_CONTENT_TYPE = "application/soap+xml;charset=UTF-8";
const DEFAULT_MAX_RESPONSE = 16 * 1024 * 1024;

/** Hash for RFC 5929 tls-server-end-point: the certificate's own signature hash, MD5/SHA-1 → SHA-256. */
export function certificateBindingHash(der: Buffer): Buffer {
  let algorithm = "sha256";
  try {
    const cert = new X509Certificate(der) as X509Certificate & { signatureAlgorithmOid?: string };
    const oid = cert.signatureAlgorithmOid ?? signatureOidFromDer(der);
    if (
      oid !== null &&
      /\.(12|4\.3\.3)$/.test(oid) &&
      /^1\.2\.840\.(113549\.1\.1|10045)/.test(oid)
    ) {
      algorithm = "sha384";
    } else if (
      oid !== null &&
      /\.(13|4\.3\.4)$/.test(oid) &&
      /^1\.2\.840\.(113549\.1\.1|10045)/.test(oid)
    ) {
      algorithm = "sha512";
    }
  } catch {
    algorithm = "sha256";
  }
  return createHash(algorithm).update(der).digest();
}

/** Certificate ::= SEQUENCE { tbs SEQUENCE, signatureAlgorithm SEQUENCE { OID, … }, … }. */
export function signatureOidFromDer(der: Buffer): string | null {
  const readHeader = (at: number): { tag: number; length: number; body: number } | null => {
    if (at + 2 > der.length) return null;
    const tag = der[at] ?? 0;
    let length = der[at + 1] ?? 0;
    let body = at + 2;
    if (length & 0x80) {
      const count = length & 0x7f;
      if (count === 0 || count > 4) return null;
      length = 0;
      for (let i = 0; i < count; i++) length = length * 256 + (der[body + i] ?? 0);
      body += count;
    }
    return { tag, length, body };
  };
  const outer = readHeader(0);
  if (outer?.tag !== 0x30) return null;
  const tbs = readHeader(outer.body);
  if (tbs?.tag !== 0x30) return null;
  const alg = readHeader(tbs.body + tbs.length);
  if (alg?.tag !== 0x30) return null;
  const oid = readHeader(alg.body);
  if (oid?.tag !== 0x06) return null;
  const bytes = der.subarray(oid.body, oid.body + oid.length);
  const parts: number[] = [];
  let value = 0;
  bytes.forEach((byte, index) => {
    value = value * 128 + (byte & 0x7f);
    if (!(byte & 0x80)) {
      if (index === 0 || parts.length === 0) {
        parts.push(value < 80 ? Math.floor(value / 40) : 2, value < 80 ? value % 40 : value - 80);
      } else {
        parts.push(value);
      }
      value = 0;
    }
  });
  return parts.join(".");
}

/** Build the multipart/encrypted body pywinrm and Windows agree on. */
export function encryptBody(session: NtlmSession, xml: string): Buffer {
  const plain = Buffer.from(xml, "utf8");
  const { signature, sealed } = session.wrap(plain);
  const length = Buffer.alloc(4);
  length.writeUInt32LE(signature.length, 0);
  return Buffer.concat([
    Buffer.from(
      `--${BOUNDARY}\r\n\tContent-Type: ${ENCRYPTED_PROTOCOL}\r\n` +
        `\tOriginalContent: type=${SOAP_CONTENT_TYPE};Length=${String(plain.length)}\r\n` +
        `--${BOUNDARY}\r\n\tContent-Type: application/octet-stream\r\n`,
      "latin1",
    ),
    length,
    signature,
    sealed,
    Buffer.from(`--${BOUNDARY}--\r\n`, "latin1"),
  ]);
}

/** Split a multipart/encrypted body into its parts and unseal each. */
export function decryptBody(
  unwrap: (sealed: Buffer, signature: Buffer) => Buffer,
  body: Buffer,
): Buffer {
  const marker = Buffer.from(`--${BOUNDARY}\r\n`, "latin1");
  const end = Buffer.from(`--${BOUNDARY}--\r\n`, "latin1");
  const octet = Buffer.from("\tContent-Type: application/octet-stream\r\n", "latin1");
  const parts: Buffer[] = [];
  let at = body.indexOf(marker);
  while (at !== -1) {
    const start = at + marker.length;
    const next = body.indexOf(marker, start);
    parts.push(body.subarray(start, next === -1 ? body.length : next));
    at = next;
  }
  const out: Buffer[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const header = (parts[i] ?? Buffer.alloc(0)).toString("latin1");
    const lengthMatch = /Length=(\d+)/.exec(header);
    if (lengthMatch === null)
      throw new WinrmTransportError("protocol_error", "Encrypted reply without a length.");
    let payload = parts[i + 1] ?? Buffer.alloc(0);
    const endAt = payload.lastIndexOf(end);
    if (endAt !== -1) payload = payload.subarray(0, endAt);
    if (payload.subarray(0, octet.length).equals(octet)) payload = payload.subarray(octet.length);
    if (payload.length < 4)
      throw new WinrmTransportError("protocol_error", "Encrypted reply too short.");
    const sigLength = payload.readUInt32LE(0);
    const signature = payload.subarray(4, 4 + sigLength);
    const sealed = payload.subarray(4 + sigLength, 4 + sigLength + Number(lengthMatch[1]));
    out.push(unwrap(sealed, signature));
  }
  if (out.length === 0)
    throw new WinrmTransportError("protocol_error", "Encrypted reply had no parts.");
  return Buffer.concat(out);
}

function negotiateToken(header: string | string[] | undefined): Buffer | null {
  const values = Array.isArray(header) ? header : header === undefined ? [] : [header];
  for (const value of values) {
    for (const part of value.split(",")) {
      const match = /^\s*(?:Negotiate|NTLM)\s+([A-Za-z0-9+/=]+)\s*$/i.exec(part);
      if (match?.[1] !== undefined) return Buffer.from(match[1], "base64");
    }
  }
  return null;
}

function offers(header: string | string[] | undefined, scheme: string): boolean {
  const values = Array.isArray(header) ? header : header === undefined ? [] : [header];
  return values.some((v) => new RegExp(`(^|,)\\s*${scheme}\\b`, "i").test(v));
}

interface RawResponse {
  status: number;
  headers: IncomingMessage["headers"];
  body: Buffer;
  socket: Socket;
}

export class WinrmHttp {
  private readonly agent: HttpAgent | HttpsAgent;
  private session: NtlmSession | null = null;
  private authedSocket: Socket | null = null;
  private readonly inflight = new Set<ClientRequest>();
  private closed = false;

  constructor(readonly endpoint: WinrmEndpoint) {
    if (endpoint.auth === "basic" && !endpoint.https) {
      throw new WinrmTransportError(
        "config_invalid",
        "Basic authentication is only allowed over HTTPS (port 5986). Use NTLM for plain HTTP; its messages are encrypted.",
      );
    }
    const common = { keepAlive: true, maxSockets: 1, maxFreeSockets: 1 };
    this.agent = endpoint.https
      ? new HttpsAgent({
          ...common,
          ca: endpoint.ca,
          rejectUnauthorized: endpoint.rejectUnauthorized,
          ...(endpoint.rejectUnauthorized ? {} : { checkServerIdentity: () => undefined }),
        })
      : new HttpAgent(common);
  }

  get url(): string {
    return `${this.endpoint.https ? "https" : "http"}://${this.endpoint.host}:${String(this.endpoint.port)}${this.endpoint.path ?? "/wsman"}`;
  }

  /** Abort requests in flight (a long Receive) without closing the client. */
  abortInflight(): void {
    for (const req of [...this.inflight])
      req.destroy(new WinrmTransportError("timeout", "aborted"));
    this.inflight.clear();
    this.session = null;
    this.authedSocket = null;
  }

  close(): void {
    this.closed = true;
    this.abortInflight();
    this.agent.destroy();
  }

  private raw(
    headers: Record<string, string>,
    body: Buffer,
    timeoutMs: number,
  ): Promise<RawResponse> {
    if (this.closed)
      return Promise.reject(
        new WinrmTransportError("connect_failed", "The WinRM client is closed."),
      );
    const make = this.endpoint.https ? httpsRequest : httpRequest;
    return new Promise((resolve, reject) => {
      const req = make({
        host: this.endpoint.host,
        port: this.endpoint.port,
        path: this.endpoint.path ?? "/wsman",
        method: "POST",
        agent: this.agent,
        headers: {
          ...headers,
          "content-length": String(body.length),
          connection: "Keep-Alive",
          "user-agent": "PitikaConsole WinRM",
        },
      });
      this.inflight.add(req);
      let socket: Socket | null = null;
      req.on("socket", (s: Socket) => {
        socket = s;
      });
      const timer = setTimeout(() => {
        req.destroy(
          new WinrmTransportError("timeout", "The Windows machine did not answer in time."),
        );
      }, timeoutMs);
      const max = this.endpoint.maxResponseBytes ?? DEFAULT_MAX_RESPONSE;
      req.on("response", (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > max) {
            req.destroy(
              new WinrmTransportError("protocol_error", "The reply from WinRM was too large."),
            );
            return;
          }
          chunks.push(chunk);
        });
        response.on("end", () => {
          clearTimeout(timer);
          this.inflight.delete(req);
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks),
            socket: socket ?? response.socket,
          });
        });
        response.on("error", (error) => {
          clearTimeout(timer);
          this.inflight.delete(req);
          reject(error);
        });
      });
      req.on("error", (error) => {
        clearTimeout(timer);
        this.inflight.delete(req);
        reject(mapNetworkError(error));
      });
      req.end(body);
    });
  }

  private async handshake(
    firstBody: Buffer | null,
    timeoutMs: number,
  ): Promise<RawResponse | null> {
    this.session = null;
    this.authedSocket = null;
    const negotiate = negotiateMessage();
    const first = await this.raw(
      {
        authorization: `Negotiate ${negotiate.toString("base64")}`,
        "content-type": SOAP_CONTENT_TYPE,
      },
      Buffer.alloc(0),
      timeoutMs,
    );
    const token = first.status === 401 ? negotiateToken(first.headers["www-authenticate"]) : null;
    if (token === null) {
      if (first.status === 401 && !offers(first.headers["www-authenticate"], "Negotiate")) {
        throw new WinrmTransportError(
          "auth_failed",
          "The WinRM listener does not accept NTLM (Negotiate). Turn on Negotiate authentication in the WinRM service, or use Basic over HTTPS.",
          401,
        );
      }
      throw new WinrmTransportError(
        first.status === 401 ? "auth_failed" : "protocol_error",
        `WinRM answered HTTP ${String(first.status)} to the sign-in request.`,
        first.status,
      );
    }
    let challenge;
    try {
      challenge = parseChallenge(token);
    } catch (error) {
      throw new WinrmTransportError("protocol_error", (error as Error).message);
    }
    let channelBinding: Buffer | undefined;
    if (this.endpoint.https) {
      const socket: unknown = first.socket;
      if (socket instanceof TLSSocket) {
        const peer = socket.getPeerCertificate(false);
        // An empty object comes back when there is no certificate.
        const raw = (peer as { raw?: Buffer }).raw;
        if (raw !== undefined) channelBinding = channelBindingHash(certificateBindingHash(raw));
      }
    }
    let result;
    try {
      result = authenticateMessage({
        credentials: { username: this.endpoint.username, password: this.endpoint.password },
        negotiate,
        challenge,
        channelBinding,
        targetName: `HTTP/${this.endpoint.host}`,
      });
    } catch (error) {
      if (error instanceof NtlmError)
        throw new WinrmTransportError("protocol_error", error.message);
      throw error;
    }
    if (!this.endpoint.https && !result.session.canSeal) {
      throw new WinrmTransportError(
        "protocol_error",
        "The server would not agree to NTLM message encryption, so plain HTTP was refused. Use HTTPS (5986).",
      );
    }
    const body = firstBody ?? Buffer.alloc(0);
    const second = await this.raw(
      {
        authorization: `Negotiate ${result.message.toString("base64")}`,
        "content-type": SOAP_CONTENT_TYPE,
      },
      body,
      timeoutMs,
    );
    if (second.socket !== first.socket) {
      throw new WinrmTransportError(
        "protocol_error",
        "The WinRM connection was closed in the middle of the NTLM sign-in.",
      );
    }
    if (second.status === 401) {
      throw new WinrmTransportError(
        "auth_failed",
        "Windows refused the user name or password (NTLM). For a local account other than the built-in Administrator, see docs/WINRM.md (LocalAccountTokenFilterPolicy).",
        401,
      );
    }
    this.session = result.session;
    this.authedSocket = second.socket;
    second.socket.once("close", () => {
      if (this.authedSocket === second.socket) {
        this.authedSocket = null;
        this.session = null;
      }
    });
    return firstBody === null ? null : second;
  }

  /** POST one SOAP envelope; returns the (decrypted) reply text. */
  async post(xml: string, timeoutMs = this.endpoint.requestTimeoutMs): Promise<WinrmHttpResponse> {
    if (this.endpoint.auth === "basic") {
      const basic = Buffer.from(
        `${this.endpoint.username}:${this.endpoint.password}`,
        "utf8",
      ).toString("base64");
      const response = await this.raw(
        { authorization: `Basic ${basic}`, "content-type": SOAP_CONTENT_TYPE },
        Buffer.from(xml, "utf8"),
        timeoutMs,
      );
      if (response.status === 401) {
        throw new WinrmTransportError(
          "auth_failed",
          offers(response.headers["www-authenticate"], "Basic")
            ? "Windows refused the user name or password (Basic). Basic works only with local accounts."
            : 'Basic authentication is turned off on this WinRM listener (winrm set winrm/config/service/auth @{Basic="true"}), or use NTLM.',
          401,
        );
      }
      return { status: response.status, body: response.body.toString("utf8") };
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const live =
        this.authedSocket !== null && !this.authedSocket.destroyed && this.session !== null;
      if (!live) {
        if (this.endpoint.https) {
          // Over TLS the request rides along with the final sign-in message.
          const answered = await this.handshake(Buffer.from(xml, "utf8"), timeoutMs);
          if (answered !== null)
            return { status: answered.status, body: answered.body.toString("utf8") };
        } else {
          await this.handshake(null, timeoutMs);
        }
      }
      const session = this.session;
      if (session === null)
        throw new WinrmTransportError("auth_failed", "NTLM sign-in did not complete.");
      const response = this.endpoint.https
        ? await this.raw({ "content-type": SOAP_CONTENT_TYPE }, Buffer.from(xml, "utf8"), timeoutMs)
        : await this.raw(
            { "content-type": ENCRYPTED_CONTENT_TYPE },
            encryptBody(session, xml),
            timeoutMs,
          );
      if (response.status === 401 && attempt === 0) {
        // The connection was replaced under us: sign in again and resend once.
        this.session = null;
        this.authedSocket = null;
        continue;
      }
      if (response.status === 401) {
        throw new WinrmTransportError(
          "auth_failed",
          "WinRM asked to sign in again and refused.",
          401,
        );
      }
      const type = response.headers["content-type"] ?? "";
      if (!this.endpoint.https && /multipart\/encrypted/i.test(type)) {
        try {
          const plain = decryptBody((sealed, sig) => session.unwrap(sealed, sig), response.body);
          return { status: response.status, body: plain.toString("utf8") };
        } catch (error) {
          if (error instanceof WinrmTransportError) throw error;
          throw new WinrmTransportError("protocol_error", (error as Error).message);
        }
      }
      if (!this.endpoint.https && response.body.length > 0 && response.status < 400) {
        throw new WinrmTransportError(
          "protocol_error",
          "WinRM replied without encryption over plain HTTP.",
        );
      }
      return { status: response.status, body: response.body.toString("utf8") };
    }
    throw new WinrmTransportError("auth_failed", "WinRM kept asking to sign in again.", 401);
  }
}

export function mapNetworkError(error: unknown): Error {
  if (error instanceof WinrmTransportError) return error;
  const code = (error as NodeJS.ErrnoException).code ?? "";
  const message = (error as Error).message || code;
  if (/ECONNREFUSED/.test(code)) {
    return new WinrmTransportError(
      "connect_failed",
      "Connection refused: is WinRM listening on that port, and does the firewall allow it?",
    );
  }
  if (/EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET|EPIPE/.test(code)) {
    return new WinrmTransportError(
      "connect_failed",
      `Could not reach the Windows machine (${code}).`,
    );
  }
  if (/CERT|SELF_SIGNED|UNABLE_TO|ERR_TLS|SSL|certificate|altnames/i.test(`${code} ${message}`)) {
    return new WinrmTransportError(
      "tls_failed",
      `The HTTPS certificate was not accepted (${message.slice(0, 160)}). Paste the listener's certificate as the CA, or tick "Ignore certificate errors".`,
    );
  }
  return new WinrmTransportError(
    "connect_failed",
    `WinRM connection failed: ${message.slice(0, 200)}`,
  );
}
