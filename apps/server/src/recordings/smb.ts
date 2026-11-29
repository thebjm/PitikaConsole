// SMB (Windows share / NAS) storage through Samba's smbclient. Chosen over the JavaScript SMB
// libraries, which are unmaintained and lack SMB3 encryption. Safety rules:
// - spawned with an argument array (no shell), a minimal environment and a time limit;
// - the username/password go in a temporary auth file (mode 0600, private temp folder) that is
//   deleted right after the run — never on the command line, in the environment or in logs;
// - every path in an smbclient command is validated (no quotes, ";" or control characters) and
//   quoted; file names are always server-chosen recording names.
import { spawn, spawnSync } from "node:child_process";
import { createReadStream } from "node:fs";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StorageCheckResult } from "@pitikaconsole/shared";
import type { StorageAdapter, StoredFile } from "./storage.js";
import {
  StorageError,
  assertRecordingName,
  checkResult,
  failedCheck,
  probeName,
} from "./storage.js";

export interface SmbAvailability {
  available: boolean;
  hint: string | null;
  /** Flag that requires encryption: "--client-protection=encrypt" (Samba 4.15+) or "-e". */
  encryptFlag: string;
  version: string | null;
}

export const SMBCLIENT_INSTALL_HINT =
  "SMB storage needs Samba's smbclient on the PitikaConsole server. Install it once: sudo apt install smbclient";

/** Detects smbclient (cached; re-checked every 30 s while missing, so no restart after installing). */
export class SmbClientDetector {
  private cached: SmbAvailability | null = null;
  private checkedAt = 0;

  constructor(
    private readonly binary: string,
    private readonly now: () => number = Date.now,
  ) {}

  get(): SmbAvailability {
    if (this.cached !== null && (this.cached.available || this.now() - this.checkedAt < 30_000)) {
      return this.cached;
    }
    this.checkedAt = this.now();
    const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", LANG: "C", LC_ALL: "C" };
    const version = spawnSync(this.binary, ["--version"], { env, timeout: 5000, encoding: "utf8" });
    if (version.error !== undefined || version.status !== 0) {
      this.cached = {
        available: false,
        hint: SMBCLIENT_INSTALL_HINT,
        encryptFlag: "-e",
        version: null,
      };
      return this.cached;
    }
    const help = spawnSync(this.binary, ["--help"], { env, timeout: 5000, encoding: "utf8" });
    const helpText = `${help.stdout}${help.stderr}`;
    this.cached = {
      available: true,
      hint: null,
      encryptFlag: helpText.includes("client-protection") ? "--client-protection=encrypt" : "-e",
      version: version.stdout.trim().slice(0, 80) || null,
    };
    return this.cached;
  }
}

export interface SmbLogin {
  username: string;
  password: string;
}

export interface SmbStorageOptions {
  host: string;
  port: number;
  share: string;
  /** "/"-separated, already validated; "" = top of the share. */
  folder: string;
  domain: string;
  encrypt: boolean;
  binary: string;
  timeoutMs: number;
  detector: SmbClientDetector;
  /** Reads the vault credential just before each run (throws StorageError when locked). */
  login: () => SmbLogin;
}

// eslint-disable-next-line no-control-regex
const UNSAFE = /["\u0000-\u001f\u007f;]/;

/** Quote one smbclient argument after refusing anything that could break out of the quotes. */
export function smbQuote(value: string): string {
  if (UNSAFE.test(value)) {
    throw new StorageError(
      "config_invalid",
      "A path contains a character smbclient cannot take safely.",
    );
  }
  return `"${value}"`;
}

const LS_LINE =
  /^\s+(.+?)\s+([A-Za-z]*)\s+(\d+)\s+\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4}\s*$/;
const FREE_LINE = /(\d+)\s+blocks of size\s+(\d+)\.\s+(\d+)\s+blocks available/;

export interface SmbLsEntry {
  name: string;
  attributes: string;
  size: number;
}

export function parseSmbLs(output: string): { entries: SmbLsEntry[]; freeBytes: number | null } {
  const entries: SmbLsEntry[] = [];
  let freeBytes: number | null = null;
  for (const line of output.split("\n")) {
    const free = FREE_LINE.exec(line);
    if (free) {
      freeBytes = Number(free[3]) * Number(free[2]);
      continue;
    }
    const match = LS_LINE.exec(line);
    if (match) {
      entries.push({ name: match[1] ?? "", attributes: match[2] ?? "", size: Number(match[3]) });
    }
  }
  return { entries, freeBytes };
}

interface RunResult {
  output: string;
  code: number | null;
}

export class SmbStorage implements StorageAdapter {
  readonly type = "smb" as const;
  readonly label: string;

  constructor(private readonly options: SmbStorageOptions) {
    const folder = options.folder === "" ? "" : `\\${options.folder.replace(/\//g, "\\")}`;
    this.label = `\\\\${options.host}\\${options.share}${folder}`;
  }

