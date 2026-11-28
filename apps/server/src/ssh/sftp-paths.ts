import { posix } from "node:path";
import {
  SFTP_MAX_PATH_LENGTH,
  hasControlCharacters,
  isValidRemoteName,
} from "@pitikaconsole/shared";
import { badRequest } from "../lib/errors.js";

/**
 * Turn a user-supplied remote path into a normalised absolute POSIX path.
 *
 * - "~" and "~/…" expand to the SSH user's home directory, relative paths resolve against it.
 * - "." and ".." segments are collapsed, repeated and trailing slashes removed.
 * - Control characters (NUL, newlines, escape sequences) are refused, so a path can never smuggle
 *   bytes into the SFTP request or the audit log.
 *
 * There is no chroot: the SSH account's own permissions on the device decide what it may read or
 * change, exactly as with a normal SFTP client.
 */
export function sanitizeRemotePath(input: string, home: string): string {
  if (typeof input !== "string" || input.length === 0) throw badRequest("A path is required");
  if (input.length > SFTP_MAX_PATH_LENGTH) throw badRequest("Path is too long");
  if (hasControlCharacters(input)) throw badRequest("Paths cannot contain control characters");
  const base = home.startsWith("/") ? home : `/${home}`;
  let path = input;
  if (path === "~") path = base;
  else if (path.startsWith("~/")) path = posix.join(base, path.slice(2));
  else if (!path.startsWith("/")) path = posix.join(base, path);
  let normalized = posix.normalize(path);
  if (normalized.length > 1) normalized = normalized.replace(/\/+$/, "");
  return normalized === "" ? "/" : normalized;
}

/** A single new file or folder name (no slashes, not "." or ".."). */
export function sanitizeRemoteName(name: unknown): string {
  if (typeof name !== "string" || !isValidRemoteName(name)) {
    throw badRequest("Enter a file or folder name without slashes", "invalid_name");
  }
  return name;
}

/** Format Unix mode bits as "rwxr-xr-x" (the type bits are ignored). */
export function permissionString(mode: number | undefined): string | null {
  if (mode === undefined) return null;
  const flags = ["r", "w", "x"];
  let out = "";
  for (let shift = 8; shift >= 0; shift -= 1) {
    out += (mode >> shift) & 1 ? (flags[(8 - shift) % 3] ?? "-") : "-";
  }
  return out;
}

const S_IFMT = 0o170000;
const S_IFDIR = 0o040000;
const S_IFREG = 0o100000;
const S_IFLNK = 0o120000;

export function entryTypeOf(mode: number | undefined): "file" | "directory" | "symlink" | "other" {
  if (mode === undefined) return "other";
  const type = mode & S_IFMT;
  if (type === S_IFDIR) return "directory";
  if (type === S_IFREG) return "file";
  if (type === S_IFLNK) return "symlink";
  return "other";
}

/** Safe value for a Content-Disposition filename (RFC 6266 with an RFC 5987 UTF-8 form). */
export function contentDisposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}
