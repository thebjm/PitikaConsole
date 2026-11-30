// TEST-ONLY: an in-process WinRM (WS-Management) server. It speaks just enough of the protocol
// for PitikaConsole's client: NTLMv2 sign-in (checked against a known password, MIC included),
// Basic, NTLM-sealed bodies on plain HTTP, and the WinRS Create/Command/Receive/Signal/Delete
// operations. Commands are answered by a handler the test supplies. It is not Windows.
import { randomBytes, randomUUID } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { Socket } from "node:net";
import { hmacMd5 } from "../winrm/crypto.js";
import { decryptBody } from "../winrm/http.js";
import {
  AV,
  NtlmServerSession,
  encodeAvPairs,
  fileTime,
  verifyAuthenticate,
} from "../winrm/ntlm.js";
import { generateSelfSigned } from "../tls/x509.js";

export interface FakeCommandReply {
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  /** Keep the command running: `stdout` first (if set), then one "line N" per Receive. */
  endless?: boolean;
}

export interface FakeWinrmOptions {
  https: boolean;
  auth: "ntlm" | "basic";
  username: string;
  password: string;
  /** Receives the decoded PowerShell script (or the raw command line). */
  onCommand: (script: string, commandLine: string) => FakeCommandReply;
  /** Fail sealed replies' signatures on purpose. */
  corruptReplies?: boolean;
  /** Pretend the listener only offers Basic. */
  basicOnly?: boolean;
}

export interface FakeWinrm {
  port: number;
  certPem: string;
  commands: string[];
  scripts: string[];
  /** Shells created and not yet deleted. */
  openShells: Set<string>;
  signals: number;
  authentications: { user: string; domain: string; channelBinding: boolean }[];
  plaintextRejected: number;
  close: () => Promise<void>;
}

interface ConnState {
  negotiate: Buffer | null;
  challenge: Buffer | null;
  serverChallenge: Buffer | null;
  session: NtlmServerSession | null;
  authed: boolean;
}

const BOUNDARY = "Encrypted Boundary";

function decodeScript(commandLine: string): string {
  const match = /-EncodedCommand\s+([A-Za-z0-9+/=]+)/.exec(commandLine);
  return match?.[1] === undefined
    ? commandLine
    : Buffer.from(match[1], "base64").toString("utf16le");
}

function challengeMessage(serverChallenge: Buffer): Buffer {
  const info = encodeAvPairs([
    { id: AV.NB_DOMAIN, value: Buffer.from("WINPC", "utf16le") },
    { id: AV.NB_COMPUTER, value: Buffer.from("WINPC", "utf16le") },
    { id: AV.DNS_DOMAIN, value: Buffer.from("winpc", "utf16le") },
    { id: AV.DNS_COMPUTER, value: Buffer.from("winpc", "utf16le") },
    { id: AV.TIMESTAMP, value: fileTime(Date.now()) },
  ]);
  const name = Buffer.from("WINPC", "utf16le");
  const out = Buffer.alloc(56 + name.length + info.length);
  Buffer.from("NTLMSSP\0", "latin1").copy(out, 0);
  out.writeUInt32LE(2, 8);
  out.writeUInt16LE(name.length, 12);
  out.writeUInt16LE(name.length, 14);
  out.writeUInt32LE(56, 16);
  out.writeUInt32LE(0xe2898235, 20);
  serverChallenge.copy(out, 24);
  out.writeUInt16LE(info.length, 40);
  out.writeUInt16LE(info.length, 42);
  out.writeUInt32LE(56 + name.length, 44);
  name.copy(out, 56);
  info.copy(out, 56 + name.length);
  return out;
}

function soapReply(action: string, inner: string): string {
  return (
    `<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope" xmlns:a="http://schemas.xmlsoap.org/ws/2004/08/addressing" ` +
    `xmlns:w="http://schemas.dmtf.org/wbem/wsman/1/wsman.xsd" xmlns:rsp="http://schemas.microsoft.com/wbem/wsman/1/windows/shell">` +
    `<s:Header><a:Action>${action}</a:Action><a:MessageID>uuid:${randomUUID()}</a:MessageID></s:Header>` +
    `<s:Body>${inner}</s:Body></s:Envelope>`
  );
}

