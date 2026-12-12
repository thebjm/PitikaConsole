// Recording storage targets: where finished recordings are kept. Sessions always record into
// the local staging folder first; the RecordingService then moves each finished file to the
// chosen target through one of these adapters. Every adapter only ever handles file names the
// server chose ("<uuid>.cast" / "<uuid>.remote" / "<uuid>.pitikarec"), so no request can steer a path.
import { constants as fsConstants, createReadStream } from "node:fs";
import { copyFile, mkdir, open, readdir, rename, rm, stat, statfs, unlink } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { userInfo } from "node:os";
import { dirname, join, posix } from "node:path";
import type { Readable } from "node:stream";
import type { SFTPWrapper } from "ssh2";
import { normalizeLocalStoragePath } from "@pitikaconsole/shared";
import type {
  RecordingStorage,
  StorageBrowseResult,
  StorageCheckResult,
} from "@pitikaconsole/shared";
import type { SshConnection } from "../ssh/connector.js";
import { openSftp } from "../ssh/connector.js";

export type StorageErrorCode = NonNullable<StorageCheckResult["code"]>;

/** A storage problem with a message that is safe to show (no secrets, no raw output dump). */
export class StorageError extends Error {
  override readonly name = "StorageError";
  constructor(
    readonly code: StorageErrorCode,
    message: string,
    readonly hostKey: StorageCheckResult["hostKey"] = null,
  ) {
    super(message);
  }
}

export interface StoredFile {
  stream: Readable;
  size: number;
}

export interface StorageAdapter {
  readonly type: RecordingStorage["type"];
  /** Human description, e.g. "Folder /srv/rec" or "\\nas\rec\pitika". */
  readonly label: string;
  check(): Promise<StorageCheckResult>;
  /** Create the folder with any missing parents (0700 where the target supports modes). */
  mkdir(): Promise<void>;
  /** Copy a finished local file to the target and return the stored size (verified). */
  put(localPath: string, name: string): Promise<number>;
  /** Read a stored file. The stream releases its connection when it ends or is destroyed. */
  open(name: string): Promise<StoredFile>;
  /** Remove a stored file; a file that is already gone is fine. */
  remove(name: string): Promise<void>;
}

const NAME_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:cast|remote|pitikarec)$/;

/** Only server-chosen recording file names are ever passed to a target. */
export function assertRecordingName(name: string): void {
  if (!NAME_RE.test(name)) throw new StorageError("config_invalid", "Invalid recording file name");
}

export function probeName(): string {
  return `.pitika-write-test-${randomBytes(6).toString("hex")}`;
}

function errno(error: unknown): string {
  return typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
}

export function checkResult(
  location: string,
  fields: Partial<StorageCheckResult> & { message: string },
): StorageCheckResult {
  return {
    ok: false,
    exists: false,
    writable: false,
    freeBytes: null,
    code: null,
    location,
    hostKey: null,
    ...fields,
  };
}

/** Turn any adapter failure into a failed check result. */
export function failedCheck(location: string, error: unknown): StorageCheckResult {
  if (error instanceof StorageError) {
    return checkResult(location, {
      message: error.message,
      code: error.code,
      hostKey: error.hostKey,
    });
  }
  return checkResult(location, {
    message: error instanceof Error ? error.message.slice(0, 300) : "The check failed",
    code: "failed",
  });
}

// ───────────────────────────── Local folder ─────────────────────────────

function processUser(): string {
  try {
    return userInfo().username;
  } catch {
    return `uid ${String(process.getuid?.() ?? "?")}`;
  }
}

function localError(error: unknown, path: string, doing: string): StorageError {
  const code = errno(error);
  if (code === "EACCES" || code === "EPERM") {
    return new StorageError(
      "permission",
      `PitikaConsole runs as "${processUser()}" and can't ${doing} ${path}. Choose a folder it owns, or fix the folder's permissions.`,
    );
  }
  if (code === "EROFS") {
    return new StorageError("permission", `${path} is on a read-only file system.`);
  }
  if (code === "ENOENT") {
    return new StorageError("not_found", `${path} does not exist yet. Use “Create folder”.`);
  }
  if (code === "ENOTDIR") {
    return new StorageError("not_a_folder", `Part of ${path} is a file, not a folder.`);
  }
  if (code === "ENOSPC") return new StorageError("failed", `No free space left in ${path}.`);
  return new StorageError(
    "failed",
    `Could not ${doing} ${path}${code === "" ? "" : ` (${code})`}.`,
  );
}

