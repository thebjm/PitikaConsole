import { randomBytes } from "node:crypto";
import net from "node:net";
import tls from "node:tls";

// A deliberately small SMTP client (RFC 5321) for PitikaConsole's own notification e-mails:
// one message to one recipient per connection. Supports SMTPS (implicit TLS, port 465),
// STARTTLS (587/25), plain text (lab only), and AUTH PLAIN / AUTH LOGIN. Written by hand instead
// of adding a mail library: the server only ever sends short text e-mails it composes itself.

export type SmtpSecurity = "tls" | "starttls" | "none";

export interface SmtpSettings {
  host: string;
  port: number;
  security: SmtpSecurity;
  verifyCertificate: boolean;
  username: string;
  password: string | null;
  timeoutMs: number;
  /** Extra trusted CA (PEM), e.g. a test server's self-signed certificate. */
  ca?: string;
}

export interface SmtpMessage {
  from: string;
  fromName: string;
  to: string;
  subject: string;
  text: string;
}

export class SmtpError extends Error {
  override readonly name = "SmtpError";
  constructor(
    message: string,
    readonly stage: string,
    readonly code: number | null = null,
  ) {
    super(message);
  }
}

interface Reply {
  code: number;
  lines: string[];
}

const ADDRESS = /^[^\s@<>()[\],;:"\\]+@[^\s@<>()[\],;:"\\]+$/;

/** No CR/LF (header injection) and nothing outside printable text. */
function headerSafe(value: string): string {
  return value.replace(/[\r\n\t\0]+/g, " ").trim();
}

/** RFC 2047 encoded-word for non-ASCII header text. */
function encodeHeader(value: string): string {
  const safe = headerSafe(value);
  if (/^[\x20-\x7e]*$/.test(safe)) return safe;
  return `=?UTF-8?B?${Buffer.from(safe, "utf8").toString("base64")}?=`;
}

function wrapBase64(value: string): string {
  return (value.match(/.{1,76}/g) ?? []).join("\r\n");
}

/** The full message (headers + base64 body), CRLF line endings. */
export function buildMessage(message: SmtpMessage, now: Date = new Date()): string {
  const fromName = headerSafe(message.fromName).replace(/["\\]/g, "");
  const domain = message.from.split("@")[1] ?? "localhost";
  const headers = [
    `From: ${fromName === "" ? "" : `"${encodeHeader(fromName)}" `}<${message.from}>`,
    `To: <${message.to}>`,
    `Subject: ${encodeHeader(message.subject)}`,
    `Date: ${now.toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: <${randomBytes(12).toString("hex")}@${domain}>`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "Auto-Submitted: auto-generated",
  ];
  const body = wrapBase64(
    Buffer.from(message.text.replace(/\r?\n/g, "\r\n"), "utf8").toString("base64"),
  );
  return `${headers.join("\r\n")}\r\n\r\n${body}\r\n`;
}

/** Dot-stuffing (RFC 5321 4.5.2): a line starting with "." gets another one. */
export function dotStuff(data: string): string {
  return data.replace(/(^|\r\n)\./g, "$1..");
}

class Connection {
  private buffer = "";
  private waiting: ((reply: Reply | Error) => void) | null = null;
  private pending: Reply[] = [];
  private current: string[] = [];
  private failure: Error | null = null;

  constructor(
    private socket: net.Socket | tls.TLSSocket,
    private readonly timeoutMs: number,
  ) {
    this.attach(socket);
  }

  private attach(socket: net.Socket | tls.TLSSocket): void {
    socket.setEncoding("utf8");
    socket.setTimeout(this.timeoutMs);
    socket.on("data", (chunk: string) => {
      this.onData(chunk);
    });
    socket.on("timeout", () => {
      this.fail(new SmtpError("The mail server stopped answering (timeout)", "timeout"));
      socket.destroy();
    });
    socket.on("error", (error: Error) => {
      this.fail(error);
    });
    socket.on("close", () => {
      this.fail(new SmtpError("The mail server closed the connection", "closed"));
    });
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    if (this.buffer.length > 64 * 1024) {
      this.fail(new SmtpError("The mail server sent an oversized reply", "protocol"));
      this.socket.destroy();
      return;
    }
    let index: number;
    while ((index = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, index).replace(/\r$/, "");
      this.buffer = this.buffer.slice(index + 1);
      const match = /^(\d{3})([ -])(.*)$/.exec(line);
      if (match === null) {
        this.fail(
          new SmtpError(`Unexpected reply from the mail server: ${line.slice(0, 80)}`, "protocol"),
        );
        this.socket.destroy();
        return;
      }
      this.current.push(match[3] ?? "");
      if (match[2] === " ") {
        this.deliver({ code: Number(match[1]), lines: this.current });
        this.current = [];
      }
    }
  }

  private deliver(reply: Reply): void {
    const waiter = this.waiting;
    if (waiter !== null) {
      this.waiting = null;
      waiter(reply);
    } else {
      this.pending.push(reply);
    }
  }

  private fail(error: Error): void {
    if (this.failure !== null) return;
    this.failure = error;
    const waiter = this.waiting;
    this.waiting = null;
    waiter?.(error);
  }

  read(): Promise<Reply> {
    const next = this.pending.shift();
    if (next !== undefined) return Promise.resolve(next);
    if (this.failure !== null) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      this.waiting = (result) => {
        if (result instanceof Error) reject(result);
        else resolve(result);
      };
    });
  }

  write(line: string): void {
    this.socket.write(line);
  }

  /** Send a command and require one of the expected reply codes. */
  async command(line: string, expect: number[], stage: string): Promise<Reply> {
    this.write(`${line}\r\n`);
    const reply = await this.read();
    if (!expect.includes(reply.code)) {
      throw new SmtpError(
        `${stage}: the mail server answered ${String(reply.code)} ${reply.lines.join(" ").slice(0, 200)}`,
        stage,
        reply.code,
      );
    }
    return reply;
  }

  /** Swap the plain socket for TLS (STARTTLS). Replies already buffered must not exist. */
  async upgrade(options: tls.ConnectionOptions): Promise<void> {
    const plain = this.socket;
    plain.removeAllListeners("data");
    plain.removeAllListeners("timeout");
    plain.removeAllListeners("error");
    plain.removeAllListeners("close");
    const secure = await new Promise<tls.TLSSocket>((resolve, reject) => {
      const socket = tls.connect({ ...options, socket: plain }, () => {
        resolve(socket);
      });
      socket.once("error", reject);
    });
    this.socket = secure;
    this.buffer = "";
    this.attach(secure);
  }

  close(): void {
    this.socket.end();
    this.socket.destroy();
  }
}

