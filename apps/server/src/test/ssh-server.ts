// In-process SSH server for integration tests: password + public key auth, a tiny echo shell,
// direct-tcpip forwarding (so it can act as a jump host) and an SFTP subsystem backed by a temp
// folder. Lives under src/test/ and is excluded from the production build.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import * as fs from "node:fs";
import { connect as netConnect } from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
// ssh2 is CommonJS: Node's ESM loader only detects some of its named exports (Client yes,
// Server and utils no), so take them from the default export.
import ssh2 from "ssh2";
import type { Connection, ParsedKey, ServerChannel, SFTPWrapper } from "ssh2";
import type { Duplex } from "node:stream";

const { Server, utils } = ssh2;

const { STATUS_CODE } = utils.sftp;

export interface TestSshUser {
  username: string;
  password?: string;
  /** OpenSSH public key line ("ssh-ed25519 AAAA…"). */
  publicKey?: string;
}

export interface TestSshServer {
  port: number;
  /** Raw host key blob, as ssh2's hostVerifier sees it. */
  hostKey: Buffer;
  /** Folder that backs "/" for SFTP. The user's home is /home/<username>. */
  root: string;
  /** Terminal sizes the shell saw, latest last. */
  sizes: { cols: number; rows: number }[];
  /** Destinations requested through direct-tcpip (jump host use). */
  forwards: { host: string; port: number }[];
  authAttempts: { method: string; username: string; ok: boolean }[];
  /** Commands run through `exec`, in order (Services tests). */
  execs: { username: string; command: string; pty: boolean }[];
  /** UNIX socket paths requested through direct-streamlocal (Docker over SSH). */
  streamlocals: string[];
  close(): Promise<void>;
}

export interface TestSshServerOptions {
  /** Answer an exec request. Write to the channel, then call channel.exit(code) and end(). */
  exec?: (
    command: string,
    channel: ServerChannel,
    info: { username: string; pty: boolean },
  ) => void;
  /** Return a stream to connect to the requested socket, or null to refuse. */
  streamlocal?: (socketPath: string, username: string) => Duplex | null;
}

/**
 * A fresh ed25519 pair that ssh2 can read back. ssh2's own generator occasionally (about 1 in
 * 400) writes a key its parser then rejects as "Malformed OpenSSH private key", which made CI
 * flaky, so try again until the pair parses.
 */
function readablePair(): { private: string; public: string } {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const pair = utils.generateKeyPairSync("ed25519");
    if (!(utils.parseKey(pair.private) instanceof Error)) return pair;
  }
  throw new Error("could not generate a readable test key");
}

export function generateKeyPair(): { privateKey: string; publicKey: string } {
  const pair = readablePair();
  return { privateKey: pair.private, publicKey: pair.public };
}

function parsed(key: string): ParsedKey {
  const result = utils.parseKey(key);
  if (result instanceof Error) throw result;
  return Array.isArray(result) ? (result[0] as ParsedKey) : result;
}

function attrsOf(stats: fs.Stats) {
  return {
    mode: stats.mode,
    uid: 0,
    gid: 0,
    size: stats.size,
    atime: Math.floor(stats.atimeMs / 1000),
    mtime: Math.floor(stats.mtimeMs / 1000),
  };
}

function errorStatus(error: unknown): number {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "ENOENT") return STATUS_CODE.NO_SUCH_FILE;
  if (code === "EACCES" || code === "EPERM") return STATUS_CODE.PERMISSION_DENIED;
  return STATUS_CODE.FAILURE;
}