export class LocalFolderStorage implements StorageAdapter {
  readonly type = "local" as const;
  readonly label: string;

  constructor(readonly path: string) {
    this.label = `Folder ${path}`;
  }

  async check(): Promise<StorageCheckResult> {
    let info;
    try {
      info = await stat(this.path);
    } catch (error) {
      return failedCheck(this.label, localError(error, this.path, "read"));
    }
    if (!info.isDirectory()) {
      return checkResult(this.label, {
        message: `${this.path} is a file, not a folder.`,
        code: "not_a_folder",
      });
    }
    const probe = join(this.path, probeName());
    try {
      const handle = await open(probe, "wx", 0o600);
      await handle.close();
      await unlink(probe);
    } catch (error) {
      return checkResult(this.label, {
        exists: true,
        message: localError(error, this.path, "write to").message,
        code: "permission",
      });
    }
    let freeBytes: number | null;
    try {
      const fs = await statfs(this.path);
      freeBytes = fs.bavail * fs.bsize;
    } catch {
      freeBytes = null;
    }
    return checkResult(this.label, {
      ok: true,
      exists: true,
      writable: true,
      freeBytes,
      message: `${this.path} is ready.`,
    });
  }

  async mkdir(): Promise<void> {
    try {
      await mkdir(this.path, { recursive: true, mode: 0o700 });
    } catch (error) {
      throw localError(error, this.path, "create");
    }
    const info = await stat(this.path);
    if (!info.isDirectory()) {
      throw new StorageError("not_a_folder", `${this.path} is a file, not a folder.`);
    }
  }

  async put(localPath: string, name: string): Promise<number> {
    assertRecordingName(name);
    const destination = join(this.path, name);
    const source = await stat(localPath);
    try {
      await rename(localPath, destination);
    } catch (error) {
      if (errno(error) !== "EXDEV") throw localError(error, this.path, "write to");
      // Another disk (or a mounted share): copy, flush to disk, verify, then remove the original.
      try {
        await copyFile(localPath, destination, fsConstants.COPYFILE_EXCL);
        const handle = await open(destination, "r+");
        try {
          await handle.chmod(0o600).catch(() => undefined);
          await handle.sync();
        } finally {
          await handle.close();
        }
      } catch (copyError) {
        await rm(destination, { force: true }).catch(() => undefined);
        throw localError(copyError, this.path, "write to");
      }
      const copied = await stat(destination);
      if (copied.size !== source.size) {
        await rm(destination, { force: true }).catch(() => undefined);
        throw new StorageError("failed", "The copied file has the wrong size; kept the original.");
      }
      await rm(localPath, { force: true });
    }
    return (await stat(destination)).size;
  }

  async open(name: string): Promise<StoredFile> {
    assertRecordingName(name);
    const path = join(this.path, name);
    let info;
    try {
      info = await stat(path);
    } catch (error) {
      throw localError(error, path, "read");
    }
    return { stream: createReadStream(path), size: info.size };
  }

  async remove(name: string): Promise<void> {
    assertRecordingName(name);
    try {
      await rm(join(this.path, name), { force: true });
    } catch (error) {
      throw localError(error, this.path, "delete from");
    }
  }
}

/** The staging folders themselves (recordings that were never moved). */
export class StagingStorage implements StorageAdapter {
  readonly type = "staging" as const;
  readonly label = "Built-in recordings folder";
  private readonly inner: LocalFolderStorage | null;

  constructor(dir: string | null) {
    this.inner = dir === null ? null : new LocalFolderStorage(dir);
  }

  private folder(): LocalFolderStorage {
    if (this.inner === null) {
      throw new StorageError("config_invalid", "This recording's folder is not configured.");
    }
    return this.inner;
  }

  check(): Promise<StorageCheckResult> {
    return this.inner === null
      ? Promise.resolve(
          checkResult(this.label, {
            message: "No recordings folder is configured (PITIKA_RECORDING_DIR).",
            code: "config_invalid",
          }),
        )
      : this.inner.check();
  }

  mkdir(): Promise<void> {
    return this.folder().mkdir();
  }

  put(): Promise<number> {
    return Promise.reject(new StorageError("config_invalid", "Already in the staging folder."));
  }

  open(name: string): Promise<StoredFile> {
    return this.folder().open(name);
  }

  remove(name: string): Promise<void> {
    return this.folder().remove(name);
  }
}

// ───────────────────────────── Local folder browser ─────────────────────────────