function fault(code: string, message: string): string {
  return soapReply(
    "http://schemas.dmtf.org/wbem/wsman/1/wsman/fault",
    `<s:Fault><s:Code><s:Value>s:Receiver</s:Value><s:Subcode><s:Value>w:TimedOut</s:Value></s:Subcode></s:Code>` +
      `<s:Reason><s:Text xml:lang="en-US">${message}</s:Text></s:Reason><s:Detail>` +
      `<f:WSManFault xmlns:f="http://schemas.microsoft.com/wbem/wsman/1/wsmanfault" Code="${code}" Machine="winpc"><f:Message>${message}</f:Message></f:WSManFault>` +
      `</s:Detail></s:Fault>`,
  );
}

export async function startFakeWinrm(options: FakeWinrmOptions): Promise<FakeWinrm> {
  const { certPem, keyPem } = generateSelfSigned({ names: ["localhost", "127.0.0.1"] });
  const states = new WeakMap<Socket, ConnState>();
  const sockets = new Set<Socket>();
  const commands = new Map<string, { reply: FakeCommandReply; sent: boolean; lines: number }>();
  const result: FakeWinrm = {
    port: 0,
    certPem,
    commands: [],
    scripts: [],
    openShells: new Set(),
    signals: 0,
    authentications: [],
    plaintextRejected: 0,
    close: () => Promise.resolve(),
  };

  const stateOf = (socket: Socket): ConnState => {
    let state = states.get(socket);
    if (state === undefined) {
      state = {
        negotiate: null,
        challenge: null,
        serverChallenge: null,
        session: null,
        authed: false,
      };
      states.set(socket, state);
    }
    return state;
  };

  const handleSoap = (xml: string): { status: number; body: string } => {
    const action = /<(?:\w+:)?Action\b[^>]*>([^<]+)</.exec(xml)?.[1] ?? "";
    const shellId = /<(?:\w+:)?Selector Name="ShellId">([^<]+)</.exec(xml)?.[1] ?? "";
    if (action.endsWith("/transfer/Create")) {
      const id = randomUUID().toUpperCase();
      result.openShells.add(id);
      return {
        status: 200,
        body: soapReply(
          "http://schemas.xmlsoap.org/ws/2004/09/transfer/CreateResponse",
          `<x:ResourceCreated xmlns:x="http://schemas.xmlsoap.org/ws/2004/09/transfer"><a:ReferenceParameters><w:SelectorSet><w:Selector Name="ShellId">${id}</w:Selector></w:SelectorSet></a:ReferenceParameters></x:ResourceCreated>` +
            `<rsp:Shell><rsp:ShellId>${id}</rsp:ShellId></rsp:Shell>`,
        ),
      };
    }
    if (!result.openShells.has(shellId)) {
      return {
        status: 500,
        body: fault(
          "2150858843",
          "The request for the Windows Remote Shell with ShellId failed because the shell was not found on the server.",
        ),
      };
    }
    if (action.endsWith("/shell/Command")) {
      const line = (/<(?:\w+:)?Command>([^<]*)</.exec(xml)?.[1] ?? "").replace(/&amp;/g, "&");
      const script = decodeScript(line);
      result.commands.push(line);
      result.scripts.push(script);
      const id = randomUUID().toUpperCase();
      commands.set(id, { reply: options.onCommand(script, line), sent: false, lines: 0 });
      return {
        status: 200,
        body: soapReply(
          "http://schemas.microsoft.com/wbem/wsman/1/windows/shell/CommandResponse",
          `<rsp:CommandResponse><rsp:CommandId>${id}</rsp:CommandId></rsp:CommandResponse>`,
        ),
      };
    }
    if (action.endsWith("/shell/Receive")) {
      const id = /CommandId="([^"]+)"/.exec(xml)?.[1] ?? "";
      const command = commands.get(id);
      if (command === undefined)
        return { status: 500, body: fault("2150858843", "unknown command") };
      const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");
      if (command.reply.endless === true) {
        command.lines += 1;
        if (command.lines % 3 === 0)
          return {
            status: 500,
            body: fault(
              "2150858793",
              "The WS-Management service cannot complete the operation within the time specified in OperationTimeout.",
            ),
          };
        return {
          status: 200,
          body: soapReply(
            "http://schemas.microsoft.com/wbem/wsman/1/windows/shell/ReceiveResponse",
            `<rsp:ReceiveResponse><rsp:Stream Name="stdout" CommandId="${id}">${b64(command.lines === 1 && command.reply.stdout !== undefined ? command.reply.stdout : `line ${String(command.lines)}\n`)}</rsp:Stream>` +
              `<rsp:CommandState CommandId="${id}" State="http://schemas.microsoft.com/wbem/wsman/1/windows/shell/CommandState/Running"/></rsp:ReceiveResponse>`,
          ),
        };
      }
      // First Receive: output; second: done with the exit code (like Windows often does).
      if (!command.sent) {
        command.sent = true;
        const stdout = command.reply.stdout ?? "";
        const stderr = command.reply.stderr ?? "";
        return {
          status: 200,
          body: soapReply(
            "http://schemas.microsoft.com/wbem/wsman/1/windows/shell/ReceiveResponse",
            `<rsp:ReceiveResponse>` +
              (stdout === ""
                ? ""
                : `<rsp:Stream Name="stdout" CommandId="${id}">${b64(stdout)}</rsp:Stream>`) +
              (stderr === ""
                ? ""
                : `<rsp:Stream Name="stderr" CommandId="${id}">${b64(stderr)}</rsp:Stream>`) +
              `<rsp:Stream Name="stdout" CommandId="${id}" End="true"></rsp:Stream>` +
              `<rsp:CommandState CommandId="${id}" State="http://schemas.microsoft.com/wbem/wsman/1/windows/shell/CommandState/Running"/></rsp:ReceiveResponse>`,
          ),
        };
      }
      return {
        status: 200,
        body: soapReply(
          "http://schemas.microsoft.com/wbem/wsman/1/windows/shell/ReceiveResponse",
          `<rsp:ReceiveResponse><rsp:CommandState CommandId="${id}" State="http://schemas.microsoft.com/wbem/wsman/1/windows/shell/CommandState/Done"><rsp:ExitCode>${String(command.reply.exitCode ?? 0)}</rsp:ExitCode></rsp:CommandState></rsp:ReceiveResponse>`,
        ),
      };
    }
    if (action.endsWith("/shell/Signal")) {
      result.signals += 1;
      return {
        status: 200,
        body: soapReply(
          "http://schemas.microsoft.com/wbem/wsman/1/windows/shell/SignalResponse",
          "<rsp:SignalResponse/>",
        ),
      };
    }
    if (action.endsWith("/transfer/Delete")) {
      result.openShells.delete(shellId);
      return {
        status: 200,
        body: soapReply("http://schemas.xmlsoap.org/ws/2004/09/transfer/DeleteResponse", ""),
      };
    }
    return { status: 500, body: fault("2150858817", `unsupported action ${action}`) };
  };

  const send = (res: ServerResponse, state: ConnState, status: number, xml: string) => {
    if (!options.https && state.session !== null) {
      const plain = Buffer.from(xml, "utf8");
      const wrapped = state.session.wrapToClient(plain);
      if (options.corruptReplies === true) wrapped.sealed[0] = (wrapped.sealed[0] ?? 0) ^ 0xff;
      const length = Buffer.alloc(4);
      length.writeUInt32LE(wrapped.signature.length, 0);
      const body = Buffer.concat([
        Buffer.from(
          `--${BOUNDARY}\r\n\tContent-Type: application/HTTP-SPNEGO-session-encrypted\r\n\tOriginalContent: type=application/soap+xml;charset=UTF-8;Length=${String(plain.length)}\r\n--${BOUNDARY}\r\n\tContent-Type: application/octet-stream\r\n`,
          "latin1",
        ),
        length,
        wrapped.signature,
        wrapped.sealed,
        Buffer.from(`--${BOUNDARY}--\r\n`, "latin1"),
      ]);
      res.writeHead(status, {
        "content-type": `multipart/encrypted;protocol="application/HTTP-SPNEGO-session-encrypted";boundary="${BOUNDARY}"`,
        "content-length": String(body.length),
      });
      res.end(body);
      return;
    }
    const body = Buffer.from(xml, "utf8");
    res.writeHead(status, {
      "content-type": "application/soap+xml;charset=UTF-8",
      "content-length": String(body.length),
    });
    res.end(body);
  };

  const handler = (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const socket = req.socket;
      const state = stateOf(socket);
      const auth = req.headers.authorization ?? "";
      const unauthorized = (header: string) => {
        res.writeHead(401, { "www-authenticate": header, "content-length": "0" });
        res.end();
      };
      if (options.auth === "basic" || options.basicOnly === true) {
        const expected = `Basic ${Buffer.from(`${options.username}:${options.password}`).toString("base64")}`;
        if (auth !== expected) {
          unauthorized('Basic realm="WSMAN"');
          return;
        }
        result.authentications.push({ user: options.username, domain: "", channelBinding: false });
        const reply = handleSoap(body.toString("utf8"));
        send(res, state, reply.status, reply.body);
        return;
      }
      const token = /^Negotiate\s+(\S+)$/i.exec(auth)?.[1];
      if (token !== undefined) {
        const message = Buffer.from(token, "base64");
        const type = message.length >= 12 ? message.readUInt32LE(8) : 0;
        if (type === 1) {
          state.negotiate = message;
          state.serverChallenge = randomBytes(8);
          state.challenge = challengeMessage(state.serverChallenge);
          state.authed = false;
          state.session = null;
          unauthorized(`Negotiate ${state.challenge.toString("base64")}`);
          return;
        }
        if (
          type === 3 &&
          state.serverChallenge !== null &&
          state.negotiate !== null &&
          state.challenge !== null
        ) {
          try {
            const verified = verifyAuthenticate(message, state.serverChallenge, options.password);
            const expectedUser = options.username.includes("\\")
              ? options.username.split("\\")[1]
              : options.username;
            if (verified.user.toLowerCase() !== (expectedUser ?? "").toLowerCase())
              throw new Error("user");
            const zeroed = Buffer.from(message);
            const mic = Buffer.from(zeroed.subarray(72, 88));
            zeroed.fill(0, 72, 88);
            const expectedMic = hmacMd5(
              verified.exportedSessionKey,
              state.negotiate,
              state.challenge,
              zeroed,
            );
            if (!expectedMic.equals(mic)) throw new Error("mic");
            const cbt = verified.targetInfo.find((p) => p.id === AV.CHANNEL_BINDINGS)?.value;
            result.authentications.push({
              user: verified.user,
              domain: verified.domain,
              channelBinding: cbt !== undefined && !cbt.equals(Buffer.alloc(16)),
            });
            state.authed = true;
            state.session = options.https
              ? null
              : new NtlmServerSession(verified.exportedSessionKey, verified.flags);
          } catch {
            unauthorized("Negotiate");
            return;
          }
          if (body.length === 0) {
            res.writeHead(200, { "content-length": "0" });
            res.end();
            return;
          }
        } else {
          unauthorized("Negotiate");
          return;
        }
      }
      if (!state.authed) {
        unauthorized("Negotiate");
        return;
      }
      let xml: string;
      if (!options.https) {
        if (
          !/multipart\/encrypted/i.test(req.headers["content-type"] ?? "") ||
          state.session === null
        ) {
          result.plaintextRejected += 1;
          res.writeHead(400, { "content-length": "0" });
          res.end();
          return;
        }
        const session = state.session;
        xml = decryptBody((sealed, sig) => session.unwrapFromClient(sealed, sig), body).toString(
          "utf8",
        );
      } else {
        xml = body.toString("utf8");
      }
      const reply = handleSoap(xml);
      send(res, state, reply.status, reply.body);
    });
  };

  const server = options.https
    ? createHttpsServer({ cert: certPem, key: keyPem }, handler)
    : createHttpServer(handler);
  server.keepAliveTimeout = 30_000;
  server.on("connection", (socket: Socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  server.on("secureConnection", (socket: Socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  result.port = typeof address === "object" && address !== null ? address.port : 0;
  result.close = () =>
    new Promise<void>((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => {
        resolve();
      });
    });
  return result;
}
