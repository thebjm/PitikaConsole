// A stand-in for the Nuclei engine, for tests only. It answers -version, logs its arguments and
// the targets file, then behaves as configured: print findings + stats and exit, hang until it
// is killed (recording that it got SIGTERM), or fail. Never contacts anything.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface FakeNucleiConfig {
  mode: "findings" | "hang" | "fail";
  /** JSONL result lines to print on stdout. */
  findings: unknown[];
  version: string;
  /** Delay between lines, ms. */
  delayMs: number;
}

export interface FakeNucleiCall {
  args: string[];
  targets: string[];
  envKeys: string[];
  home: string | undefined;
}

export interface FakeNuclei {
  binary: string;
  /** A templates folder with http/ and network/ and a version file. */
  templatesDir: string;
  configure(config: Partial<FakeNucleiConfig>): void;
  calls(): FakeNucleiCall[];
  /** Whether a hanging run received SIGTERM. */
  gotSigterm(): boolean;
  close(): void;
}

const SCRIPT = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const here = __dirname;
const cfg = JSON.parse(fs.readFileSync(path.join(here, "config.json"), "utf8"));
const args = process.argv.slice(2);
if (args.includes("-version")) {
  process.stderr.write("[INF] Nuclei Engine Version: v" + cfg.version + "\n");
  process.exit(0);
}
const at = args.indexOf("-l");
const targets = at >= 0 ? fs.readFileSync(args[at + 1], "utf8").split("\n").filter(Boolean) : [];
fs.appendFileSync(path.join(here, "calls.jsonl"), JSON.stringify({
  args, targets, envKeys: Object.keys(process.env).sort(), home: process.env.HOME,
}) + "\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  process.stderr.write("[INF] Templates loaded for current scan: 3\n");
  if (cfg.mode === "fail") {
    process.stderr.write("[FTL] Could not run nuclei: no templates provided\n");
    process.exit(1);
  }
  if (cfg.mode === "hang") {
    process.on("SIGTERM", () => {
      fs.writeFileSync(path.join(here, "sigterm"), "1");
      process.exit(143);
    });
    process.stderr.write(JSON.stringify({ percent: "10", requests: "5", total: "50", matched: "0" }) + "\n");
    setInterval(() => {}, 1000);
    return;
  }
  const total = Math.max(1, cfg.findings.length) * 10;
  let i = 0;
  for (const finding of cfg.findings) {
    i += 1;
    await sleep(cfg.delayMs);
    process.stdout.write(JSON.stringify(finding) + "\n");
    process.stderr.write(JSON.stringify({ percent: String(Math.floor((i * 100) / cfg.findings.length)), requests: String(i * 10), total: String(total), matched: String(i) }) + "\n");
  }
  process.stdout.write("not json\n");
  process.exit(0);
})();
`;

export function fakeNuclei(initial: Partial<FakeNucleiConfig> = {}): FakeNuclei {
  const dir = mkdtempSync(join(tmpdir(), "pitika-fake-nuclei-"));
  const binary = join(dir, "nuclei");
  writeFileSync(binary, SCRIPT);
  chmodSync(binary, 0o755);
  // A CommonJS marker so `require` works whatever the parent package type is.
  writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "commonjs" }));
  let config: FakeNucleiConfig = {
    mode: "findings",
    findings: [],
    version: "3.11.1",
    delayMs: 5,
    ...initial,
  };
  const save = () => {
    writeFileSync(join(dir, "config.json"), JSON.stringify(config));
  };
  save();
  const templatesDir = join(dir, "templates");
  mkdirSync(join(templatesDir, "http"), { recursive: true });
  mkdirSync(join(templatesDir, "network"), { recursive: true });
  writeFileSync(
    join(templatesDir, ".pitika-templates.json"),
    JSON.stringify({
      version: "10.5.3",
      source: "bundled",
      installedAt: "2026-11-29T00:00:00.000Z",
    }),
  );
  return {
    binary,
    templatesDir,
    configure(next) {
      config = { ...config, ...next };
      save();
    },
    calls() {
      const file = join(dir, "calls.jsonl");
      if (!existsSync(file)) return [];
      return readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as FakeNucleiCall);
    },
    gotSigterm: () => existsSync(join(dir, "sigterm")),
    close() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** A finding as the real engine prints it (keys as in Nuclei v3 JSONL output). */
export function sampleFinding(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    "template-id": "CVE-2021-41773",
    "template-path": "/opt/nuclei/templates/http/cves/2021/CVE-2021-41773.yaml",
    info: {
      name: "Apache 2.4.49 - Path Traversal",
      author: ["x"],
      tags: ["cve", "cve2021", "apache", "lfi"],
      description: "Path traversal in Apache HTTP Server 2.4.49.",
      reference: ["https://nvd.nist.gov/vuln/detail/CVE-2021-41773", "javascript:alert(1)"],
      severity: "critical",
      remediation: "Upgrade to 2.4.51 or later.",
      classification: { "cve-id": ["cve-2021-41773"], "cwe-id": ["cwe-22"], "cvss-score": 9.8 },
    },
    type: "http",
    host: "192.168.60.10",
    port: "80",
    scheme: "http",
    url: "http://192.168.60.10",
    "matched-at": "http://192.168.60.10/cgi-bin/.%2e/.%2e/etc/passwd",
    ip: "192.168.60.10",
    timestamp: "2026-11-29T18:00:00Z",
    ...overrides,
  };
}
