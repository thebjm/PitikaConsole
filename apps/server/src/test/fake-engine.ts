// A stand-in for engine: a loopback TCP server that speaks the remote display protocol handshake
// (select → args → size/audio/video/image/timezone/name → connect → ready) and then records what
// the PitikaConsole server relays. Lives under src/test/ and is excluded from the production build.
import { createServer } from "node:net";
import type { AddressInfo, Server, Socket } from "node:net";
import { StringDecoder } from "node:string_decoder";
import { RemoteParser, encodeInstruction } from "../remote/protocol.js";
import type { RemoteInstruction } from "../remote/protocol.js";

/** Parameter names engine 1.6.0 lists in `args` (copied from its settings.c, trimmed to the
 * ones that matter for these tests plus a few PitikaConsole never sets). */
export const FAKE_ARGS: Record<string, string[]> = {
  rdp: [
    "hostname",
    "port",
    "timeout",
    "domain",
    "username",
    "password",
    "width",
    "height",
    "dpi",
    "initial-program",
    "color-depth",
    "disable-audio",
    "enable-drive",
    "drive-name",
    "drive-path",
    "create-drive-path",
    "console",
    "server-layout",
    "security",
    "ignore-cert",
    "client-name",
    "timezone",
    "recording-path",
    "recording-name",
    "create-recording-path",
    "recording-include-keys",
    "resize-method",
    "disable-copy",
    "disable-paste",
  ],
  vnc: [
    "hostname",
    "port",
    "read-only",
    "username",
    "password",
    "color-depth",
    "cursor",
    "recording-path",
    "recording-name",
    "create-recording-path",
    "disable-copy",
    "disable-paste",
  ],
  telnet: [
    "hostname",
    "port",
    "timeout",
    "username",
    "username-regex",
    "password",
    "password-regex",
    "font-size",
    "color-scheme",
    "typescript-path",
    "recording-path",
    "recording-name",
    "create-recording-path",
    "terminal-type",
    "scrollback",
    "disable-copy",
    "disable-paste",
  ],
};

export interface FakeEngineConnection {
  socket: Socket;
  protocol: string;
  /** Handshake instructions after select (size, audio, ..., connect). */
  handshake: RemoteInstruction[];
  /** Parameter values from connect, keyed by the names we sent in args. */
  params: Map<string, string>;
  /** Everything received after connect. */
  received: RemoteInstruction[];
  send(opcode: string, ...args: (string | number)[]): void;
  closed: boolean;
}

export interface FakeEngineOptions {
  version?: string;
  /** "error" answers select with an error; "hangup" closes right after select; "silent" never answers. */
  behaviour?: "normal" | "error" | "hangup" | "silent";
  /**
   * Behave like engine 1.6.0's RDP plugin after connect: draw frames on its own (a `sync` every
   * `frameMs`, optionally with `frameBytes` of image data) and acknowledge uploads like
   * rdp/upload.c: `file` → "OK (STREAM BEGIN)", each `blob` → "OK (DATA RECEIVED)",
   * `end` → "OK (STREAM END)". Clipboard streams get no acks, as in rdp/channels/cliprdr.c.
   */
  realistic?: boolean;
  frameMs?: number;
  /** Extra payload per frame (an unused image stream blob), to load the relay like a busy screen. */
  frameBytes?: number;
}

export interface FakeEngine {
  port: number;
  connections: FakeEngineConnection[];
  close(): Promise<void>;
  waitFor(predicate: () => boolean, what: string, timeoutMs?: number): Promise<void>;
}

export async function startFakeEngine(options: FakeEngineOptions = {}): Promise<FakeEngine> {
  const version = options.version ?? "VERSION_1_5_0";
  const behaviour = options.behaviour ?? "normal";
  const connections: FakeEngineConnection[] = [];
  const sockets = new Set<Socket>();

  const server: Server = createServer((socket) => {
    sockets.add(socket);
    const parser = new RemoteParser();
    const decoder = new StringDecoder("utf8");
    let phase: "select" | "handshake" | "connected" = "select";
    let argNames: string[] = [];
    const uploads = new Set<string>();
    const connection: FakeEngineConnection = {
      socket,
      protocol: "",
      handshake: [],
      params: new Map(),
      received: [],
      closed: false,
      send(opcode, ...args) {
        if (!socket.destroyed) socket.write(encodeInstruction(opcode, ...args));
      },
    };
    connections.push(connection);
    socket.on("close", () => {
      connection.closed = true;
      sockets.delete(socket);
    });
    socket.on("error", () => undefined);
    socket.on("data", (chunk: Buffer) => {
      for (const instruction of parser.receive(decoder.write(chunk))) {
        if (phase === "select") {
          if (instruction.opcode !== "select") {
            socket.destroy();
            return;
          }
          connection.protocol = instruction.args[0] ?? "";
          if (behaviour === "hangup") {
            socket.destroy();
            return;
          }
          if (behaviour === "silent") return;
          if (behaviour === "error") {
            connection.send("error", "Unsupported protocol", 0x0100);
            socket.end();
            return;
          }
          argNames = FAKE_ARGS[connection.protocol] ?? [];
          connection.send("args", version, ...argNames);
          phase = "handshake";
          continue;
        }
        if (phase === "handshake") {
          connection.handshake.push(instruction);
          if (instruction.opcode === "connect") {
            const [, ...values] = instruction.args;
            argNames.forEach((name, index) => {
              connection.params.set(name, values[index] ?? "");
            });
            phase = "connected";
            connection.send("ready", "$fake-connection");
            connection.send("size", 0, 1024, 768);
            connection.send("sync", 1);
            if (options.realistic === true) {
              let frame = 1;
              const timer = setInterval(() => {
                if (socket.destroyed) {
                  clearInterval(timer);
                  return;
                }
                frame += 1;
                if (options.frameBytes !== undefined) {
                  connection.send(
                    "blob",
                    "99",
                    Buffer.alloc(options.frameBytes, frame).toString("base64"),
                  );
                }
                connection.send("sync", frame);
              }, options.frameMs ?? 25);
              timer.unref();
              socket.once("close", () => {
                clearInterval(timer);
              });
            }
          }
          continue;
        }
        connection.received.push(instruction);
        if (options.realistic === true) {
          const [stream = ""] = instruction.args;
          // Same messages as engine 1.6.0 src/protocols/rdp/upload.c.
          if (instruction.opcode === "file") {
            uploads.add(stream);
            connection.send("ack", stream, "OK (STREAM BEGIN)", 0);
          } else if (instruction.opcode === "blob" && uploads.has(stream)) {
            connection.send("ack", stream, "OK (DATA RECEIVED)", 0);
          } else if (instruction.opcode === "end" && uploads.delete(stream)) {
            connection.send("ack", stream, "OK (STREAM END)", 0);
          }
        }
        if (instruction.opcode === "sync" && options.realistic !== true) {
          connection.send("sync", instruction.args[0] ?? "0");
        }
        if (instruction.opcode === "disconnect") socket.end();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  return {
    port,
    connections,
    async waitFor(predicate, what, timeoutMs = 5000) {
      const deadline = Date.now() + timeoutMs;
      while (!predicate()) {
        if (Date.now() > deadline) throw new Error(`fake engine: timed out waiting for ${what}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => {
          resolve();
        });
      }),
  };
}