function capabilities(reply: Reply): Map<string, string> {
  const caps = new Map<string, string>();
  for (const line of reply.lines.slice(1)) {
    const [name, ...rest] = line.trim().split(/\s+/);
    if (name !== undefined && name !== "")
      caps.set(name.toUpperCase(), rest.join(" ").toUpperCase());
  }
  return caps;
}

function connect(settings: SmtpSettings): Promise<net.Socket | tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => {
      reject(
        new SmtpError(
          `Could not connect to ${settings.host}:${String(settings.port)}: ${error.message}`,
          "connect",
        ),
      );
    };
    const timer = setTimeout(() => {
      socket.destroy();
      reject(
        new SmtpError(
          `Could not connect to ${settings.host}:${String(settings.port)} (timeout)`,
          "connect",
        ),
      );
    }, settings.timeoutMs);
    const done = (): void => {
      clearTimeout(timer);
      socket.off("error", onError);
      resolve(socket);
    };
    const socket =
      settings.security === "tls"
        ? tls.connect(
            {
              host: settings.host,
              port: settings.port,
              servername: net.isIP(settings.host) === 0 ? settings.host : undefined,
              rejectUnauthorized: settings.verifyCertificate,
              minVersion: "TLSv1.2",
              ...(settings.ca === undefined ? {} : { ca: settings.ca }),
            },
            done,
          )
        : net.connect({ host: settings.host, port: settings.port }, done);
    socket.once("error", (error: Error) => {
      clearTimeout(timer);
      onError(error);
    });
  });
}

/** Send one e-mail. Throws SmtpError (or a socket error) with a message safe to show admins. */
export async function sendMail(settings: SmtpSettings, message: SmtpMessage): Promise<void> {
  if (!ADDRESS.test(message.from) || !ADDRESS.test(message.to)) {
    throw new SmtpError("Invalid e-mail address", "address");
  }
  const socket = await connect(settings);
  const connection = new Connection(socket, settings.timeoutMs);
  const clientName = "pitikaconsole.local";
  try {
    const greeting = await connection.read();
    if (greeting.code !== 220) {
      throw new SmtpError(
        `The mail server refused the connection (${String(greeting.code)})`,
        "greeting",
        greeting.code,
      );
    }
    let ehlo = await connection.command(`EHLO ${clientName}`, [250], "EHLO");
    let caps = capabilities(ehlo);
    if (settings.security === "starttls") {
      if (!caps.has("STARTTLS")) {
        throw new SmtpError(
          "The mail server does not offer STARTTLS. Use SMTPS (port 465) or check the port.",
          "starttls",
        );
      }
      await connection.command("STARTTLS", [220], "STARTTLS");
      await connection.upgrade({
        servername: net.isIP(settings.host) === 0 ? settings.host : undefined,
        rejectUnauthorized: settings.verifyCertificate,
        minVersion: "TLSv1.2",
        ...(settings.ca === undefined ? {} : { ca: settings.ca }),
      });
      ehlo = await connection.command(`EHLO ${clientName}`, [250], "EHLO");
      caps = capabilities(ehlo);
    }
    if (settings.username !== "") {
      const password = settings.password ?? "";
      const methods = (caps.get("AUTH") ?? "").split(/\s+/);
      if (methods.includes("PLAIN")) {
        const token = Buffer.from(`\0${settings.username}\0${password}`, "utf8").toString("base64");
        await connection.command(`AUTH PLAIN ${token}`, [235], "Sign-in");
      } else if (methods.includes("LOGIN")) {
        await connection.command("AUTH LOGIN", [334], "Sign-in");
        await connection.command(
          Buffer.from(settings.username, "utf8").toString("base64"),
          [334],
          "Sign-in",
        );
        await connection.command(
          Buffer.from(password, "utf8").toString("base64"),
          [235],
          "Sign-in",
        );
      } else {
        throw new SmtpError(
          "The mail server does not offer AUTH PLAIN or LOGIN on this connection (try STARTTLS or SMTPS)",
          "auth",
        );
      }
    }
    await connection.command(`MAIL FROM:<${message.from}>`, [250], "Sender");
    await connection.command(`RCPT TO:<${message.to}>`, [250, 251], "Recipient");
    await connection.command("DATA", [354], "Message");
    connection.write(`${dotStuff(buildMessage(message))}.\r\n`);
    const accepted = await connection.read();
    if (accepted.code !== 250) {
      throw new SmtpError(
        `Message: the mail server answered ${String(accepted.code)} ${accepted.lines.join(" ").slice(0, 200)}`,
        "data",
        accepted.code,
      );
    }
    connection.write("QUIT\r\n");
  } finally {
    connection.close();
  }
}
