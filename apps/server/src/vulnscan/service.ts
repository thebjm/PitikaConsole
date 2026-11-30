import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { and, desc, eq, inArray, lt, sql } from "drizzle-orm";
import {
  DEFAULT_VULN_SETTINGS,
  VULN_MAX_FINDINGS,
  VULN_MAX_FINDINGS_RETURNED,
  emptySeverityCounts,
  normalizeVulnSettings,
  resolveVulnSelection,
  severityRank,
} from "@pitikaconsole/shared";
import type {
  Device,
  SelectableSeverity,
  UpdateVulnSettingsRequest,
  VulnEngineStatus,
  VulnFinding,
  VulnProfile,
  VulnScan,
  VulnScanDetail,
  VulnScanState,
  VulnScanTarget,
  VulnSettings,
  VulnSeverityCounts,
} from "@pitikaconsole/shared";
import { StartVulnScanRequestSchema } from "@pitikaconsole/shared";
import type { AuditEvent } from "../audit/audit-log.js";
import type { Db } from "../db/index.js";
import { appSettings, vulnFindings, vulnScans } from "../db/schema.js";
import type { VulnScanRow } from "../db/schema.js";
import { HttpError, badRequest, forbidden, notFound } from "../lib/errors.js";
import { nowIso, uuidv7 } from "../lib/ids.js";
import {
  NUCLEI_INSTALL_HINT,
  NucleiDetector,
  buildNucleiArgs,
  nucleiEnv,
  runNuclei,
  templateFolders,
} from "./nuclei.js";
import type { NucleiRun, NucleiSpawner, ParsedFinding } from "./nuclei.js";
import { defaultResolver, resolveTargets, targetLines } from "./targets.js";
import type { HostResolver } from "./targets.js";
import { TemplatesManager } from "./templates.js";

const SETTINGS_KEY = "vulnscan";

export interface VulnActor {
  userId: string;
  username: string;
  role: "admin" | "operator" | "viewer";
  clientIp: string | null;
}

interface StoredOptions {
  severities: SelectableSeverity[];
  tags: string[];
  excludeTags: string[];
  includeIntrusive: boolean;
  rateLimit: number;
  concurrency: number;
  timeoutSeconds: number;
  maxMinutes: number;
}

interface RunningScan {
  run: NucleiRun | null;
  cancelled: boolean;
  stopReason: string | null;
  findings: number;
  clientIp: string | null;
  timer: NodeJS.Timeout | null;
}

/** Not narrowed by control flow: the fields change from callbacks while the engine runs. */
function stopState(record: RunningScan): { cancelled: boolean; stopReason: string | null } {
  return { cancelled: record.cancelled, stopReason: record.stopReason };
}

export interface VulnScanServiceOptions {
  db: Db;
  audit: (event: AuditEvent) => void;
  /** Whether public addresses may be scanned (the discovery switch). */
  allowPublic: () => boolean;
  nucleiPath: string;
  bundledTemplatesDir: string | null;
  /** <dataDir>/vulnscan, or null when the server has no data folder (in-memory tests). */
  workDir: string | null;
  /** Test hooks. */
  spawner?: NucleiSpawner;
  resolver?: HostResolver;
  templates?: TemplatesManager;
  detector?: NucleiDetector;
  maxRunningPerUser?: number;
  maxRunningTotal?: number;
  now?: () => number;
}

const NO_DATA_DIR_HINT = "Vulnerability scans need a data folder (not available in this mode).";

function rowToScan(row: VulnScanRow): VulnScan {
  const options = row.options as StoredOptions;
  const state = row.state as VulnScanState;
  return {
    id: row.id,
    userId: row.userId,
    username: row.username,
    profile: row.profile as VulnProfile,
    severities: options.severities,
    tags: options.tags,
    excludeTags: options.excludeTags,
    includeIntrusive: options.includeIntrusive,
    rateLimit: options.rateLimit,
    concurrency: options.concurrency,
    targets: row.targets as VulnScanTarget[],
    state,
    phase: state !== "running" ? "done" : row.totalRequests > 0 ? "scanning" : "loading",
    percent: row.percent,
    requests: row.requests,
    totalRequests: row.totalRequests,
    counts: { ...emptySeverityCounts(), ...(row.counts as Partial<VulnSeverityCounts>) },
    engineVersion: row.engineVersion,
    templatesVersion: row.templatesVersion,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    error: row.error,
  };
}

/**
 * Vulnerability scans with the Nuclei engine: start / progress / cancel, findings stored in the
 * database, history pruned after the retention period, and the engine's checks (templates).
 */