function serveSftp(sftp: SFTPWrapper, root: string, home: string): void {
  const local = (remote: string): string => join(root, posix.normalize(`/${remote}`));
  const handles = new Map<number, { fd?: number; dir?: string; listed?: boolean }>();
  let next = 1;
  const handle = (value: { fd?: number; dir?: string }): Buffer => {
    const id = next++;
    handles.set(id, value);
    const buffer = Buffer.alloc(4);
    buffer.writeUInt32BE(id);
    return buffer;
  };
  const lookup = (buffer: Buffer) =>
    buffer.length === 4 ? handles.get(buffer.readUInt32BE(0)) : undefined;

  sftp.on("REALPATH", (id, path) => {
    const resolved = posix.normalize(
      path === "." ? home : path.startsWith("/") ? path : `${home}/${path}`,
    );
    sftp.name(id, [{ filename: resolved, longname: resolved, attrs: {} as never }]);
  });
  sftp.on("OPEN", (id, filename, flags) => {
    const mode = utils.sftp.flagsToString(flags);
    try {
      const fd = fs.openSync(local(filename), mode ?? "r");
      sftp.handle(id, handle({ fd }));
    } catch (error) {
      sftp.status(id, errorStatus(error));
    }
  });
  sftp.on("READ", (id, h, offset, length) => {
    const entry = lookup(h);
    if (entry?.fd === undefined) {
      sftp.status(id, STATUS_CODE.FAILURE);
      return;
    }
    const buffer = Buffer.alloc(length);
    const read = fs.readSync(entry.fd, buffer, 0, length, offset);
    if (read === 0) {
      sftp.status(id, STATUS_CODE.EOF);
      return;
    }
    sftp.data(id, buffer.subarray(0, read));
  });
  sftp.on("WRITE", (id, h, offset, data) => {
    const entry = lookup(h);
    if (entry?.fd === undefined) {
      sftp.status(id, STATUS_CODE.FAILURE);
      return;
    }
    fs.writeSync(entry.fd, data, 0, data.length, offset);
    sftp.status(id, STATUS_CODE.OK);
  });
  sftp.on("FSTAT", (id, h) => {
    const entry = lookup(h);
    if (entry?.fd === undefined) {
      sftp.status(id, STATUS_CODE.FAILURE);
      return;
    }
    sftp.attrs(id, attrsOf(fs.fstatSync(entry.fd)));
  });
  sftp.on("FSETSTAT", (id) => {
    sftp.status(id, STATUS_CODE.OK);
  });
  sftp.on("SETSTAT", (id) => {
    sftp.status(id, STATUS_CODE.OK);
  });
  const statHandler = (follow: boolean) => (id: number, path: string) => {
    try {
      sftp.attrs(id, attrsOf(follow ? fs.statSync(local(path)) : fs.lstatSync(local(path))));
    } catch (error) {
      sftp.status(id, errorStatus(error));
    }
  };
  sftp.on("STAT", statHandler(true));
  sftp.on("LSTAT", statHandler(false));
  sftp.on("CLOSE", (id, h) => {
    const entry = lookup(h);
    if (entry?.fd !== undefined) fs.closeSync(entry.fd);
    handles.delete(h.readUInt32BE(0));
    sftp.status(id, STATUS_CODE.OK);
  });
  sftp.on("OPENDIR", (id, path) => {
    try {
      if (!fs.statSync(local(path)).isDirectory()) {
        sftp.status(id, STATUS_CODE.FAILURE);
        return;
      }
      sftp.handle(id, handle({ dir: local(path) }));
      return;
    } catch (error) {
      sftp.status(id, errorStatus(error));
      return;
    }
  });
  sftp.on("READDIR", (id, h) => {
    const entry = lookup(h);
    if (entry?.dir === undefined) {
      sftp.status(id, STATUS_CODE.FAILURE);
      return;
    }
    if (entry.listed) {
      sftp.status(id, STATUS_CODE.EOF);
      return;
    }
    entry.listed = true;
    const dir = entry.dir;
    const names = fs.readdirSync(dir).map((name) => ({
      filename: name,
      longname: name,
      attrs: attrsOf(fs.lstatSync(join(dir, name))),
    }));
    sftp.name(id, names);
  });
  const simple =
    (fn: (path: string, extra?: string) => void) => (id: number, path: string, extra?: unknown) => {
      try {
        fn(path, typeof extra === "string" ? extra : undefined);
        sftp.status(id, STATUS_CODE.OK);
      } catch (error) {
        sftp.status(id, errorStatus(error));
      }
    };
  sftp.on(
    "MKDIR",
    simple((path) => {
      fs.mkdirSync(local(path));
    }),
  );
  sftp.on(
    "RMDIR",
    simple((path) => {
      fs.rmdirSync(local(path));
    }),
  );
  sftp.on(
    "REMOVE",
    simple((path) => {
      fs.unlinkSync(local(path));
    }),
  );
  sftp.on(
    "RENAME",
    simple((from, to) => {
      fs.renameSync(local(from), local(to ?? ""));
    }),
  );
}

