import { Transform } from "node:stream";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { FastifyPluginCallback, FastifyRequest } from "fastify";
import type { SFTPWrapper, Stats } from "ssh2";
import {
  API_ROUTES,
  CreateSessionRequestSchema,
  IdSchema,
  RemotePathSchema,
  SftpDeleteRequestSchema,
  SftpPathRequestSchema,
  SftpRenameRequestSchema,
  isRemoteProtocol,
  joinRemotePath,
  parentRemotePath,
} from "@pitikaconsole/shared";
import type {
  CreateSessionResponse,
  SftpEntry,
  SftpLimits,
  SftpListResponse,
  SftpOkResponse,
} from "@pitikaconsole/shared";
import { z } from "zod";
import { routesToPitikaEngine } from "../pitikaengine/connections.js";
import { assertConnectionAccess } from "../access/routes.js";
import type { AppContext } from "../context.js";
import {
  auditFor,
  authOf,
  hasSharedVaultAccess,
  isOriginAllowed,
  parse,
  requireRole,
  signInActorOf,
} from "../context.js";
import { HttpError, badRequest, forbidden, notFound } from "../lib/errors.js";
import { NO_SHARED_REFS, sharedCredentialRefs } from "../inventory/shared-refs.js";
import { nowIso } from "../lib/ids.js";
import type { SessionActor } from "./session-manager.js";
import {
  contentDisposition,
  entryTypeOf,
  permissionString,
  sanitizeRemoteName,
  sanitizeRemotePath,
} from "./sftp-paths.js";

declare module "fastify" {
  interface FastifyRequest {
    /** Set by the SSH tunnel handshake once its token has been consumed. */
    sshSessionId?: string;
  }
}

/** Directory listings are capped so a huge folder cannot exhaust memory. */
const MAX_LIST_ENTRIES = 5000;

const SFTP_STATUS = { noSuchFile: 2, permissionDenied: 3, failure: 4 } as const;

/** Map an SFTP status error onto an API error without leaking anything beyond the message. */
export function sftpError(error: unknown, path: string): HttpError {
  if (error instanceof HttpError) return error;
  const code = (error as { code?: unknown } | null)?.code;
  if (code === SFTP_STATUS.noSuchFile) return notFound(`No such file or folder: ${path}`);
  if (code === SFTP_STATUS.permissionDenied) {
    return new HttpError(
      403,
      "remote_permission_denied",
      `Permission denied on the device: ${path}`,
    );
  }
  const message = error instanceof Error ? error.message : String(error);
  return new HttpError(409, "remote_failure", `The device refused: ${message.slice(0, 200)}`);
}

function call<T>(
  fn: (cb: (error: Error | null | undefined, value: T) => void) => void,
): Promise<T> {
  return new Promise((resolve, reject) => {
    fn((error, value) => {
      if (error) reject(error);
      else resolve(value);
    });
  });
}

const stat = (sftp: SFTPWrapper, path: string) =>
  call<Stats>((cb) => {
    sftp.stat(path, cb);
  });
const lstat = (sftp: SFTPWrapper, path: string) =>
  call<Stats>((cb) => {
    sftp.lstat(path, cb);
  });
const exists = async (sftp: SFTPWrapper, path: string): Promise<boolean> => {
  try {
    await lstat(sftp, path);
    return true;
  } catch (error) {
    if ((error as { code?: unknown }).code === SFTP_STATUS.noSuchFile) return false;
    throw error;
  }
};
const done = (fn: (cb: (error: Error | null | undefined) => void) => void) =>
  new Promise<void>((resolve, reject) => {
    fn((error) => {
      if (error) reject(error);
      else resolve();
    });
  });

export function actorOf(request: FastifyRequest): SessionActor {
  const auth = authOf(request);
  return {
    userId: auth.user.id,
    username: auth.user.username,
    role: auth.user.role,
    authSessionId: auth.session.id,
    clientIp: request.ip,
  };
}