export class VulnScanService {
  readonly templates: TemplatesManager | null;
  private readonly detector: NucleiDetector | null;
  private readonly running = new Map<string, RunningScan>();
  private readonly now: () => number;
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly options: VulnScanServiceOptions) {
    this.now = options.now ?? Date.now;
    const workDir = options.workDir;
    this.templates =
      options.templates ??
      (workDir === null
        ? null
        : new TemplatesManager({
            bundledDir: options.bundledTemplatesDir,
            workDir,
          }));
    this.detector =
      options.detector ??
      (workDir === null ? null : new NucleiDetector(options.nucleiPath, join(workDir, "home")));
  }

  /** Resolves when start() has cleaned the work folder. */
  ready: Promise<void> = Promise.resolve();

  /** Mark scans the previous process left running, prune old ones, start the hourly prune. */
  start(): void {
    this.options.db
      .update(vulnScans)
      .set({
        state: "interrupted",
        finishedAt: nowIso(this.now()),
        error: "The server stopped while this scan was running",
      })
      .where(eq(vulnScans.state, "running"))
      .run();
    const workDir = this.options.workDir;
    if (workDir !== null) {
      this.ready = (async () => {
        await mkdir(join(workDir, "home"), { recursive: true, mode: 0o700 });
        await rm(join(workDir, "tmp"), { recursive: true, force: true });
        await this.templates?.init();
      })().catch(() => undefined);
    }
    this.prune();
    this.timer = setInterval(() => {
      this.prune();
    }, 60 * 60_000);
    this.timer.unref();
  }

  /** Kill every running engine (shutdown). Their scans end as "interrupted". */
  stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    for (const [id, scan] of this.running) {
      scan.stopReason = "interrupted";
      scan.run?.kill();
      if (scan.timer !== null) clearTimeout(scan.timer);
      this.options.db
        .update(vulnScans)
        .set({
          state: "interrupted",
          finishedAt: nowIso(this.now()),
          error: "The server stopped while this scan was running",
        })
        .where(and(eq(vulnScans.id, id), eq(vulnScans.state, "running")))
        .run();
    }
  }

  // ───────────── Settings and status ─────────────

  settings(): VulnSettings {
    const row = this.options.db
      .select()
      .from(appSettings)
      .where(eq(appSettings.key, SETTINGS_KEY))
      .get();
    return row === undefined ? { ...DEFAULT_VULN_SETTINGS } : normalizeVulnSettings(row.value);
  }

  updateSettings(
    patch: UpdateVulnSettingsRequest,
    userId: string,
  ): { settings: VulnSettings; changed: string[] } {
    const current = this.settings();
    const next = normalizeVulnSettings({ ...current, ...patch });
    const changed = Object.keys(next).filter(
      (key) =>
        JSON.stringify((current as Record<string, unknown>)[key]) !==
        JSON.stringify((next as Record<string, unknown>)[key]),
    );
    const updatedAt = nowIso(this.now());
    this.options.db
      .insert(appSettings)
      .values({ key: SETTINGS_KEY, value: next, updatedAt, updatedBy: userId })
      .onConflictDoUpdate({
        target: appSettings.key,
        set: { value: next, updatedAt, updatedBy: userId },
      })
      .run();
    return { settings: next, changed };
  }

  status(): VulnEngineStatus {
    const settings = this.settings();
    const base = {
      settings,
      allowPublicTargets: this.options.allowPublic(),
      updating: this.templates?.updating ?? false,
    };
    if (this.detector === null || this.templates === null) {
      return {
        ...base,
        available: false,
        hint: NO_DATA_DIR_HINT,
        engineVersion: null,
        templatesVersion: null,
        templatesSource: null,
        templatesInstalledAt: null,
      };
    }
    const engine = this.detector.get();
    const active = this.templates.active();
    const hint = !engine.available
      ? (engine.hint ?? NUCLEI_INSTALL_HINT)
      : active === null
        ? 'The engine is installed but no checks (nuclei-templates) were found. Upload a templates archive, use "Update checks", or set PITIKA_NUCLEI_TEMPLATES_DIR (see docs/VULN_SCAN.md).'
        : null;
    return {
      ...base,
      available: engine.available && active !== null,
      hint,
      engineVersion: engine.version,
      templatesVersion: active?.version ?? null,
      templatesSource: active?.source ?? null,
      templatesInstalledAt: active?.installedAt ?? null,
    };
  }

  // ───────────── Scans ─────────────

  private audit(
    actor: { userId: string; username: string; clientIp: string | null },
    event: Omit<AuditEvent, "userId" | "username" | "clientIp">,
  ) {
    this.options.audit({
      ...event,
      userId: actor.userId,
      username: actor.username,
      clientIp: actor.clientIp,
    });
  }

  /**
   * Start a scan. `device` returns a device the actor may access (it throws 404, audited, when
   * not); the caller supplies it so access rules stay in one place.
   */
  async begin(
    actor: VulnActor,
    body: unknown,
    device: (deviceId: string) => Device,
  ): Promise<VulnScan> {
    if (actor.role === "viewer") throw forbidden();
    const parsed = StartVulnScanRequestSchema.safeParse(body ?? {});
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const path = issue?.path.length ? `${issue.path.join(".")}: ` : "";
      throw badRequest(`${path}${issue?.message ?? "Invalid request"}`, "validation_failed");
    }
    const request = parsed.data;
    const status = this.status();
    if (!status.available || this.templates === null || this.options.workDir === null) {
      throw new HttpError(503, "vuln_unavailable", status.hint ?? NUCLEI_INSTALL_HINT);
    }
    const active = this.templates.active();
    if (active === null) throw new HttpError(503, "vuln_unavailable", status.hint ?? "");
    if (this.templates.updating) {
      throw new HttpError(
        409,
        "vuln_templates_busy",
        "Checks are being updated. Try again shortly.",
      );
    }
    const settings = status.settings;
    if (request.includeIntrusive && !settings.allowIntrusive) {
      throw forbidden(
        "Intrusive checks (DoS, fuzzing, brute force) are switched off. An admin can allow them in the vulnerability scan settings.",
        "vuln_intrusive_disabled",
      );
    }
    const running = [...this.running.keys()];
    const runningRows =
      running.length === 0
        ? []
        : this.options.db.select().from(vulnScans).where(inArray(vulnScans.id, running)).all();
    if (
      runningRows.filter((r) => r.userId === actor.userId).length >=
      (this.options.maxRunningPerUser ?? 1)
    ) {
      throw new HttpError(
        429,
        "vuln_scan_running",
        "You already have a vulnerability scan running. Wait for it or cancel it.",
      );
    }
    if (this.running.size >= (this.options.maxRunningTotal ?? 2)) {
      throw new HttpError(
        429,
        "vuln_scan_busy",
        "Too many vulnerability scans are running. Try again later.",
      );
    }
    const targets = await resolveTargets(request.targets, {
      device,
      resolve: this.options.resolver ?? defaultResolver,
      allowPublic: this.options.allowPublic(),
    });
    if (targets.length === 0) throw badRequest("Nothing to scan", "vuln_target_invalid");
    const selection = resolveVulnSelection(request);
    const options: StoredOptions = {
      ...selection,
      includeIntrusive: request.includeIntrusive,
      rateLimit: request.rateLimit ?? settings.defaultRateLimit,
      concurrency: request.concurrency ?? settings.defaultConcurrency,
      timeoutSeconds: request.timeoutSeconds,
      maxMinutes: request.maxMinutes,
    };
    const id = uuidv7(this.now());
    const row = {
      id,
      userId: actor.userId,
      username: actor.username,
      profile: request.profile,
      options,
      targets,
      state: "running",
      percent: 0,
      requests: 0,
      totalRequests: 0,
      counts: emptySeverityCounts(),
      engineVersion: status.engineVersion,
      templatesVersion: active.version,
      startedAt: nowIso(this.now()),
      finishedAt: null,
      error: null,
    };
    this.options.db.insert(vulnScans).values(row).run();
    const record: RunningScan = {
      run: null,
      cancelled: false,
      stopReason: null,
      findings: 0,
      clientIp: actor.clientIp,
      timer: null,
    };
    this.running.set(id, record);
    this.audit(actor, {
      action: "vulnscan.scan",
      result: "success",
      target: `vulnscan:${id}`,
      detail: {
        scan: id,
        profile: request.profile,
        targets: targets.map((t) =>
          t.deviceId === null ? t.address : `${t.label} (${t.address})`,
        ),
        devices: targets.flatMap((t) => (t.deviceId === null ? [] : [t.deviceId])),
        severities: options.severities,
        tags: options.tags,
        includeIntrusive: options.includeIntrusive,
        rateLimit: options.rateLimit,
        concurrency: options.concurrency,
        templatesVersion: active.version,
        // The request schema only accepts `authorised: true`; recorded so the tick is on file.
        authorised: true,
      },
    });
    void this.run(id, actor, record, targets, options, active.dir);
    return rowToScan({ ...row });
  }

  private async run(
    id: string,
    actor: VulnActor,
    record: RunningScan,
    targets: VulnScanTarget[],
    options: StoredOptions,
    templatesDir: string,
  ): Promise<void> {
    const workDir = this.options.workDir ?? "";
    const started = this.now();
    const counts = emptySeverityCounts();
    let tmp: string | null = null;
    let state: VulnScanState = "failed";
    let error: string | null = null;
    try {
      // Start-up clean-up empties `tmp/`; never let it race with (and delete) this scan's folder.
      await this.ready;
      await mkdir(join(workDir, "tmp"), { recursive: true, mode: 0o700 });
      tmp = await mkdtemp(join(workDir, "tmp", "scan-"));
      const targetsFile = join(tmp, "targets.txt");
      await writeFile(targetsFile, `${targetLines(targets).join("\n")}\n`, { mode: 0o600 });
      const args = buildNucleiArgs({
        templatesDir,
        targetsFile,
        severities: options.severities,
        tags: options.tags,
        excludeTags: options.excludeTags,
        rateLimit: options.rateLimit,
        concurrency: options.concurrency,
        timeoutSeconds: options.timeoutSeconds,
        maxMinutes: options.maxMinutes,
        folders: templateFolders(templatesDir),
      });
      if (record.cancelled) {
        state = "cancelled";
        return;
      }
      const home = join(workDir, "home");
      const run = runNuclei(
        this.options.nucleiPath,
        args,
        {
          cwd: tmp,
          env: nucleiEnv(home),
          ...(this.options.spawner ? { spawner: this.options.spawner } : {}),
        },
        {
          onFinding: (finding) => {
            if (record.findings >= VULN_MAX_FINDINGS) return;
            this.storeFinding(id, finding);
            record.findings += 1;
            counts[finding.severity] += 1;
            this.options.db.update(vulnScans).set({ counts }).where(eq(vulnScans.id, id)).run();
            if (record.findings >= VULN_MAX_FINDINGS && record.stopReason === null) {
              record.stopReason = `Stopped at ${String(VULN_MAX_FINDINGS)} findings`;
              record.run?.kill();
            }
          },
          onStats: (stats) => {
            this.options.db
              .update(vulnScans)
              .set({ percent: stats.percent, requests: stats.requests, totalRequests: stats.total })
              .where(and(eq(vulnScans.id, id), eq(vulnScans.state, "running")))
              .run();
          },
        },
      );
      record.run = run;
      // The engine has its own -max-time; this is the backstop (loading checks takes a while).
      record.timer = setTimeout(
        () => {
          if (record.stopReason === null) {
            record.stopReason = `Stopped: the time limit of ${String(options.maxMinutes)} minutes was reached`;
          }
          run.kill();
        },
        (options.maxMinutes + 10) * 60_000,
      );
      record.timer.unref();
      const result = await run.done;
      // Both are set from timers/callbacks while awaiting; read them fresh.
      const { cancelled, stopReason } = stopState(record);
      if (cancelled) {
        state = "cancelled";
      } else if (stopReason === "interrupted") {
        state = "interrupted";
        error = "The server stopped while this scan was running";
      } else if (stopReason !== null) {
        state = "done";
        error = stopReason;
      } else if (result.code === 0) {
        state = "done";
      } else {
        state = "failed";
        const last = result.stderrTail.filter((l) => /ERR|FTL|error/i.test(l)).slice(-1)[0];
        error =
          `The engine stopped with ${result.code === null ? `signal ${String(result.signal)}` : `exit code ${String(result.code)}`}${last === undefined ? "" : `: ${last}`}`.slice(
            0,
            400,
          );
      }
    } catch (caught) {
      state = "failed";
      error = caught instanceof Error ? caught.message.slice(0, 300) : "Scan failed";
    } finally {
      if (record.timer !== null) clearTimeout(record.timer);
      this.running.delete(id);
      if (tmp !== null) await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
      const finishedAt = nowIso(this.now());
      const set: Partial<VulnScanRow> = { state, finishedAt, error, counts };
      if (state === "done") set.percent = 100;
      if (record.stopReason !== "interrupted") {
        this.options.db.update(vulnScans).set(set).where(eq(vulnScans.id, id)).run();
        this.audit(
          { userId: actor.userId, username: actor.username, clientIp: record.clientIp },
          {
            action: state === "cancelled" ? "vulnscan.scan.cancel" : "vulnscan.scan.finish",
            result: state === "failed" ? "failure" : "success",
            target: `vulnscan:${id}`,
            detail: {
              scan: id,
              state,
              findings: record.findings,
              counts,
              durationSeconds: Math.round((this.now() - started) / 1000),
              ...(error === null ? {} : { error }),
            },
          },
        );
      }
    }
  }

  private storeFinding(scanId: string, finding: ParsedFinding): void {
    this.options.db
      .insert(vulnFindings)
      .values({
        id: uuidv7(this.now()),
        scanId,
        ...finding,
        foundAt: nowIso(this.now()),
      })
      .run();
  }

  private row(actor: VulnActor, id: string): VulnScanRow {
    if (actor.role === "viewer") throw forbidden();
    const row = this.options.db.select().from(vulnScans).where(eq(vulnScans.id, id)).get();
    if (row === undefined || (actor.role !== "admin" && row.userId !== actor.userId)) {
      throw notFound("No such vulnerability scan");
    }
    return row;
  }

  list(actor: VulnActor, limit = 100): VulnScan[] {
    if (actor.role === "viewer") throw forbidden();
    const query = this.options.db.select().from(vulnScans);
    const rows = (actor.role === "admin" ? query : query.where(eq(vulnScans.userId, actor.userId)))
      .orderBy(desc(vulnScans.startedAt), desc(vulnScans.id))
      .limit(limit)
      .all();
    return rows.map(rowToScan);
  }

  findings(scanId: string, limit: number): { items: VulnFinding[]; total: number } {
    const total =
      this.options.db
        .select({ n: sql<number>`count(*)` })
        .from(vulnFindings)
        .where(eq(vulnFindings.scanId, scanId))
        .get()?.n ?? 0;
    const rows = this.options.db
      .select()
      .from(vulnFindings)
      .where(eq(vulnFindings.scanId, scanId))
      .orderBy(
        sql`CASE ${vulnFindings.severity} WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 WHEN 'low' THEN 3 WHEN 'info' THEN 4 ELSE 5 END`,
        vulnFindings.host,
        vulnFindings.templateId,
      )
      .limit(limit)
      .all();
    const items = rows.map((r): VulnFinding => ({
      id: r.id,
      scanId: r.scanId,
      severity: r.severity as VulnFinding["severity"],
      templateId: r.templateId,
      name: r.name,
      type: r.type,
      host: r.host,
      port: r.port,
      matchedAt: r.matchedAt,
      matcherName: r.matcherName,
      cveIds: r.cveIds as string[],
      cweIds: r.cweIds as string[],
      cvssScore: r.cvssScore,
      description: r.description,
      remediation: r.remediation,
      references: r.references as string[],
      tags: r.tags as string[],
      extracted: r.extracted as string[],
      foundAt: r.foundAt,
    }));
    items.sort((a, b) => severityRank(a.severity) - severityRank(b.severity));
    return { items, total };
  }

  get(actor: VulnActor, id: string): VulnScanDetail {
    const scan = rowToScan(this.row(actor, id));
    const { items, total } = this.findings(id, VULN_MAX_FINDINGS_RETURNED);
    return { ...scan, findings: items, findingsTruncated: total > items.length };
  }

  /** A scan with all of its findings (for export). */
  full(actor: VulnActor, id: string): { scan: VulnScan; findings: VulnFinding[] } {
    const scan = rowToScan(this.row(actor, id));
    return { scan, findings: this.findings(id, VULN_MAX_FINDINGS).items };
  }

  cancel(actor: VulnActor, id: string): VulnScan {
    const row = this.row(actor, id);
    const record = this.running.get(id);
    if (record !== undefined && !record.cancelled) {
      record.cancelled = true;
      record.run?.kill();
    }
    return rowToScan(row);
  }

  /** Delete a finished scan and its findings (admins). */
  remove(actor: VulnActor, id: string): void {
    if (actor.role !== "admin") throw forbidden();
    const row = this.row(actor, id);
    if (this.running.has(id)) {
      throw new HttpError(409, "vuln_scan_running", "Cancel the scan before deleting it");
    }
    this.options.db.delete(vulnScans).where(eq(vulnScans.id, row.id)).run();
  }

  /** Delete finished scans older than the retention period. */
  prune(): number {
    const days = this.settings().retentionDays;
    const cutoff = nowIso(this.now() - days * 24 * 60 * 60_000);
    const result = this.options.db
      .delete(vulnScans)
      .where(and(lt(vulnScans.startedAt, cutoff), sql`${vulnScans.state} <> 'running'`))
      .run();
    return result.changes;
  }

  /** For tests: wait until no scan is running. */
  async idle(timeoutMs = 10_000): Promise<void> {
    const until = Date.now() + timeoutMs;
    while (this.running.size > 0 && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
}
