// Nuclei templates: the bundled, read-only set from the image, optionally overridden by a newer
// set an admin downloaded ("Update checks") or uploaded (offline archive). The override lives in
// <dataDir>/vulnscan/templates/current and survives image upgrades; "Use built-in checks" removes
// it again.
import { spawn } from "node:child_process";
import { createWriteStream, existsSync, readdirSync, readFileSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { VULN_TEMPLATES_MAX_UPLOAD_BYTES } from "@pitikaconsole/shared";
import { HttpError, badRequest } from "../lib/errors.js";
import { nowIso } from "../lib/ids.js";
import { NUCLEI_TEMPLATE_FOLDERS } from "./nuclei.js";

const LATEST_RELEASE_API =
  "https://api.github.com/repos/projectdiscovery/nuclei-templates/releases/latest";
const TEMPLATES_ARCHIVE_BASE =
  "https://github.com/projectdiscovery/nuclei-templates/archive/refs/tags";
/** Where GitHub serves (and redirects) release archives from. */
const DOWNLOAD_HOSTS = ["github.com", "codeload.github.com"];

export const TEMPLATES_META_FILE = ".pitika-templates.json";

export type TemplatesSource = "bundled" | "downloaded" | "uploaded";

export interface ActiveTemplates {
  dir: string;
  version: string | null;
  source: TemplatesSource;
  installedAt: string | null;
}

/** Largest unpacked size and entry count accepted from an uploaded archive. */
const MAX_UNPACKED_BYTES = 1024 * 1024 * 1024;
const MAX_ENTRIES = 200_000;

function readMeta(dir: string): { version: string | null; installedAt: string | null } {
  try {
    const data = JSON.parse(readFileSync(join(dir, TEMPLATES_META_FILE), "utf8")) as Record<
      string,
      unknown
    >;
    const version = typeof data.version === "string" ? data.version.slice(0, 40) : null;
    const installedAt = typeof data.installedAt === "string" ? data.installedAt.slice(0, 40) : null;
    return { version, installedAt };
  } catch {
    return { version: null, installedAt: null };
  }
}

/** A templates folder is usable when it holds at least one of the folders scans run. */
export function looksLikeTemplates(dir: string): boolean {
  return NUCLEI_TEMPLATE_FOLDERS.some((folder) => existsSync(join(dir, folder)));
}

/** A version from a name such as "nuclei-templates-10.5.3" or "v10.5.3". */
export function versionFromName(name: string): string | null {
  const match = /v?(\d{1,4}\.\d{1,4}\.\d{1,4})(?!\d|\.\d)/.exec(name);
  return match?.[1] ?? null;
}

export interface CommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export type CommandRunner = (
  binary: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number },
) => Promise<CommandResult>;

/** Run a command without a shell, collecting at most 1 MB of output, killed at the timeout. */
export const defaultCommandRunner: CommandRunner = (binary, args, options) =>
  new Promise((resolve) => {
    const child = spawn(binary, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const cap = 1024 * 1024;
    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < cap) stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < cap) stderr += chunk.toString("utf8");
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, options.timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: `${stderr}${error.message}` });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });

/**
 * Check a tar listing (`tar -tvzf` output, GNU format) before anything is unpacked: regular files
 * and folders only (no links or devices), no absolute paths or "..", bounded size and count.
 * Returns the single top-level folder when every entry sits in one, else null.
 */
export function checkTarListing(verbose: string): { root: string | null; entries: number } {
  const lines = verbose.split("\n").filter((line) => line.trim() !== "");
  if (lines.length === 0) throw badRequest("The archive is empty", "vuln_templates_invalid");
  if (lines.length > MAX_ENTRIES) {
    throw badRequest("The archive has too many files", "vuln_templates_invalid");
  }
  let total = 0;
  const roots = new Set<string>();
  for (const line of lines) {
    const type = line[0];
    if (type !== "-" && type !== "d") {
      throw badRequest(
        "The archive may only contain files and folders (no links or devices)",
        "vuln_templates_invalid",
      );
    }
    // perms owner/group size date time name
    const match = /^\S+\s+\S+\s+(\d+)\s+\S+\s+\S+\s+(.+)$/.exec(line);
    if (match === null) throw badRequest("Unreadable archive", "vuln_templates_invalid");
    total += Number(match[1]);
    const name = match[2] ?? "";
    if (
      name.startsWith("/") ||
      name.split("/").some((part) => part === "..") ||
      // eslint-disable-next-line no-control-regex -- deliberately matching control characters.
      /[\u0000-\u001f\\]/.test(name)
    ) {
      throw badRequest(
        `Unsafe path in the archive: ${name.slice(0, 120)}`,
        "vuln_templates_invalid",
      );
    }
    const first = name.replace(/^\.\//, "").split("/")[0] ?? "";
    if (first !== "") roots.add(first);
  }
  if (total > MAX_UNPACKED_BYTES) {
    throw badRequest("The archive unpacks to more than 1 GB", "vuln_templates_invalid");
  }
  const [only] = roots;
  const root =
    roots.size === 1 && only !== undefined && !looksLikeTemplateFolderName(only) ? only : null;
  return { root, entries: lines.length };
}

const looksLikeTemplateFolderName = (name: string) =>
  (NUCLEI_TEMPLATE_FOLDERS as readonly string[]).includes(name);

/** After unpacking: nothing but files and folders anywhere (belt and braces). */
async function assertPlainTree(dir: string): Promise<void> {
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) break;
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      const info = await lstat(path);
      if (info.isDirectory()) stack.push(path);
      else if (!info.isFile()) {
        throw badRequest("The archive contains links or special files", "vuln_templates_invalid");
      }
    }
  }
}