const SessionParamsSchema = z.object({ id: IdSchema });
const ListQuerySchema = z.object({ path: RemotePathSchema.optional() });
const DownloadQuerySchema = z.object({ path: RemotePathSchema });
const UploadQuerySchema = z.object({
  path: RemotePathSchema,
  name: z.string().min(1).max(255),
  overwrite: z.enum(["true", "false", ""]).optional(),
});
const TunnelQuerySchema = z.object({
  token: z.string().min(32).max(100),
  cols: z.coerce.number().int().min(1).max(1000).optional(),
  rows: z.coerce.number().int().min(1).max(500).optional(),
});

/** Byte counter that errors once a limit is passed (uploads without a trustworthy length). */
function limitBytes(max: number, onCount: (bytes: number) => void): Transform {
  let total = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      total += chunk.byteLength;
      onCount(total);
      if (total > max) {
        callback(
          new HttpError(413, "payload_too_large", "The file is larger than the upload limit"),
        );
        return;
      }
      callback(null, chunk);
    },
  });
}

/**
 * SSH sessions, the terminal tunnel, known host keys and the SFTP browser.
 *
 * Roles: opening sessions and SFTP need operator (viewers only read the inventory); forgetting a
 * host key needs admin, because it is how a changed (possibly intercepted) key gets accepted.
 */