  /** "Recordings\Pitika\<name>" inside the share. */
  private remote(name?: string): string {
    const parts = this.options.folder === "" ? [] : this.options.folder.split("/");
    if (name !== undefined) parts.push(name);
    return parts.join("\\");
  }

  private explain(output: string, password: string): StorageError | null {
    const status = /NT_STATUS_[A-Z_]+/.exec(output)?.[0] ?? null;
    const connectFailed = /Connection to .* failed|Error connecting to|failed \(Error/.test(output);
    if (status === null && !connectFailed) return null;
    const where = this.label;
    if (
      status !== null &&
      /LOGON_FAILURE|WRONG_PASSWORD|ACCOUNT_DISABLED|ACCOUNT_LOCKED_OUT|PASSWORD_EXPIRED|ACCOUNT_RESTRICTION/.test(
        status,
      )
    ) {
      return new StorageError(
        "auth_failed",
        `${where} refused the username or password (${status}).`,
      );
    }
    if (status === "NT_STATUS_BAD_NETWORK_NAME") {
      return new StorageError(
        "not_found",
        `The share "${this.options.share}" was not found on ${this.options.host}.`,
      );
    }
    if (
      status !== null &&
      /OBJECT_NAME_NOT_FOUND|OBJECT_PATH_NOT_FOUND|NO_SUCH_FILE|NOT_FOUND/.test(status)
    ) {
      return new StorageError(
        "not_found",
        `The folder does not exist on ${where} yet. Use “Create folder”.`,
      );
    }
    if (status === "NT_STATUS_OBJECT_NAME_COLLISION") {
      return new StorageError("failed", "NT_STATUS_OBJECT_NAME_COLLISION");
    }
    if (
      this.options.encrypt &&
      (/encrypt/i.test(output) ||
        status === "NT_STATUS_NOT_SUPPORTED" ||
        status === "NT_STATUS_INVALID_NETWORK_RESPONSE")
    ) {
      return new StorageError(
        "encryption",
        `${where} did not accept SMB3 encryption${status ? ` (${status})` : ""}. Turn off “Require SMB3 encryption” only for an old NAS on a network you trust.`,
      );
    }
    if (status === "NT_STATUS_ACCESS_DENIED") {
      return new StorageError("permission", `The share login has no permission for ${where}.`);
    }
    if (status === "NT_STATUS_DISK_FULL") {
      return new StorageError("failed", `${where} is full.`);
    }
    if (
      connectFailed ||
      (status !== null &&
        /HOST_UNREACHABLE|NETWORK_UNREACHABLE|IO_TIMEOUT|CONNECTION_REFUSED|CONNECTION_RESET|PORT_UNREACHABLE|UNSUCCESSFUL/.test(
          status,
        ))
    ) {
      return new StorageError(
        "unreachable",
        `Could not reach ${this.options.host}:${String(this.options.port)}${status ? ` (${status})` : ""}.`,
      );
    }
    const safe = (status ?? "error").replaceAll(password, "***");
    return new StorageError("failed", `smbclient failed on ${where} (${safe}).`);
  }

  /** Run smbclient with the given commands; throws StorageError on any reported failure. */
  private async run(commands: string[], allow: string[] = []): Promise<string> {
    const availability = this.options.detector.get();
    if (!availability.available) throw new StorageError("smb_missing", SMBCLIENT_INSTALL_HINT);
    const login = this.options.login();
    if (/[\r\n\0]/.test(login.username) || /[\r\n\0]/.test(login.password)) {
      throw new StorageError(
        "config_invalid",
        "The SMB username or password contains a line break.",
      );
    }
    const dir = await mkdtemp(join(tmpdir(), "pitika-smb-"));
    try {
      const authFile = join(dir, "auth");
      const lines = [`username = ${login.username}`, `password = ${login.password}`];
      if (this.options.domain !== "") lines.push(`domain = ${this.options.domain}`);
      await writeFile(authFile, `${lines.join("\n")}\n`, { mode: 0o600, flag: "wx" });
      const ipv6 = this.options.host.includes(":");
      const args = [
        `//${ipv6 ? "pitika-nas" : this.options.host}/${this.options.share}`,
        ...(ipv6 ? ["-I", this.options.host] : []),
        "-A",
        authFile,
        "-p",
        String(this.options.port),
        "-m",
        "SMB3",
        ...(this.options.encrypt ? [availability.encryptFlag] : []),
        "-c",
        commands.join("; "),
      ];
      const result = await this.spawn(args, dir);
      const error = this.explain(result.output, login.password);
      if (error !== null) {
        if (allow.some((code) => result.output.includes(code))) return result.output;
        throw error;
      }
      if (result.code !== 0) {
        throw new StorageError(
          "failed",
          `smbclient exited with code ${String(result.code)} on ${this.label}.`,
        );
      }
      return result.output;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  private spawn(args: string[], home: string): Promise<RunResult> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.options.binary, args, {
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, LANG: "C", LC_ALL: "C" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      const chunks: Buffer[] = [];
      let size = 0;
      const take = (data: Buffer) => {
        if (size > 256 * 1024) return;
        size += data.length;
        chunks.push(data);
      };
      child.stdout.on("data", take);
      child.stderr.on("data", take);
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
      }, this.options.timeoutMs);
      child.once("error", (error) => {
        clearTimeout(timer);
        reject(
          (error as NodeJS.ErrnoException).code === "ENOENT"
            ? new StorageError("smb_missing", SMBCLIENT_INSTALL_HINT)
            : new StorageError("failed", "Could not start smbclient."),
        );
      });
      child.once("close", (code, signal) => {
        clearTimeout(timer);
        if (signal === "SIGKILL") {
          reject(
            new StorageError("unreachable", `smbclient did not finish in time (${this.label}).`),
          );
          return;
        }
        resolve({ output: Buffer.concat(chunks).toString("utf8"), code });
      });
    });
  }

  async check(): Promise<StorageCheckResult> {
    try {
      const folder = this.remote();
      const listing = await this.run([folder === "" ? "ls" : `ls ${smbQuote(folder)}`]);
      const parsed = parseSmbLs(listing);
      if (folder !== "") {
        const last = folder.split("\\").at(-1) ?? "";
        const entry = parsed.entries.find((e) => e.name === last);
        if (entry !== undefined && !entry.attributes.includes("D")) {
          return checkResult(this.label, {
            message: `${this.label} is a file, not a folder.`,
            code: "not_a_folder",
          });
        }
      }
      // Write probe: upload an empty file, then delete it.
      const dir = await mkdtemp(join(tmpdir(), "pitika-smbp-"));
      const name = probeName();
      try {
        const local = join(dir, name);
        await writeFile(local, "", { mode: 0o600 });
        await this.run([`put ${smbQuote(local)} ${smbQuote(this.remote(name))}`]);
        await this.run([`del ${smbQuote(this.remote(name))}`]);
      } catch (error) {
        const reason = error instanceof StorageError ? error : null;
        return checkResult(this.label, {
          exists: true,
          message: reason?.message ?? "Could not write to the share.",
          code: reason?.code === "not_found" ? "permission" : (reason?.code ?? "failed"),
        });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
      return checkResult(this.label, {
        ok: true,
        exists: true,
        writable: true,
        freeBytes: parsed.freeBytes,
        message: `${this.label} is ready${this.options.encrypt ? " (SMB3 encryption required)" : ""}.`,
      });
    } catch (error) {
      if (error instanceof StorageError && error.code === "not_found") {
        return checkResult(this.label, { message: error.message, code: "not_found" });
      }
      return failedCheck(this.label, error);
    }
  }

  async mkdir(): Promise<void> {
    const parts = this.options.folder === "" ? [] : this.options.folder.split("/");
    for (let i = 1; i <= parts.length; i += 1) {
      const path = parts.slice(0, i).join("\\");
      await this.run([`mkdir ${smbQuote(path)}`], ["NT_STATUS_OBJECT_NAME_COLLISION"]);
    }
    // Confirms the folder is there (throws not_found otherwise).
    await this.run([parts.length === 0 ? "ls" : `ls ${smbQuote(this.remote())}`]);
  }

  async put(localPath: string, name: string): Promise<number> {
    assertRecordingName(name);
    const expected = (await stat(localPath)).size;
    const partial = this.remote(`${name}.part`);
    try {
      await this.run([`put ${smbQuote(localPath)} ${smbQuote(partial)}`]);
      const listing = parseSmbLs(await this.run([`ls ${smbQuote(partial)}`]));
      const size = listing.entries.find((e) => e.name === `${name}.part`)?.size;
      if (size !== expected) {
        throw new StorageError(
          "failed",
          "The uploaded file has the wrong size; kept the original.",
        );
      }
      await this.run([`rename ${smbQuote(partial)} ${smbQuote(this.remote(name))}`]);
      return expected;
    } catch (error) {
      await this.run([`del ${smbQuote(partial)}`]).catch(() => undefined);
      throw error;
    }
  }

  async open(name: string): Promise<StoredFile> {
    assertRecordingName(name);
    const dir = await mkdtemp(join(tmpdir(), "pitika-smbg-"));
    try {
      const local = join(dir, name);
      await this.run([`get ${smbQuote(this.remote(name))} ${smbQuote(local)}`]);
      const info = await stat(local);
      const stream = createReadStream(local);
      let removed = false;
      const cleanup = () => {
        if (removed) return;
        removed = true;
        void rm(dir, { recursive: true, force: true });
      };
      stream.once("close", cleanup);
      stream.once("error", cleanup);
      return { stream, size: info.size };
    } catch (error) {
      await rm(dir, { recursive: true, force: true });
      throw error;
    }
  }

  async remove(name: string): Promise<void> {
    assertRecordingName(name);
    await this.run(
      [`del ${smbQuote(this.remote(name))}`],
      [
        "NT_STATUS_NO_SUCH_FILE",
        "NT_STATUS_OBJECT_NAME_NOT_FOUND",
        "NT_STATUS_OBJECT_PATH_NOT_FOUND",
      ],
    );
  }
}