export interface TemplatesManagerOptions {
  /** Bundled templates (read-only, from the image); null when none. */
  bundledDir: string | null;
  /** <dataDir>/vulnscan */
  workDir: string;
  tarPath?: string;
  /** Test hook for online updates. */
  fetcher?: typeof fetch;
  runner?: CommandRunner;
  now?: () => number;
}

export class TemplatesManager {
  private busy = false;
  private readonly runner: CommandRunner;
  private readonly now: () => number;

  constructor(private readonly options: TemplatesManagerOptions) {
    this.runner = options.runner ?? defaultCommandRunner;
    this.now = options.now ?? Date.now;
  }

  get updating(): boolean {
    return this.busy;
  }

  private get templatesRoot(): string {
    return join(this.options.workDir, "templates");
  }

  private get overrideDir(): string {
    return join(this.templatesRoot, "current");
  }

  /** The templates scans use right now, or null when there are none. */
  active(): ActiveTemplates | null {
    const override = this.overrideDir;
    if (existsSync(override) && looksLikeTemplates(override)) {
      const meta = readMeta(override);
      let source: TemplatesSource = "uploaded";
      try {
        const data = JSON.parse(readFileSync(join(override, TEMPLATES_META_FILE), "utf8")) as {
          source?: unknown;
        };
        if (data.source === "downloaded") source = "downloaded";
      } catch {
        // keep "uploaded"
      }
      return { dir: override, ...meta, source };
    }
    const bundled = this.options.bundledDir;
    if (bundled !== null && existsSync(bundled) && looksLikeTemplates(bundled)) {
      const meta = readMeta(bundled);
      // A folder unpacked by hand (e.g. nuclei-templates-10.5.3) still shows its version.
      const version = meta.version ?? versionFromName(basename(bundled));
      return { dir: bundled, ...meta, version, source: "bundled" };
    }
    return null;
  }

  private async begin(): Promise<string> {
    if (this.busy) {
      throw new HttpError(409, "vuln_templates_busy", "Checks are already being updated");
    }
    this.busy = true;
    try {
      await mkdir(this.templatesRoot, { recursive: true, mode: 0o700 });
      return await mkdtemp(join(this.templatesRoot, "staging-"));
    } catch (error) {
      this.busy = false;
      throw error;
    }
  }

  /** Swap a prepared folder in as the active override. */
  private async install(
    dir: string,
    meta: { version: string | null; source: TemplatesSource },
  ): Promise<ActiveTemplates> {
    if (!looksLikeTemplates(dir)) {
      throw badRequest(
        `No checks found: the archive needs at least one of the folders ${NUCLEI_TEMPLATE_FOLDERS.join(", ")}`,
        "vuln_templates_invalid",
      );
    }
    const installedAt = nowIso(this.now());
    await writeFile(
      join(dir, TEMPLATES_META_FILE),
      JSON.stringify({ version: meta.version, source: meta.source, installedAt }),
      { mode: 0o600 },
    );
    const old = join(this.templatesRoot, `old-${String(this.now())}`);
    if (existsSync(this.overrideDir)) await rename(this.overrideDir, old);
    await rename(dir, this.overrideDir);
    await rm(old, { recursive: true, force: true });
    return { dir: this.overrideDir, version: meta.version, source: meta.source, installedAt };
  }

  private async cleanupStaging(): Promise<void> {
    if (!existsSync(this.templatesRoot)) return;
    for (const name of readdirSync(this.templatesRoot)) {
      if (name.startsWith("staging-") || name.startsWith("old-")) {
        await rm(join(this.templatesRoot, name), { recursive: true, force: true });
      }
    }
  }