const BROWSE_LIMIT = 500;

/**
 * List the sub-folders of a folder on this server (admins only, for picking a storage folder).
 * Symbolic links to folders are listed (a mounted share is often reached through one); files are
 * never listed. Unreadable folders return a permission error.
 */
export async function browseLocal(
  input: string | undefined,
  fallback: string,
): Promise<StorageBrowseResult> {
  const path = normalizeLocalStoragePath(
    input === undefined || input.trim() === "" ? fallback : input,
  );
  if (path === null) {
    throw new StorageError("config_invalid", "Use a full folder path starting with /");
  }
  let entries;
  try {
    entries = await readdir(path, { withFileTypes: true });
  } catch (error) {
    throw localError(error, path, "open");
  }
  const dirs: { name: string; path: string }[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    let isDir = entry.isDirectory();
    if (!isDir && entry.isSymbolicLink()) {
      isDir = await stat(join(path, entry.name))
        .then((info) => info.isDirectory())
        .catch(() => false);
    }
    if (!isDir) continue;
    const child = normalizeLocalStoragePath(join(path, entry.name));
    if (child === null) continue; // names with quotes or ; cannot be used as a target anyway
    dirs.push({ name: entry.name, path: child });
  }
  dirs.sort((a, b) => a.name.localeCompare(b.name));
  return {
    path,
    parent: path === "/" ? null : dirname(path),
    entries: dirs.slice(0, BROWSE_LIMIT),
    truncated: dirs.length > BROWSE_LIMIT,
  };
}

// ───────────────────────────── SFTP ─────────────────────────────

const SFTP_NO_SUCH_FILE = 2;
const SFTP_PERMISSION_DENIED = 3;

function sftpCode(error: unknown): number | null {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = error.code;
    return typeof code === "number" ? code : null;
  }
  return null;
}

function sftpError(error: unknown, path: string, doing: string): StorageError {
  if (error instanceof StorageError) return error;
  const code = sftpCode(error);
  if (code === SFTP_NO_SUCH_FILE) {
    return new StorageError(
      "not_found",
      `${path} does not exist on the SFTP server yet. Use “Create folder”.`,
    );
  }
  if (code === SFTP_PERMISSION_DENIED) {
    return new StorageError(
      "permission",
      `The SFTP login has no permission to ${doing} ${path}. Choose a folder it owns.`,
    );
  }
  const message = error instanceof Error ? error.message.replace(/\s+/g, " ").slice(0, 200) : "";
  return new StorageError(
    "failed",
    `Could not ${doing} ${path} over SFTP${message ? `: ${message}` : ""}.`,
  );
}

function promisify<T>(
  run: (callback: (error: Error | null | undefined, value: T) => void) => void,
): Promise<T> {
  return new Promise((resolve, reject) => {
    run((error, value) => {
      if (error) reject(error);
      else resolve(value);
    });
  });
}

type SftpStats = { isDirectory(): boolean; size?: number };

export interface SftpStorageOptions {
  connectionId: string;
  path: string;
  /** e.g. "nas (192.168.1.20:22)" */
  connectionLabel: string;
  /** Opens an SSH connection with trusted host keys only (throws StorageError otherwise). */
  connect: () => Promise<SshConnection>;
}

export class SftpStorage implements StorageAdapter {
  readonly type = "sftp" as const;
  readonly label: string;

  constructor(private readonly options: SftpStorageOptions) {
    this.label = `SFTP ${options.connectionLabel}:${options.path}`;
  }

  private async session<T>(run: (sftp: SFTPWrapper) => Promise<T>): Promise<T> {
    const connection = await this.options.connect();
    try {
      const sftp = await openSftp(connection.client);
      try {
        return await run(sftp);
      } finally {
        sftp.end();
      }
    } finally {
      connection.close();
    }
  }

  private file(name: string): string {
    assertRecordingName(name);
    return posix.join(this.options.path, name);
  }

