// An in-process SMTP server for tests: SMTPS, STARTTLS or plain, AUTH PLAIN/LOGIN, one or more
// messages per test. Not a real mail server; it only checks what PitikaConsole's client sends.
import net from "node:net";
import tls from "node:tls";
import { generateSelfSigned } from "../tls/x509.js";

export interface ReceivedMail {
  from: string;
  to: string;
  data: string;
  /** Decoded text body (base64 part). */
  text: string;
  username: string | null;
  secure: boolean;
}

export interface FakeSmtpOptions {
  mode: "tls" | "starttls" | "none";
  username?: string;
  password?: string;
  /** Only offer this AUTH method. */
  authMethods?: ("PLAIN" | "LOGIN")[];
}

export interface FakeSmtp {
  port: number;
  /** PEM of the self-signed certificate (trust it with the client's `ca` option). */
  certPem: string;
  messages: ReceivedMail[];
  close: () => Promise<void>;
}

export async function startFakeSmtp(options: FakeSmtpOptions): Promise<FakeSmtp> {
  const { certPem, keyPem } = generateSelfSigned({ names: ["localhost", "127.0.0.1"] });
  const messages: ReceivedMail[] = [];
  const sockets = new Set<net.Socket>();
  const methods = options.authMethods ?? ["PLAIN", "LOGIN"];

  const handle = (initial: net.Socket | tls.TLSSocket, initiallySecure: boolean): void => {
    let socket = initial;
    let secure = initiallySecure;
    let buffer = "";
    let state: "cmd" | "data" | "login-user" | "login-pass" = "cmd";
    let from = "";
    let to = "";
    let data = "";
    let user: string | null = null;
    let loginUser = "";
    const send = (line: string): void => {
      socket.write(`${line}\r\n`);
    };
    const checkAuth = (username: string, password: string): void => {
      if (username === options.username && password === options.password) {
        user = username;
        send("235 2.7.0 Authentication successful");
      } else {
        send("535 5.7.8 Authentication credentials invalid");
      }
    };
    const onLine = (line: string): void => {
      if (state === "data") {
        if (line === ".") {
          state = "cmd";
          const body = data.split("\r\n\r\n").slice(1).join("\r\n\r\n").replace(/\r\n/g, "");
          messages.push({
            from,
            to,
            data,
            text: Buffer.from(body, "base64").toString("utf8"),
            username: user,
            secure,
          });
          send("250 2.0.0 queued");
          return;
        }
        data += `${line.startsWith("..") ? line.slice(1) : line}\r\n`;
        return;
      }
      if (state === "login-user") {
        loginUser = Buffer.from(line, "base64").toString("utf8");
        state = "login-pass";
        send("334 UGFzc3dvcmQ6");
        return;
      }
      if (state === "login-pass") {
        state = "cmd";
        checkAuth(loginUser, Buffer.from(line, "base64").toString("utf8"));
        return;
      }
      const [verb = "", ...rest] = line.split(" ");
      const arg = rest.join(" ");
      switch (verb.toUpperCase()) {
        case "EHLO": {
          const lines = ["250-fake.smtp.test"];
          if (options.mode === "starttls" && !secure) lines.push("250-STARTTLS");
          if (options.username !== undefined) lines.push(`250-AUTH ${methods.join(" ")}`);
          lines.push("250 8BITMIME");
          socket.write(`${lines.join("\r\n")}\r\n`);
          return;
        }
        case "STARTTLS": {
          if (options.mode !== "starttls" || secure) {
            send("502 not here");
            return;
          }
          send("220 2.0.0 Ready to start TLS");
          const plain = socket;
          plain.removeAllListeners("data");
          const upgraded = new tls.TLSSocket(plain, {
            isServer: true,
            secureContext: tls.createSecureContext({ cert: certPem, key: keyPem }),
          });
          upgraded.setEncoding("utf8");
          upgraded.on("data", onData);
          upgraded.on("error", () => undefined);
          socket = upgraded;
          secure = true;
          buffer = "";
          return;
        }
        case "AUTH": {
          const [method = "", initialResponse] = arg.split(" ");
          if (method.toUpperCase() === "PLAIN" && methods.includes("PLAIN")) {
            const parts = Buffer.from(initialResponse ?? "", "base64")
              .toString("utf8")
              .split("\0");
            checkAuth(parts[1] ?? "", parts[2] ?? "");
          } else if (method.toUpperCase() === "LOGIN" && methods.includes("LOGIN")) {
            state = "login-user";
            send("334 VXNlcm5hbWU6");
          } else {
            send("504 5.5.4 Unrecognized authentication type");
          }
          return;
        }
        case "MAIL":
          if (options.username !== undefined && user === null) {
            send("530 5.7.0 Authentication required");
            return;
          }
          from = /<([^>]*)>/.exec(arg)?.[1] ?? "";
          send("250 2.1.0 OK");
          return;
        case "RCPT":
          to = /<([^>]*)>/.exec(arg)?.[1] ?? "";
          send("250 2.1.5 OK");
          return;
        case "DATA":
          state = "data";
          data = "";
          send("354 End data with <CR><LF>.<CR><LF>");
          return;
        case "QUIT":
          send("221 2.0.0 Bye");
          socket.end();
          return;
        default:
          send("500 5.5.2 Unknown command");
      }
    };
    const onData = (chunk: string): void => {
      buffer += chunk;
      let index: number;
      while ((index = buffer.indexOf("\r\n")) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        onLine(line);
      }
    };
    socket.setEncoding("utf8");
    socket.on("data", onData);
    socket.on("error", () => undefined);
    send("220 fake.smtp.test ESMTP ready");
  };

  const server =
    options.mode === "tls"
      ? tls.createServer({ cert: certPem, key: keyPem }, (socket) => {
          sockets.add(socket);
          handle(socket, true);
        })
      : net.createServer((socket) => {
          sockets.add(socket);
          handle(socket, false);
        });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return {
    port: address.port,
    certPem,
    messages,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => {
          resolve();
        });
      }),
  };
}