  /**
   * Download the newest official nuclei-templates release from GitHub (needs internet access)
   * and install it through the same checks as an uploaded archive. The engine only runs
   * templates carrying ProjectDiscovery's signature (-disable-unsigned-templates), so a tampered
   * download would not run.
   */
  async updateOnline(): Promise<ActiveTemplates> {
    if (this.busy) {
      throw new HttpError(409, "vuln_templates_busy", "Checks are already being updated");
    }
    const fetcher = this.options.fetcher ?? fetch;
    const fail = (reason: string) =>
      new HttpError(
        502,
        "vuln_templates_download_failed",
        `Downloading the checks failed: ${reason}. The server needs internet access to github.com, or use "Upload templates archive" instead.`,
      );
    let tag: string;
    try {
      const latest = await fetcher(LATEST_RELEASE_API, {
        headers: { accept: "application/vnd.github+json", "user-agent": "PitikaConsole" },
        signal: AbortSignal.timeout(30_000),
      });
      if (!latest.ok) throw fail(`GitHub answered ${String(latest.status)}`);
      const data = (await latest.json()) as { tag_name?: unknown };
      if (
        typeof data.tag_name !== "string" ||
        !/^v?\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(data.tag_name)
      ) {
        throw fail("unexpected release information");
      }
      tag = data.tag_name;
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw fail(error instanceof Error ? error.message.slice(0, 120) : "network error");
    }
    const url = `${TEMPLATES_ARCHIVE_BASE}/${tag}.tar.gz`;
    let response: Response;
    try {
      response = await fetcher(url, {
        headers: { "user-agent": "PitikaConsole" },
        signal: AbortSignal.timeout(15 * 60_000),
      });
    } catch (error) {
      throw fail(error instanceof Error ? error.message.slice(0, 120) : "network error");
    }
    const finalHost = (() => {
      try {
        return new URL(response.url || url).hostname;
      } catch {
        return "";
      }
    })();
    if (!response.ok || response.body === null)
      throw fail(`GitHub answered ${String(response.status)}`);
    if (!DOWNLOAD_HOSTS.includes(finalHost)) throw fail(`unexpected download host ${finalHost}`);
    const stream = Readable.fromWeb(response.body);
    return this.installArchive(stream, `nuclei-templates-${tag}.tar.gz`, "downloaded");
  }

  /** Install an uploaded .tar.gz (e.g. nuclei-templates-10.5.3.tar.gz from GitHub releases). */
  upload(stream: Readable, fileName: string | null): Promise<ActiveTemplates> {
    return this.installArchive(stream, fileName, "uploaded");
  }

  private async installArchive(
    stream: Readable,
    fileName: string | null,
    source: TemplatesSource,
  ): Promise<ActiveTemplates> {
    const staging = await this.begin();
    try {
      const archive = join(staging, "upload.tar.gz");
      let size = 0;
      const out = createWriteStream(archive, { mode: 0o600 });
      stream.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > VULN_TEMPLATES_MAX_UPLOAD_BYTES) {
          stream.destroy(
            new HttpError(413, "vuln_templates_too_large", "The archive is larger than 200 MB"),
          );
        }
      });
      await pipeline(stream, out);
      const tar = this.options.tarPath ?? "tar";
      const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", LANG: "C", TZ: "UTC" };
      const listing = await this.runner(tar, ["-tvzf", archive], {
        cwd: staging,
        env,
        timeoutMs: 120_000,
      });
      if (listing.code !== 0) {
        throw badRequest("Not a .tar.gz archive", "vuln_templates_invalid");
      }
      const { root } = checkTarListing(listing.stdout);
      const unpacked = join(staging, "unpacked");
      await mkdir(unpacked, { mode: 0o700 });
      const extract = await this.runner(
        tar,
        ["-xzf", archive, "-C", unpacked, "--no-same-owner", "--no-same-permissions"],
        { cwd: staging, env, timeoutMs: 300_000 },
      );
      if (extract.code !== 0)
        throw badRequest("The archive could not be unpacked", "vuln_templates_invalid");
      await rm(archive, { force: true });
      await assertPlainTree(unpacked);
      const dir = root === null ? unpacked : join(unpacked, root);
      const version =
        (root === null ? null : versionFromName(root)) ??
        (fileName === null ? null : versionFromName(fileName));
      return await this.install(dir, { version, source });
    } finally {
      await rm(staging, { recursive: true, force: true });
      this.busy = false;
    }
  }

  /** Go back to the checks built into the image. */
  async revert(): Promise<void> {
    if (this.busy) {
      throw new HttpError(409, "vuln_templates_busy", "Checks are being updated");
    }
    await rm(this.overrideDir, { recursive: true, force: true });
    await this.cleanupStaging();
  }

  /** Remove half-finished staging folders left by a crash. */
  async init(): Promise<void> {
    await this.cleanupStaging();
  }
}