  async check(): Promise<StorageCheckResult> {
    const path = this.options.path;
    try {
      return await this.session(async (sftp) => {
        let info: SftpStats;
        try {
          info = await promisify<SftpStats>((cb) => {
            sftp.stat(path, cb);
          });
        } catch (error) {
          return failedCheck(this.label, sftpError(error, path, "read"));
        }
        if (!info.isDirectory()) {
          return checkResult(this.label, {
            message: `${path} is a file, not a folder.`,
            code: "not_a_folder",
          });
        }
        const probe = posix.join(path, probeName());
        try {
          await promisify<undefined>((cb) => {
            sftp.writeFile(probe, "", { mode: 0o600, flag: "wx" }, (error) => {
              cb(error, undefined);
            });
          });
          await promisify<undefined>((cb) => {
            sftp.unlink(probe, (error) => {
              cb(error, undefined);
            });
          });
        } catch (error) {
          return checkResult(this.label, {
            exists: true,
            message: sftpError(error, path, "write to").message,
            code: "permission",
          });
        }
        let freeBytes: number | null = null;
        const ext = (
          sftp as unknown as {
            ext_openssh_statvfs?: (
              p: string,
              cb: (
                error: Error | undefined,
                fs: { bavail: number; frsize: number; bsize: number },
              ) => void,
            ) => void;
          }
        ).ext_openssh_statvfs;
        if (typeof ext === "function") {
          freeBytes = await new Promise<number | null>((resolve) => {
            try {
              ext.call(sftp, path, (error, fs) => {
                resolve(error ? null : fs.bavail * (fs.frsize || fs.bsize));
              });
            } catch {
              resolve(null);
            }
          });
        }
        return checkResult(this.label, {
          ok: true,
          exists: true,
          writable: true,
          freeBytes,
          message: `${path} on ${this.options.connectionLabel} is ready.`,
        });
      });
    } catch (error) {
      return failedCheck(this.label, error);
    }
  }

  async mkdir(): Promise<void> {
    const path = this.options.path;
    await this.session(async (sftp) => {
      const absolute = path.startsWith("/");
      const parts = path.split("/").filter((part) => part !== "");
      let current = absolute ? "" : ".";
      for (const part of parts) {
        current = absolute ? `${current}/${part}` : posix.join(current, part);
        const info = await promisify<SftpStats>((cb) => {
          sftp.stat(current, cb);
        }).catch((error: unknown) => {
          if (sftpCode(error) === SFTP_NO_SUCH_FILE) return null;
          throw sftpError(error, current, "read");
        });
        if (info !== null) {
          if (!info.isDirectory()) {
            throw new StorageError("not_a_folder", `${current} is a file, not a folder.`);
          }
          continue;
        }
        await promisify<undefined>((cb) => {
          sftp.mkdir(current, { mode: 0o700 }, (error) => {
            cb(error, undefined);
          });
        }).catch((error: unknown) => {
          throw sftpError(error, current, "create");
        });
      }
    });
  }

  async put(localPath: string, name: string): Promise<number> {
    const remote = this.file(name);
    const partial = `${remote}.part`;
    const expected = (await stat(localPath)).size;
    return this.session(async (sftp) => {
      try {
        await promisify<undefined>((cb) => {
          sftp.fastPut(localPath, partial, { mode: 0o600 }, (error) => {
            cb(error, undefined);
          });
        });
        const info = await promisify<SftpStats>((cb) => {
          sftp.stat(partial, cb);
        });
        if (info.size !== expected) {
          throw new StorageError(
            "failed",
            "The uploaded file has the wrong size; kept the original.",
          );
        }
        await promisify<undefined>((cb) => {
          sftp.rename(partial, remote, (error) => {
            cb(error, undefined);
          });
        });
        return expected;
      } catch (error) {
        await promisify<undefined>((cb) => {
          sftp.unlink(partial, () => {
            cb(null, undefined);
          });
        });
        throw sftpError(error, this.options.path, "write to");
      }
    });
  }

  async open(name: string): Promise<StoredFile> {
    const remote = this.file(name);
    const connection = await this.options.connect();
    try {
      const sftp = await openSftp(connection.client);
      const info = await promisify<SftpStats>((cb) => {
        sftp.stat(remote, cb);
      }).catch((error: unknown) => {
        throw sftpError(error, remote, "read");
      });
      const stream = sftp.createReadStream(remote);
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        sftp.end();
        connection.close();
      };
      stream.once("close", release);
      stream.once("end", release);
      stream.once("error", release);
      return { stream, size: info.size ?? 0 };
    } catch (error) {
      connection.close();
      throw error;
    }
  }

  async remove(name: string): Promise<void> {
    const remote = this.file(name);
    await this.session(async (sftp) => {
      await promisify<undefined>((cb) => {
        sftp.unlink(remote, (error) => {
          cb(error, undefined);
        });
      }).catch((error: unknown) => {
        if (sftpCode(error) === SFTP_NO_SUCH_FILE) return;
        throw sftpError(error, remote, "delete");
      });
    });
  }
}
