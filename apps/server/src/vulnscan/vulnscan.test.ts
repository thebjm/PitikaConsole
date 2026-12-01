import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Device, VulnEngineStatus, VulnScan, VulnScanDetail } from "@pitikaconsole/shared";
import { resolveVulnSelection } from "@pitikaconsole/shared";
import type { AuditEntry } from "@pitikaconsole/shared";
import { notFound } from "../lib/errors.js";
import { fakeNuclei, sampleFinding } from "../test/fake-nuclei.js";
import type { FakeNuclei } from "../test/fake-nuclei.js";
import type { TestClient } from "../test/helpers.js";
import { FakeClock, login, setupAdmin, testApp } from "../test/helpers.js";
import { buildNucleiArgs, parseFindingLine, parseStatsLine } from "./nuclei.js";
import { findingsCsv, scanHtml } from "./report.js";
import { resolveTargets, targetLines } from "./targets.js";
import { TemplatesManager, checkTarListing, versionFromName } from "./templates.js";
import { vulnScans } from "../db/schema.js";

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

const tempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanup.push(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
};

describe("engine arguments", () => {
  it("builds a fixed, shell-free argument list with the safety switches", () => {
    const args = buildNucleiArgs({
      templatesDir: "/opt/nuclei/templates",
      targetsFile: "/data/vulnscan/tmp/scan-1/targets.txt",
      severities: ["critical", "high"],
      tags: [],
      excludeTags: ["dos", "fuzz"],
      rateLimit: 50,
      concurrency: 10,
      timeoutSeconds: 6,
      maxMinutes: 120,
      folders: ["http", "network"],
    });
    expect(args.slice(0, 6)).toEqual([
      "-l",
      "/data/vulnscan/tmp/scan-1/targets.txt",
      "-t",
      "/opt/nuclei/templates/http",
      "-t",
      "/opt/nuclei/templates/network",
    ]);
    const value = (flag: string) => args[args.indexOf(flag) + 1];
    expect(value("-severity")).toBe("critical,high");
    expect(value("-exclude-tags")).toBe("dos,fuzz");
    expect(value("-exclude-type")).toBe("code,file,headless,dns,whois");
    expect(value("-rate-limit")).toBe("50");
    expect(value("-concurrency")).toBe("10");
    expect(value("-max-time")).toBe("120m");
    for (const flag of [
      "-disable-unsigned-templates",
      "-no-interactsh",
      "-disable-update-check",
      "-omit-raw",
      "-disable-redirects",
      "-jsonl",
      "-stats-json",
    ]) {
      expect(args).toContain(flag);
    }
    expect(args).not.toContain("-tags");
    expect(args).not.toContain("-code");
    expect(args).not.toContain("-headless");
  });

  it("resolves profiles and always leaves out intrusive tags unless included", () => {
    expect(resolveVulnSelection({ profile: "quick" })).toMatchObject({
      severities: ["critical", "high"],
      tags: [],
    });
    const quick = resolveVulnSelection({ profile: "quick" });
    expect(quick.excludeTags).toEqual(expect.arrayContaining(["dos", "fuzz", "intrusive"]));
    const custom = resolveVulnSelection({
      profile: "custom",
      severities: ["low", "critical"],
      tags: ["cve", "dos"],
    });
    expect(custom.severities).toEqual(["critical", "low"]);
    expect(custom.tags).toEqual(["cve"]);
    const intrusive = resolveVulnSelection({
      profile: "custom",
      tags: ["dos"],
      includeIntrusive: true,
    });
    expect(intrusive.tags).toEqual(["dos"]);
    expect(intrusive.excludeTags).not.toContain("dos");
  });
});

