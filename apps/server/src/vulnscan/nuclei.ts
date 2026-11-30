// Nuclei engine (MIT, ProjectDiscovery): how PitikaConsole runs it. Safety rules:
// - spawned with an argument array (never a shell), a minimal environment, its own HOME inside
//   the data folder, and a time limit; killed on cancel and on shutdown;
// - targets are server-validated IPv4 addresses (host names are resolved and checked first) and
//   go to the engine in a private file, never on the command line;
// - only the signed official templates run (-dut), only http / network / ssl / javascript /
//   websocket checks (no code, file, headless, DNS or WHOIS templates), no out-of-band callback
//   server (-ni), no update checks (-duc), no request/response bodies in the output (-or);
// - intrusive tags (DoS, fuzzing, brute force...) are excluded unless allowed for the scan.
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { SelectableSeverity, VulnSeverity } from "@pitikaconsole/shared";
import { VULN_SEVERITIES } from "@pitikaconsole/shared";

/** Template folders that may run, in this order (missing ones are skipped). */
export const NUCLEI_TEMPLATE_FOLDERS = [
  "http",
  "network",
  "ssl",
  "javascript",
  "websocket",
] as const;

/** Protocol types never run: local code, local files, a headless browser, public DNS / WHOIS. */
export const NUCLEI_EXCLUDED_TYPES = ["code", "file", "headless", "dns", "whois"] as const;

export const NUCLEI_INSTALL_HINT =
  "Vulnerability scanning needs the Nuclei engine and its checks. They are built into the PitikaConsole Docker image; when running from source, install nuclei and set PITIKA_NUCLEI_PATH and PITIKA_NUCLEI_TEMPLATES_DIR (see docs/VULN_SCAN.md).";

export interface NucleiArgsInput {
  templatesDir: string;
  targetsFile: string;
  severities: readonly SelectableSeverity[];
  tags: readonly string[];
  excludeTags: readonly string[];
  rateLimit: number;
  concurrency: number;
  timeoutSeconds: number;
  maxMinutes: number;
  /** Folders that exist inside templatesDir (see templateFolders). */
  folders: readonly string[];
  statsIntervalSeconds?: number;
}

/** Template folders present in a templates directory. */
export function templateFolders(templatesDir: string): string[] {
  return NUCLEI_TEMPLATE_FOLDERS.filter((folder) => existsSync(join(templatesDir, folder)));
}

/** The engine's argument list. Pure, so it is unit-tested exactly. */
export function buildNucleiArgs(input: NucleiArgsInput): string[] {
  const args: string[] = ["-l", input.targetsFile];
  for (const folder of input.folders) args.push("-t", join(input.templatesDir, folder));
  args.push(
    "-severity",
    input.severities.join(","),
    "-exclude-type",
    NUCLEI_EXCLUDED_TYPES.join(","),
  );
  if (input.tags.length > 0) args.push("-tags", input.tags.join(","));
  if (input.excludeTags.length > 0) args.push("-exclude-tags", input.excludeTags.join(","));
  args.push(
    // Only signed official templates; no out-of-band callbacks; no update checks; no raw bodies.
    "-disable-unsigned-templates",
    "-no-interactsh",
    "-disable-update-check",
    "-omit-raw",
    // Redirects could lead the engine to other hosts than the validated target.
    "-disable-redirects",
    "-jsonl",
    "-silent",
    "-no-color",
    "-stats",
    "-stats-json",
    "-stats-interval",
    String(input.statsIntervalSeconds ?? 5),
    "-rate-limit",
    String(input.rateLimit),
    "-concurrency",
    String(input.concurrency),
    "-bulk-size",
    String(Math.max(1, Math.min(input.concurrency, 25))),
    "-timeout",
    String(input.timeoutSeconds),
    "-retries",
    "1",
    "-max-host-error",
    "30",
    "-max-time",
    `${String(input.maxMinutes)}m`,
  );
  return args;
}

// ───────────── Output parsing ─────────────