export const sshRoutes: FastifyPluginCallback<{ ctx: AppContext }> = (app, { ctx }, next) => {
  const operator = { preHandler: requireRole(ctx, "operator") };
  const admin = { preHandler: requireRole(ctx, "admin") };
  const sessions = ctx.ssh;

  // Raw bodies for uploads only; this parser is scoped to this plugin.
  app.addContentTypeParser("application/octet-stream", (_request, payload, parsed) => {
    parsed(null, payload);
  });

  // ───────────── Sessions ─────────────

  // Sessions of every protocol share these routes: SSH runs here, RDP/VNC/Telnet through engine.
  app.post(API_ROUTES.sessions, operator, (request, reply): CreateSessionResponse => {
    const { connectionId, login, personalCredentialId } = parse(
      CreateSessionRequestSchema,
      request.body,
    );
    assertConnectionAccess(ctx, request, connectionId);
    const connection = ctx.inventory.getConnection(connectionId);
    // "Sign in with": AD / personal / typed-in logins become an in-memory credential for this
    // session; shared connections use their saved credential as before.
    const override =
      connection.protocol === "web"
        ? null
        : ctx.signinResolver.resolve(signInActorOf(request), connection, {
            login,
            personalCredentialId,
          });
    // Shared password connections need shared vault access (given only by the superuser).
    if (
      override === null &&
      sharedCredentialRefs(connection) !== NO_SHARED_REFS &&
      !hasSharedVaultAccess(ctx, authOf(request).user.id)
    ) {
      throw forbidden(
        "This connection signs in with a shared password, and you don't have shared vault access. Ask the superuser for access, or use another Sign in with option.",
        "no_shared_vault_access",
      );
    }
    if (connection.protocol === "web") {
      const created = ctx.web.create(actorOf(request), connectionId);
      void reply.code(201);
      return {
        session: created.session,
        token: created.token,
        expiresAt: nowIso(created.expiresAt),
        web: created.web,
      };
    }
    // A Telnet connection set to "PitikaEngine (beta)" goes to our own engine; everything else
    // (and the default, Classic) keeps using the existing engines.
    const manager = routesToPitikaEngine(connection)
      ? ctx.engine
      : isRemoteProtocol(connection.protocol)
        ? ctx.remote
        : sessions;
    let created;
    try {
      created = manager.create(actorOf(request), connectionId, override);
    } catch (error) {
      if (override !== null) ctx.signin.release(override);
      throw error;
    }
    void reply.code(201);
    return { session: created.session, token: created.token, expiresAt: nowIso(created.expiresAt) };
  });

  app.get(API_ROUTES.sessions, operator, (request) => {
    const actor = actorOf(request);
    const items = [
      ...sessions.list(actor),
      ...ctx.remote.list(actor),
      ...ctx.engine.list(actor),
      ...ctx.web.list(actor),
    ];
    items.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return { items };
  });

  app.delete(`${API_ROUTES.sessions}/:id`, operator, (request, reply) => {
    const { id } = parse(SessionParamsSchema, request.params);
    const actor = actorOf(request);
    const closed = ctx.web.has(id)
      ? ctx.web.terminate(actor, id)
      : ctx.remote.has(id)
        ? ctx.remote.terminate(actor, id)
        : ctx.engine.has(id)
          ? ctx.engine.terminate(actor, id)
          : sessions.terminate(actor, id);
    if (closed !== null && closed.userId !== actor.userId) {
      auditFor(
        ctx,
        request,
      )({
        action: "session.terminate",
        result: "success",
        deviceId: closed.deviceId,
        protocol: closed.protocol,
        target: `session:${closed.id}`,
        detail: { owner: closed.username },
      });
    }
    return reply.code(204).send();
  });

  // ───────────── Terminal tunnel ─────────────

  app.get(
    API_ROUTES.sshTunnel,
    {
      websocket: true,
      preValidation: (request, reply, proceed) => {
        if (!isOriginAllowed(request, ctx.config.allowedOrigins)) {
          void reply
            .code(403)
            .send({ error: { code: "origin_not_allowed", message: "Origin not allowed" } });
          return;
        }
        const query = TunnelQuerySchema.safeParse(request.query);
        const id = query.success ? sessions.consumeToken(query.data.token) : null;
        if (id === null) {
          void reply.code(401).send({
            error: { code: "invalid_token", message: "Missing, used or expired tunnel token" },
          });
          return;
        }
        request.sshSessionId = id;
        proceed();
      },
    },
    (socket, request) => {
      const id = request.sshSessionId;
      if (id === undefined) {
        socket.close(1011, "missing session");
        return;
      }
      const query = TunnelQuerySchema.safeParse(request.query);
      const size =
        query.success && query.data.cols !== undefined && query.data.rows !== undefined
          ? { cols: query.data.cols, rows: query.data.rows }
          : undefined;
      // @fastify/websocket hands us a ws WebSocket; the rule cannot match the two type paths.
      // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment
      sessions.attach(id, socket, size);
    },
  );

  // ───────────── Host keys ─────────────

  app.get(API_ROUTES.hostKeys, operator, () => ({ items: ctx.hostKeys.list() }));

  app.delete(`${API_ROUTES.hostKeys}/:id`, admin, (request, reply) => {
    const { id } = parse(SessionParamsSchema, request.params);
    const removed = ctx.hostKeys.delete(id);
    auditFor(
      ctx,
      request,
    )({
      action: "hostkey.delete",
      result: "success",
      deviceId: removed.deviceId,
      protocol: "ssh",
      target: `${removed.host}:${String(removed.port)}`,
      detail: { fingerprint: removed.fingerprint, algorithm: removed.algorithm },
    });
    return reply.code(204).send();
  });

  // ───────────── SFTP ─────────────

  const sftpOf = async (request: FastifyRequest) => {
    const { id } = parse(SessionParamsSchema, request.params);
    const actor = actorOf(request);
    return { ...(await sessions.sftpFor(id, actor.userId)), actor };
  };

  const auditSftp = (
    request: FastifyRequest,
    session: { deviceId: string; id: string },
    action: string,
    result: "success" | "failure",
    detail: Record<string, unknown>,
  ): void => {
    auditFor(
      ctx,
      request,
    )({
      action,
      result,
      deviceId: session.deviceId,
      protocol: "sftp",
      target: `session:${session.id}`,
      detail,
    });
  };

  app.get(`${API_ROUTES.sftp}/limits`, operator, (): SftpLimits => ({
    maxUploadBytes: ctx.config.sftpMaxUploadBytes,
    maxDownloadBytes: ctx.config.sftpMaxDownloadBytes,
  }));

  app.get(`${API_ROUTES.sftp}/:id/list`, operator, async (request): Promise<SftpListResponse> => {
    const query = parse(ListQuerySchema, request.query);
    const { sftp, home } = await sftpOf(request);
    const path = sanitizeRemotePath(query.path ?? "~", home);
    let list;
    try {
      list = await call<{ filename: string; attrs: Stats }[]>((cb) => {
        sftp.readdir(path, cb);
      });
    } catch (error) {
      throw sftpError(error, path);
    }
    const truncated = list.length > MAX_LIST_ENTRIES;
    const entries: SftpEntry[] = list
      .filter((item) => item.filename !== "." && item.filename !== "..")
      .slice(0, MAX_LIST_ENTRIES)
      .map((item) => ({
        name: item.filename,
        path: joinRemotePath(path, item.filename),
        type: entryTypeOf(item.attrs.mode),
        size: item.attrs.size,
        modifiedAt:
          typeof item.attrs.mtime === "number" && item.attrs.mtime > 0
            ? new Date(item.attrs.mtime * 1000).toISOString()
            : null,
        permissions: permissionString(item.attrs.mode),
      }))
      .sort((a, b) => {
        const dirA = a.type === "directory" ? 0 : 1;
        const dirB = b.type === "directory" ? 0 : 1;
        return dirA - dirB || a.name.localeCompare(b.name);
      });
    return { path, parent: parentRemotePath(path), entries, truncated };
  });

  app.get(`${API_ROUTES.sftp}/:id/download`, operator, async (request, reply) => {
    const query = parse(DownloadQuerySchema, request.query);
    const { sftp, home, session } = await sftpOf(request);
    const path = sanitizeRemotePath(query.path, home);
    let info: Stats;
    try {
      info = await stat(sftp, path);
    } catch (error) {
      throw sftpError(error, path);
    }
    if (!info.isFile()) throw badRequest("Only files can be downloaded", "not_a_file");
    if (info.size > ctx.config.sftpMaxDownloadBytes) {
      throw new HttpError(413, "payload_too_large", "The file is larger than the download limit");
    }
    const name = path.split("/").pop() ?? "download";
    auditSftp(request, session, "sftp.download", "success", { path, size: info.size });
    const stream = sftp.createReadStream(path);
    return reply
      .header("content-type", "application/octet-stream")
      .header("content-disposition", contentDisposition(name))
      .header("content-length", String(info.size))
      .header("cache-control", "no-store")
      .send(stream);
  });

  app.post(
    `${API_ROUTES.sftp}/:id/upload`,
    { ...operator, bodyLimit: ctx.config.sftpMaxUploadBytes },
    async (request): Promise<SftpOkResponse> => {
      if (!(request.headers["content-type"] ?? "").startsWith("application/octet-stream")) {
        throw new HttpError(
          415,
          "unsupported_media_type",
          "Uploads must be application/octet-stream",
        );
      }
      const declared = Number(request.headers["content-length"] ?? "0");
      if (declared > ctx.config.sftpMaxUploadBytes) {
        throw new HttpError(413, "payload_too_large", "The file is larger than the upload limit");
      }
      const query = parse(UploadQuerySchema, request.query);
      const { sftp, home, session } = await sftpOf(request);
      const directory = sanitizeRemotePath(query.path, home);
      const name = sanitizeRemoteName(query.name);
      const target = joinRemotePath(directory, name);
      const overwrite = query.overwrite === "true";
      try {
        if (!overwrite && (await exists(sftp, target))) {
          throw new HttpError(409, "exists", `${name} already exists in ${directory}`);
        }
      } catch (error) {
        throw sftpError(error, target);
      }
      let written = 0;
      const source = request.body as Readable;
      const limiter = limitBytes(ctx.config.sftpMaxUploadBytes, (bytes) => {
        written = bytes;
      });
      // The request stream is piped by hand so a refused upload does not destroy it with an
      // error (that would surface as an unhandled error); the rest of the body is drained instead.
      const onSourceError = (error: Error): void => {
        limiter.destroy(error);
      };
      source.on("error", onSourceError);
      source.pipe(limiter);
      try {
        await pipeline(
          limiter,
          sftp.createWriteStream(target, { flags: overwrite ? "w" : "wx", mode: 0o644 }),
        );
      } catch (error) {
        source.unpipe(limiter);
        source.resume();
        // Do not leave a partial file behind.
        await done((cb) => {
          sftp.unlink(target, cb);
        }).catch(() => undefined);
        auditSftp(request, session, "sftp.upload", "failure", { path: target, bytes: written });
        throw sftpError(error, target);
      } finally {
        source.off("error", onSourceError);
      }
      auditSftp(request, session, "sftp.upload", "success", {
        path: target,
        size: written,
        overwrite,
      });
      return { ok: true, path: target };
    },
  );

  app.post(`${API_ROUTES.sftp}/:id/mkdir`, operator, async (request): Promise<SftpOkResponse> => {
    const body = parse(SftpPathRequestSchema, request.body);
    const { sftp, home, session } = await sftpOf(request);
    const path = sanitizeRemotePath(body.path, home);
    sanitizeRemoteName(path.split("/").pop());
    try {
      await done((cb) => {
        sftp.mkdir(path, { mode: 0o755 }, cb);
      });
    } catch (error) {
      auditSftp(request, session, "sftp.mkdir", "failure", { path });
      throw sftpError(error, path);
    }
    auditSftp(request, session, "sftp.mkdir", "success", { path });
    return { ok: true, path };
  });

  app.post(`${API_ROUTES.sftp}/:id/rename`, operator, async (request): Promise<SftpOkResponse> => {
    const body = parse(SftpRenameRequestSchema, request.body);
    const { sftp, home, session } = await sftpOf(request);
    const from = sanitizeRemotePath(body.from, home);
    const to = sanitizeRemotePath(body.to, home);
    sanitizeRemoteName(to.split("/").pop());
    if (from === "/" || to === "/") throw badRequest("The root folder cannot be renamed");
    try {
      if (await exists(sftp, to)) {
        throw new HttpError(409, "exists", `${to} already exists`);
      }
      await done((cb) => {
        sftp.rename(from, to, cb);
      });
    } catch (error) {
      auditSftp(request, session, "sftp.rename", "failure", { from, to });
      throw sftpError(error, from);
    }
    auditSftp(request, session, "sftp.rename", "success", { from, to });
    return { ok: true, path: to };
  });

  app.post(`${API_ROUTES.sftp}/:id/delete`, operator, async (request): Promise<SftpOkResponse> => {
    const body = parse(SftpDeleteRequestSchema, request.body);
    const { sftp, home, session } = await sftpOf(request);
    const path = sanitizeRemotePath(body.path, home);
    if (path === "/") throw badRequest("The root folder cannot be deleted");
    try {
      const info = await lstat(sftp, path);
      if (info.isDirectory()) {
        await done((cb) => {
          sftp.rmdir(path, cb);
        });
      } else {
        await done((cb) => {
          sftp.unlink(path, cb);
        });
      }
    } catch (error) {
      auditSftp(request, session, "sftp.delete", "failure", { path });
      const mapped = sftpError(error, path);
      if (mapped.code === "remote_failure") {
        throw new HttpError(
          409,
          "remote_failure",
          `Could not delete ${path}. Folders must be empty before they can be deleted.`,
        );
      }
      throw mapped;
    }
    auditSftp(request, session, "sftp.delete", "success", { path });
    return { ok: true, path };
  });

  next();
};