describe("engine output parsing", () => {
  it("parses a JSONL finding, normalising ids and dropping unsafe references", () => {
    const finding = parseFindingLine(JSON.stringify(sampleFinding()));
    expect(finding).toMatchObject({
      severity: "critical",
      templateId: "CVE-2021-41773",
      host: "192.168.60.10",
      port: 80,
      cveIds: ["CVE-2021-41773"],
      cweIds: ["CWE-22"],
      cvssScore: 9.8,
      references: ["https://nvd.nist.gov/vuln/detail/CVE-2021-41773"],
      remediation: "Upgrade to 2.4.51 or later.",
    });
  });

  it("ignores log lines, broken JSON and lines without a template id", () => {
    expect(parseFindingLine("[INF] Templates loaded")).toBeNull();
    expect(parseFindingLine("{not json")).toBeNull();
    expect(parseFindingLine(JSON.stringify({ info: {} }))).toBeNull();
    expect(
      parseFindingLine(JSON.stringify(sampleFinding({ info: { severity: "weird" } })))?.severity,
    ).toBe("unknown");
  });

  it("reads -stats-json progress lines", () => {
    expect(
      parseStatsLine(
        '{"duration":"0:00:50","errors":"435","hosts":"2","matched":"0","percent":"27","requests":"7418","rps":"147","templates":"6800","total":"27440"}',
      ),
    ).toEqual({ percent: 27, requests: 7418, total: 27440, matched: 0 });
    expect(parseStatsLine("[WRN] something")).toBeNull();
  });
});

const device = (overrides: Partial<Device> = {}): Device => ({
  id: "00000000-0000-7000-8000-0000000000d1",
  name: "web-01",
  host: "192.168.60.10",
  tags: [],
  groupId: null,
  osType: "linux",
  notes: null,
  favorite: false,
  createdAt: "2026-11-29T00:00:00.000Z",
  updatedAt: "2026-11-29T00:00:00.000Z",
  connections: [
    {
      id: "00000000-0000-7000-8000-0000000000c1",
      deviceId: "00000000-0000-7000-8000-0000000000d1",
      protocol: "ssh",
      port: 22,
      credentialId: null,
      signIn: "shared",
      adUsernameFormat: null,
      adDomain: null,
      options: {},
      createdAt: "2026-11-29T00:00:00.000Z",
    },
  ],
  ...overrides,
});

describe("targets", () => {
  const deps = (over: Partial<Parameters<typeof resolveTargets>[1]> = {}) => ({
    device: () => device(),
    resolve: () => Promise.resolve(["192.168.60.10"]),
    allowPublic: false,
    ...over,
  });

  it("uses device ports, merges duplicates and writes address and address:port lines", async () => {
    const targets = await resolveTargets(
      [
        { kind: "device", deviceId: device().id },
        { kind: "address", host: "192.168.60.10", ports: [80, 22] },
        { kind: "address", host: "10.0.0.5", ports: [] },
      ],
      deps(),
    );
    expect(targets).toEqual([
      { label: "web-01", deviceId: device().id, address: "192.168.60.10", ports: [22, 80] },
      { label: "10.0.0.5", deviceId: null, address: "10.0.0.5", ports: [] },
    ]);
    expect(targetLines(targets)).toEqual([
      "192.168.60.10",
      "192.168.60.10:22",
      "192.168.60.10:80",
      "10.0.0.5",
    ]);
  });

  it("refuses public addresses unless allowed, including names that resolve to them", async () => {
    await expect(
      resolveTargets([{ kind: "address", host: "8.8.8.8", ports: [] }], deps()),
    ).rejects.toMatchObject({ code: "vuln_target_public" });
    await expect(
      resolveTargets(
        [{ kind: "device", deviceId: device().id }],
        deps({
          device: () => device({ host: "intranet.example" }),
          resolve: () => Promise.resolve(["192.168.1.5", "93.184.216.34"]),
        }),
      ),
    ).rejects.toMatchObject({ code: "vuln_target_public" });
    const allowed = await resolveTargets(
      [{ kind: "address", host: "8.8.8.8", ports: [] }],
      deps({ allowPublic: true }),
    );
    expect(allowed[0]?.address).toBe("8.8.8.8");
    await expect(
      resolveTargets(
        [{ kind: "address", host: "224.0.0.1", ports: [] }],
        deps({ allowPublic: true }),
      ),
    ).rejects.toMatchObject({ code: "vuln_target_invalid" });
  });

  it("passes on the device check (access allocation) and unresolvable names", async () => {
    await expect(
      resolveTargets(
        [{ kind: "device", deviceId: device().id }],
        deps({
          device: () => {
            throw notFound("No such device");
          },
        }),
      ),
    ).rejects.toMatchObject({ statusCode: 404 });
    await expect(
      resolveTargets(
        [{ kind: "device", deviceId: device().id }],
        deps({
          device: () => device({ host: "nowhere.invalid" }),
          resolve: () => Promise.reject(new Error("ENOTFOUND")),
        }),
      ),
    ).rejects.toMatchObject({ code: "vuln_target_unresolved" });
  });
});