export interface ParsedFinding {
  severity: VulnSeverity;
  templateId: string;
  name: string;
  type: string;
  host: string;
  port: number | null;
  matchedAt: string;
  matcherName: string | null;
  cveIds: string[];
  cweIds: string[];
  cvssScore: number | null;
  description: string | null;
  remediation: string | null;
  references: string[];
  tags: string[];
  extracted: string[];
}

const str = (value: unknown, max: number): string | null => {
  if (typeof value !== "string") return null;
  // Control characters (except tab / newline) are dropped: these end up in reports.
  // eslint-disable-next-line no-control-regex -- deliberately matching control characters.
  const clean = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim();
  return clean === "" ? null : clean.slice(0, max);
};

const list = (value: unknown, maxItems: number, maxLength: number): string[] => {
  const items = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
  const result: string[] = [];
  for (const item of items) {
    const text = str(item, maxLength);
    if (text !== null && !result.includes(text)) result.push(text);
    if (result.length >= maxItems) break;
  }
  return result;
};

const obj = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/** One JSONL result line from the engine; null for anything that isn't a finding. */
export function parseFindingLine(line: string): ParsedFinding | null {
  const text = line.trim();
  if (!text.startsWith("{")) return null;
  let data: Record<string, unknown>;
  try {
    data = obj(JSON.parse(text));
  } catch {
    return null;
  }
  const templateId = str(data["template-id"], 200);
  if (templateId === null) return null;
  const info = obj(data.info);
  const classification = obj(info.classification);
  const severityText = (str(info.severity, 20) ?? "unknown").toLowerCase();
  const severity = (VULN_SEVERITIES as readonly string[]).includes(severityText)
    ? (severityText as VulnSeverity)
    : "unknown";
  const portText = str(data.port, 10);
  const port = portText !== null && /^\d{1,5}$/.test(portText) ? Number(portText) : null;
  const cvss = classification["cvss-score"];
  const cvssScore =
    typeof cvss === "number" && Number.isFinite(cvss) && cvss >= 0 && cvss <= 10 ? cvss : null;
  return {
    severity,
    templateId,
    name: str(info.name, 300) ?? templateId,
    type: str(data.type, 30) ?? "unknown",
    host: str(data.ip, 100) ?? str(data.host, 200) ?? "",
    port: port !== null && port >= 1 && port <= 65535 ? port : null,
    matchedAt: str(data["matched-at"], 1000) ?? str(data.url, 1000) ?? "",
    matcherName: str(data["matcher-name"], 200),
    cveIds: list(classification["cve-id"], 20, 40)
      .map((id) => id.toUpperCase())
      .filter((id) => /^CVE-\d{4}-\d{3,}$/.test(id)),
    cweIds: list(classification["cwe-id"], 20, 40)
      .map((id) => id.toUpperCase())
      .filter((id) => /^CWE-\d+$/.test(id)),
    cvssScore,
    description: str(info.description, 4000),
    remediation: str(info.remediation, 4000),
    references: list(info.reference, 20, 500).filter((ref) => /^https?:\/\//i.test(ref)),
    tags: list(info.tags, 30, 50).map((t) => t.toLowerCase()),
    extracted: list(data["extracted-results"], 10, 200),
  };
}

export interface ParsedStats {
  percent: number;
  requests: number;
  total: number;
  matched: number;
}

const num = (value: unknown): number | null => {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
};

/** One -stats-json line (stderr); null for log lines. */
export function parseStatsLine(line: string): ParsedStats | null {
  const text = line.trim();
  if (!text.startsWith("{") || !text.includes('"percent"')) return null;
  try {
    const data = obj(JSON.parse(text));
    const percent = num(data.percent);
    if (percent === null) return null;
    return {
      percent: Math.min(100, percent),
      requests: num(data.requests) ?? 0,
      total: num(data.total) ?? 0,
      matched: num(data.matched) ?? 0,
    };
  } catch {
    return null;
  }
}

// ───────────── Engine detection ─────────────

export interface NucleiAvailability {
  available: boolean;
  version: string | null;
  hint: string | null;
}

/** Minimal environment for every engine run: its own HOME, nothing inherited but PATH. */
export function nucleiEnv(home: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_CACHE_HOME: join(home, ".cache"),
    LANG: "C.UTF-8",
    // Keep the engine from fetching templates on its own.
    DISABLE_NUCLEI_TEMPLATES_PUBLIC_DOWNLOAD: "true",
    DISABLE_NUCLEI_TEMPLATES_GITHUB_DOWNLOAD: "true",
    DISABLE_NUCLEI_TEMPLATES_GITLAB_DOWNLOAD: "true",
    DISABLE_NUCLEI_TEMPLATES_AWS_DOWNLOAD: "true",
    DISABLE_NUCLEI_TEMPLATES_AZURE_DOWNLOAD: "true",
  };
}