export async function startTestSshServer(
  users: TestSshUser[],
  options: TestSshServerOptions = {},
): Promise<TestSshServer> {
  const execs: { username: string; command: string; pty: boolean }[] = [];
  const streamlocals: string[] = [];
  const hostPair = readablePair();
  const hostParsed = parsed(hostPair.private);
  const hostKey = hostParsed.getPublicSSH();
  const root = mkdtempSync(join(tmpdir(), "pitika-sftp-"));
  for (const user of users) mkdirSync(join(root, "home", user.username), { recursive: true });
  const sizes: { cols: number; rows: number }[] = [];
  const forwards: { host: string; port: number }[] = [];
  const authAttempts: { method: string; username: string; ok: boolean }[] = [];
  const clients = new Set<Connection>();

  const server = new Server({ hostKeys: [hostPair.private] }, (client) => {
    let username = "";
    clients.add(client);
    client.on("close", () => clients.delete(client));
    client.on("error", () => undefined);
    client.on("authentication", (ctx) => {
      username = ctx.username;
      const user = users.find((u) => u.username === ctx.username);
      if (ctx.method === "password") {
        const ok = user?.password !== undefined && ctx.password === user.password;
        authAttempts.push({ method: "password", username: ctx.username, ok });
        if (ok) ctx.accept();
        else ctx.reject(["password", "publickey"]);
        return;
      }
      if (ctx.method === "publickey" && user?.publicKey !== undefined) {
        const allowed = parsed(user.publicKey);
        const matches =
          ctx.key.algo === allowed.type && ctx.key.data.equals(allowed.getPublicSSH());
        if (!matches) {
          authAttempts.push({ method: "publickey", username: ctx.username, ok: false });
          ctx.reject(["password", "publickey"]);
          return;
        }
        if (ctx.signature === undefined) {
          ctx.accept();
          return;
        }
        const ok = allowed.verify(ctx.blob ?? Buffer.alloc(0), ctx.signature, ctx.hashAlgo);
        authAttempts.push({ method: "publickey", username: ctx.username, ok });
        if (ok) ctx.accept();
        else ctx.reject();
        return;
      }
      ctx.reject(["password", "publickey"]);
    });
    client.on("ready", () => {
      client.on("tcpip", (accept, reject, info) => {
        forwards.push({ host: info.destIP, port: info.destPort });
        const socket = netConnect(info.destPort, info.destIP);
        socket.once("connect", () => {
          const channel = accept();
          channel.pipe(socket).pipe(channel);
        });
        socket.once("error", () => {
          reject();
        });
      });
      client.on("openssh.streamlocal", (accept, reject, info) => {
        streamlocals.push(info.socketPath);
        const target = options.streamlocal?.(info.socketPath, username) ?? null;
        if (target === null) {
          reject();
          return;
        }
        const channel = accept();
        channel.pipe(target).pipe(channel);
        channel.on("close", () => target.destroy());
      });
      client.on("session", (acceptSession) => {
        const session = acceptSession();
        let hasPty = false;
        session.on("pty", (accept, _reject, info) => {
          hasPty = true;
          sizes.push({ cols: info.cols, rows: info.rows });
          accept();
        });
        session.on("exec", (accept, reject, info) => {
          execs.push({ username, command: info.command, pty: hasPty });
          if (!options.exec) {
            reject();
            return;
          }
          options.exec(info.command, accept(), { username, pty: hasPty });
        });
        session.on("window-change", (accept, _reject, info) => {
          sizes.push({ cols: info.cols, rows: info.rows });
          // ssh2 passes no accept function when the client did not ask for a reply (the
          // usual case for window-change), whatever the typings say.
          const maybeAccept = accept as (() => void) | undefined;
          if (maybeAccept) maybeAccept();
        });
        session.on("shell", (accept) => {
          const stream = accept();
          stream.write("welcome to the test shell\r\n$ ");
          let line = "";
          stream.on("data", (data: Buffer) => {
            const text = data.toString("utf8");
            stream.write(text);
            line += text;
            if (!line.includes("\r")) return;
            const command = line.split("\r")[0]?.trim() ?? "";
            line = "";
            if (command === "exit") {
              stream.write("\r\nbye\r\n");
              stream.exit(0);
              stream.end();
              return;
            }
            if (command === "size") {
              const last = sizes[sizes.length - 1];
              stream.write(`\r\nsize ${String(last?.cols)}x${String(last?.rows)}\r\n$ `);
              return;
            }
            stream.write(`\r\nyou typed: ${command}\r\n$ `);
          });
        });
        session.on("sftp", (accept) => {
          serveSftp(accept(), root, `/home/${username}`);
        });
      });
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    hostKey,
    root,
    sizes,
    forwards,
    authAttempts,
    execs,
    streamlocals,
    close: () =>
      new Promise<void>((resolve) => {
        for (const client of clients) client.end();
        server.close(() => {
          rmSync(root, { recursive: true, force: true });
          resolve();
        });
      }),
  };
}