describe("templates archive checks", () => {
  it("accepts plain files and folders under one root", () => {
    const listing = [
      "drwxrwxr-x root/root         0 2026-11-27 05:26 nuclei-templates-10.5.3/",
      "drwxrwxr-x root/root         0 2026-11-27 05:26 nuclei-templates-10.5.3/http/",
      "-rw-rw-r-- root/root      1234 2026-11-27 05:26 nuclei-templates-10.5.3/http/a b.yaml",
    ].join("\n");
    expect(checkTarListing(listing)).toEqual({ root: "nuclei-templates-10.5.3", entries: 3 });
    expect(versionFromName("nuclei-templates-10.5.3")).toBe("10.5.3");
    expect(versionFromName("v10.6.0.tar.gz")).toBe("10.6.0");
  });

  it("refuses links, devices, absolute paths and ..", () => {
    for (const bad of [
      "lrwxrwxrwx root/root         0 2026-11-27 05:26 t/evil -> /etc",
      "hrw-r--r-- root/root         0 2026-11-27 05:26 t/hard link to t/a",
      "crw-r--r-- root/root       0,0 2026-11-27 05:26 t/dev",
      "-rw-r--r-- root/root         1 2026-11-27 05:26 /etc/passwd",
      "-rw-r--r-- root/root         1 2026-11-27 05:26 t/../../evil",
    ]) {
      expect(() => checkTarListing(bad)).toThrow();
    }
    expect(() => checkTarListing("")).toThrow();
  });
});

describe("reports", () => {
  const finding = {
    id: "f1",
    scanId: "s1",
    severity: "high" as const,
    templateId: "x",
    name: '<script>alert("x")</script>',
    type: "http",
    host: "192.168.60.10",
    port: 80,
    matchedAt: '=HYPERLINK("http://evil")',
    matcherName: null,
    cveIds: [],
    cweIds: [],
    cvssScore: null,
    description: null,
    remediation: null,
    references: [],
    tags: [],
    extracted: [],
    foundAt: "2026-11-29T00:00:00.000Z",
  };

  it("neutralises spreadsheet formulas in CSV", () => {
    const csv = findingsCsv([finding]);
    expect(csv).toContain(`"'=HYPERLINK(""http://evil"")"`);
  });

  it("escapes everything in the HTML report and carries no script", () => {
    const html = scanHtml(
      {
        id: "s1",
        userId: "u",
        username: "op",
        profile: "quick",
        severities: ["critical", "high"],
        tags: [],
        excludeTags: [],
        includeIntrusive: false,
        rateLimit: 50,
        concurrency: 10,
        targets: [{ label: "web", deviceId: null, address: "192.168.60.10", ports: [] }],
        state: "done",
        phase: "done",
        percent: 100,
        requests: 1,
        totalRequests: 1,
        counts: { critical: 0, high: 1, medium: 0, low: 0, info: 0, unknown: 0 },
        engineVersion: "3.11.1",
        templatesVersion: "10.5.3",
        startedAt: "2026-11-29T00:00:00.000Z",
        finishedAt: null,
        error: null,
      },
      [finding],
      "2026-11-29T00:00:00.000Z",
    );
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("default-src 'none'");
  });
});

// ───────────── Routes with the fake engine ─────────────