/** Detects the engine (cached; re-checked every 30 s while missing, so no restart after install). */
export class NucleiDetector {
  private cached: NucleiAvailability | null = null;
  private checkedAt = 0;

  constructor(
    private readonly binary: string,
    private readonly home: string,
    private readonly now: () => number = Date.now,
  ) {}

  get(): NucleiAvailability {
    if (this.cached !== null && (this.cached.available || this.now() - this.checkedAt < 30_000)) {
      return this.cached;
    }
    this.checkedAt = this.now();
    const run = spawnSync(this.binary, ["-version", "-disable-update-check", "-no-color"], {
      env: nucleiEnv(this.home),
      cwd: this.home,
      timeout: 20_000,
      encoding: "utf8",
    });
    const output = `${run.stdout}${run.stderr}`;
    const match = /Engine Version:\s*v?([0-9][0-9A-Za-z.+-]{0,30})/.exec(output);
    if (run.error !== undefined || match === null) {
      this.cached = { available: false, version: null, hint: NUCLEI_INSTALL_HINT };
      return this.cached;
    }
    this.cached = { available: true, version: match[1] ?? null, hint: null };
    return this.cached;
  }
}

// ───────────── Running ─────────────

export interface NucleiRunHandlers {
  onFinding: (finding: ParsedFinding) => void;
  onStats: (stats: ParsedStats) => void;
}

export interface NucleiRun {
  /** Resolves with the exit code (null when killed by a signal) and the last stderr lines. */
  done: Promise<{ code: number | null; signal: NodeJS.Signals | null; stderrTail: string[] }>;
  kill: () => void;
}

export type NucleiSpawner = (
  binary: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
) => ChildProcess;

export const defaultSpawner: NucleiSpawner = (binary, args, options) =>
  spawn(binary, args, { ...options, stdio: ["ignore", "pipe", "pipe"], detached: false });

/** Start the engine and stream its findings and progress. */
export function runNuclei(
  binary: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; spawner?: NucleiSpawner },
  handlers: NucleiRunHandlers,
): NucleiRun {
  const child = (options.spawner ?? defaultSpawner)(binary, args, {
    cwd: options.cwd,
    env: options.env,
  });
  const tail: string[] = [];
  let killTimer: NodeJS.Timeout | null = null;
  if (child.stdout !== null) {
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on("line", (line) => {
      if (line.length > 256 * 1024) return;
      const finding = parseFindingLine(line);
      if (finding !== null) handlers.onFinding(finding);
    });
  }
  if (child.stderr !== null) {
    const lines = createInterface({ input: child.stderr, crlfDelay: Infinity });
    lines.on("line", (line) => {
      const stats = parseStatsLine(line);
      if (stats !== null) {
        handlers.onStats(stats);
        return;
      }
      const clean = line.replace(/\s+/g, " ").trim().slice(0, 300);
      if (clean !== "") {
        tail.push(clean);
        if (tail.length > 10) tail.shift();
      }
    });
  }
  const done = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
    stderrTail: string[];
  }>((resolve) => {
    let settled = false;
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      if (killTimer !== null) clearTimeout(killTimer);
      resolve({ code, signal, stderrTail: [...tail] });
    };
    child.once("error", (error) => {
      tail.push(error.message.slice(0, 300));
      finish(null, null);
    });
    child.once("close", (code, signal) => {
      finish(code, signal);
    });
  });
  return {
    done,
    kill: () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }, 5000);
      killTimer.unref();
    },
  };
}