describe("vulnerability scan routes (fake engine)", () => {
  async function app(options: { engine?: FakeNuclei | null } = {}) {
    const engine = options.engine === undefined ? fakeNuclei() : options.engine;
    if (engine !== null)
      cleanup.push(() => {
        engine.close();
      });
    const dataDir = tempDir("pitika-vuln-data-");
    const clock = new FakeClock();
    const instance = await testApp({
      now: clock.now,
      env: {
        PITIKA_DATA_DIR: dataDir,
        PITIKA_NUCLEI_PATH: engine?.binary ?? join(dataDir, "no-such-nuclei"),
        ...(engine === null ? {} : { PITIKA_NUCLEI_TEMPLATES_DIR: engine.templatesDir }),
      },
      vulnResolver: () => Promise.resolve(["192.168.60.20"]),
    });
    cleanup.push(async () => {
      instance.ctx.vulnscan.stop();
      await instance.ctx.vulnscan.idle(5000);
      await instance.close();
    });
    await instance.ready();
    const { client: admin } = await setupAdmin(instance, clock);
    const user = async (username: string, role: "operator" | "viewer"): Promise<TestClient> => {
      const created = await admin.post("/api/v1/users", {
        username,
        password: "Strong-Password-For-Tests-42",
        role,
      });
      expect(created.statusCode, created.body).toBe(201);
      return login(instance, username, "Strong-Password-For-Tests-42", clock);
    };
    return { instance, clock, admin, user, engine, dataDir };
  }

  async function finish(client: TestClient, id: string): Promise<VulnScanDetail> {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const scan = (await client.get(`/api/v1/vulnscan/scans/${id}`)).json<VulnScanDetail>();
      if (scan.state !== "running") return scan;
      if (Date.now() > deadline) throw new Error("scan did not finish");
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  const audits = async (admin: TestClient, prefix: string): Promise<AuditEntry[]> =>
    (await admin.get("/api/v1/audit?limit=200"))
      .json<{ items: AuditEntry[] }>()
      .items.filter((e) => e.action.startsWith(prefix));

  it("greys out without an engine and explains why", async () => {
    const { admin } = await app({ engine: null });
    const status = (await admin.get("/api/v1/vulnscan/status")).json<VulnEngineStatus>();
    expect(status.available).toBe(false);
    expect(status.hint).toMatch(/PITIKA_NUCLEI_PATH/);
    const start = await admin.post("/api/v1/vulnscan/scans", {
      targets: [{ kind: "address", host: "192.168.60.10" }],
      authorised: true,
    });
    expect(start.statusCode).toBe(503);
  });

  it("runs a scan end to end: findings, progress, history, export and audit", async () => {
    const { admin, user, engine } = await app();
    engine?.configure({
      findings: [
        sampleFinding(),
        sampleFinding({
          "template-id": "exposed-panel",
          info: { name: "Panel", severity: "info", tags: "panel,exposure" },
          port: "8080",
        }),
      ],
    });
    const status = (await admin.get("/api/v1/vulnscan/status")).json<VulnEngineStatus>();
    expect(status).toMatchObject({
      available: true,
      engineVersion: "3.11.1",
      templatesVersion: "10.5.3",
      templatesSource: "bundled",
    });

    const operator = await user("oper1", "operator");
    const viewer = await user("viewer1", "viewer");
    const body = {
      targets: [{ kind: "address", host: "192.168.60.10", ports: [80, 8080] }],
      profile: "standard",
      authorised: true,
    };
    expect((await viewer.post("/api/v1/vulnscan/scans", body)).statusCode).toBe(403);
    expect((await viewer.get("/api/v1/vulnscan/scans")).statusCode).toBe(403);
    expect(
      (await operator.post("/api/v1/vulnscan/scans", { ...body, authorised: false })).statusCode,
    ).toBe(400);
    expect(
      (
        await operator.post("/api/v1/vulnscan/scans", {
          ...body,
          targets: [{ kind: "address", host: "8.8.8.8" }],
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (await operator.post("/api/v1/vulnscan/scans", { ...body, includeIntrusive: true }))
        .statusCode,
    ).toBe(403);

    const started = await operator.post("/api/v1/vulnscan/scans", body);
    expect(started.statusCode, started.body).toBe(201);
    const scan = await finish(operator, started.json<VulnScan>().id);
    expect(scan.state).toBe("done");
    expect(scan.percent).toBe(100);
    expect(scan.counts).toMatchObject({ critical: 1, info: 1 });
    expect(scan.findings.map((f) => f.templateId)).toEqual(["CVE-2021-41773", "exposed-panel"]);

    const call = engine?.calls()[0];
    expect(call?.targets).toEqual(["192.168.60.10", "192.168.60.10:80", "192.168.60.10:8080"]);
    expect(call?.args).toContain("-disable-unsigned-templates");
    expect(call?.args[call.args.indexOf("-severity") + 1]).toBe("critical,high,medium,low");
    expect(call?.args[call.args.indexOf("-exclude-tags") + 1]).toContain("dos");
    // Minimal environment: none of the server's own variables reach the engine.
    expect(call?.envKeys.some((k) => k.startsWith("PITIKA_"))).toBe(false);
    expect(call?.home).toMatch(/vulnscan\/home$/);

    // Another operator can't see it; the admin can.
    const other = await user("oper2", "operator");
    expect((await other.get(`/api/v1/vulnscan/scans/${scan.id}`)).statusCode).toBe(404);
    expect((await other.get("/api/v1/vulnscan/scans")).json<{ items: unknown[] }>().items).toEqual(
      [],
    );
    expect((await admin.get(`/api/v1/vulnscan/scans/${scan.id}`)).statusCode).toBe(200);

    for (const format of ["csv", "json", "html"] as const) {
      const exported = await operator.get(
        `/api/v1/vulnscan/scans/${scan.id}/export?format=${format}`,
      );
      expect(exported.statusCode).toBe(200);
      expect(exported.headers["content-disposition"]).toContain(`.${format}"`);
      expect(exported.body).toContain("CVE-2021-41773");
    }

    const entries = await audits(admin, "vulnscan.");
    const actions = entries.map((e) => e.action);
    expect(actions).toEqual(
      expect.arrayContaining(["vulnscan.scan", "vulnscan.scan.finish", "vulnscan.export"]),
    );
    const finishEntry = entries.find((e) => e.action === "vulnscan.scan.finish");
    expect(finishEntry?.detail).toMatchObject({ state: "done", findings: 2 });

    // Admin deletes it (operators can't).
    expect((await operator.delete(`/api/v1/vulnscan/scans/${scan.id}`)).statusCode).toBe(403);
    expect((await admin.delete(`/api/v1/vulnscan/scans/${scan.id}`)).statusCode).toBe(204);
    expect((await admin.get(`/api/v1/vulnscan/scans/${scan.id}`)).statusCode).toBe(404);
  });

  it("cancels a running scan by stopping the engine", { timeout: 40_000 }, async () => {
    const { admin, engine } = await app();
    engine?.configure({ mode: "hang" });
    const started = await admin.post("/api/v1/vulnscan/scans", {
      targets: [{ kind: "address", host: "192.168.60.10" }],
      authorised: true,
    });
    expect(started.statusCode, started.body).toBe(201);
    const id = started.json<VulnScan>().id;
    // Wait for the engine to start, then cancel.
    const deadline = Date.now() + 20_000;
    while ((engine?.calls().length ?? 0) === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const current = (await admin.get(`/api/v1/vulnscan/scans/${id}`)).json<VulnScanDetail>();
    expect(current.state, current.error ?? "").toBe("running");
    // A second scan by the same user is refused while one runs.
    expect(
      (
        await admin.post("/api/v1/vulnscan/scans", {
          targets: [{ kind: "address", host: "192.168.60.11" }],
          authorised: true,
        })
      ).statusCode,
    ).toBe(429);
    expect((await admin.post(`/api/v1/vulnscan/scans/${id}/cancel`)).statusCode).toBe(200);
    const scan = await finish(admin, id);
    expect(scan.state).toBe("cancelled");
    expect(engine?.gotSigterm()).toBe(true);
    expect((await audits(admin, "vulnscan.scan.cancel")).length).toBe(1);
  });

  it("reports an engine failure", async () => {
    const { admin, engine } = await app();
    engine?.configure({ mode: "fail" });
    const started = await admin.post("/api/v1/vulnscan/scans", {
      targets: [{ kind: "address", host: "192.168.60.10" }],
      authorised: true,
    });
    const scan = await finish(admin, started.json<VulnScan>().id);
    expect(scan.state).toBe("failed");
    expect(scan.error).toMatch(/exit code 1/);
  });

  it("scans inventory devices the user may access, resolving host names", async () => {
    const { admin, engine } = await app();
    const created = await admin.post("/api/v1/devices", {
      name: "nas",
      host: "nas.lan",
      osType: "linux",
      connections: [{ protocol: "ssh", port: 2222, username: "admin" }],
    });
    expect(created.statusCode, created.body).toBe(201);
    const started = await admin.post("/api/v1/vulnscan/scans", {
      targets: [{ kind: "device", deviceId: created.json<{ id: string }>().id }],
      authorised: true,
    });
    expect(started.statusCode, started.body).toBe(201);
    const scan = await finish(admin, started.json<VulnScan>().id);
    expect(scan.targets).toEqual([
      expect.objectContaining({ label: "nas", address: "192.168.60.20", ports: [2222] }),
    ]);
    expect(engine?.calls()[0]?.targets).toEqual(["192.168.60.20", "192.168.60.20:2222"]);
    const missing = await admin.post("/api/v1/vulnscan/scans", {
      targets: [{ kind: "device", deviceId: "00000000-0000-7000-8000-0000000000ff" }],
      authorised: true,
    });
    expect(missing.statusCode).toBe(404);
  });

  it("admin settings: intrusive switch, online updates off by default, uploads and revert", async () => {
    const { admin, user, dataDir } = await app();
    const operator = await user("oper1", "operator");
    expect(
      (await operator.put("/api/v1/vulnscan/settings", { allowIntrusive: true })).statusCode,
    ).toBe(403);
    const updated = await admin.put("/api/v1/vulnscan/settings", { allowIntrusive: true });
    expect(updated.json<VulnEngineStatus>().settings.allowIntrusive).toBe(true);
    expect(updated.json<VulnEngineStatus>().settings.onlineUpdates).toBe(false);
    expect((await admin.post("/api/v1/vulnscan/templates/update")).statusCode).toBe(403);

    // Offline upload of a templates archive.
    const src = tempDir("pitika-tpl-src-");
    mkdirSync(join(src, "nuclei-templates-10.6.0", "http"), { recursive: true });
    writeFileSync(join(src, "nuclei-templates-10.6.0", "http", "a.yaml"), "id: a\n");
    const archive = join(src, "t.tar.gz");
    execFileSync("tar", ["-czf", archive, "-C", src, "nuclei-templates-10.6.0"]);
    const upload = await admin.request({
      method: "POST",
      url: "/api/v1/vulnscan/templates/upload?name=nuclei-templates-10.6.0.tar.gz",
      headers: { "content-type": "application/octet-stream" },
      payload: readFileSync(archive),
    });
    expect(upload.statusCode, upload.body).toBe(200);
    expect(upload.json<VulnEngineStatus>()).toMatchObject({
      templatesVersion: "10.6.0",
      templatesSource: "uploaded",
    });
    expect(existsSync(join(dataDir, "vulnscan", "templates", "current", "http", "a.yaml"))).toBe(
      true,
    );

    // An archive with a symlink is refused and the installed set stays.
    const bad = tempDir("pitika-tpl-bad-");
    mkdirSync(join(bad, "t", "http"), { recursive: true });
    symlinkSync("/etc", join(bad, "t", "http", "evil"));
    const badArchive = join(bad, "t.tar.gz");
    execFileSync("tar", ["-czf", badArchive, "-C", bad, "t"]);
    const refused = await admin.request({
      method: "POST",
      url: "/api/v1/vulnscan/templates/upload?name=t.tar.gz",
      headers: { "content-type": "application/octet-stream" },
      payload: readFileSync(badArchive),
    });
    expect(refused.statusCode).toBe(400);
    const notTar = await admin.request({
      method: "POST",
      url: "/api/v1/vulnscan/templates/upload",
      headers: { "content-type": "application/octet-stream" },
      payload: Buffer.from("hello"),
    });
    expect(notTar.statusCode).toBe(400);
    expect(
      (await admin.get("/api/v1/vulnscan/status")).json<VulnEngineStatus>().templatesVersion,
    ).toBe("10.6.0");

    const reverted = await admin.delete("/api/v1/vulnscan/templates");
    expect(reverted.json<VulnEngineStatus>()).toMatchObject({
      templatesVersion: "10.5.3",
      templatesSource: "bundled",
    });
    const actions = (await audits(admin, "vulnscan.")).map((e) => e.action);
    expect(actions).toEqual(
      expect.arrayContaining([
        "vulnscan.settings",
        "vulnscan.templates.upload",
        "vulnscan.templates.revert",
      ]),
    );
  });
});

describe("online template update (fake GitHub)", () => {
  it("downloads the latest release archive and installs it through the archive checks", async () => {
    const work = tempDir("pitika-vuln-work-");
    const src = tempDir("pitika-tpl-dl-");
    mkdirSync(join(src, "nuclei-templates-10.7.1", "network"), { recursive: true });
    writeFileSync(join(src, "nuclei-templates-10.7.1", "network", "a.yaml"), "id: a\n");
    const archive = join(src, "t.tar.gz");
    execFileSync("tar", ["-czf", archive, "-C", src, "nuclei-templates-10.7.1"]);
    const urls: string[] = [];
    const fetcher = ((input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      urls.push(url);
      if (url.includes("api.github.com")) {
        return Promise.resolve(Response.json({ tag_name: "v10.7.1" }));
      }
      return Promise.resolve(new Response(readFileSync(archive)));
    }) as typeof fetch;
    const manager = new TemplatesManager({ bundledDir: null, workDir: work, fetcher });
    expect(manager.active()).toBeNull();
    const installed = await manager.updateOnline();
    expect(installed).toMatchObject({ version: "10.7.1", source: "downloaded" });
    expect(manager.active()).toMatchObject({ version: "10.7.1", source: "downloaded" });
    expect(urls).toEqual([
      "https://api.github.com/repos/projectdiscovery/nuclei-templates/releases/latest",
      "https://github.com/projectdiscovery/nuclei-templates/archive/refs/tags/v10.7.1.tar.gz",
    ]);
  });

  it("refuses odd release tags and reports GitHub errors", async () => {
    const work = tempDir("pitika-vuln-work-");
    const odd = new TemplatesManager({
      bundledDir: null,
      workDir: work,
      fetcher: () => Promise.resolve(Response.json({ tag_name: "../../x" })),
    });
    await expect(odd.updateOnline()).rejects.toMatchObject({ statusCode: 502 });
    const down = new TemplatesManager({
      bundledDir: null,
      workDir: work,
      fetcher: () => Promise.reject(new Error("getaddrinfo ENOTFOUND")),
    });
    await expect(down.updateOnline()).rejects.toThrow(/internet access/);
  });
});

describe("restart", () => {
  it("marks scans left running by a previous process as interrupted", async () => {
    const dataDir = tempDir("pitika-vuln-restart-");
    const first = await testApp({ env: { PITIKA_DATA_DIR: dataDir } });
    first.ctx.db
      .insert(vulnScans)
      .values({
        id: "00000000-0000-7000-8000-0000000000a1",
        userId: "u",
        username: "op",
        profile: "quick",
        options: {},
        targets: [],
        state: "running",
        counts: {},
        startedAt: new Date().toISOString(),
      })
      .run();
    await first.close();
    const second = await testApp({ env: { PITIKA_DATA_DIR: dataDir } });
    cleanup.push(() => second.close());
    await second.ready();
    const row = second.ctx.db.select().from(vulnScans).get();
    expect(row?.state).toBe("interrupted");
  });
});
