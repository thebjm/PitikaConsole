import { inflateRawSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { AuditEntry } from "@pitikaconsole/shared";
import { FakeClock, setupAdmin, testApp } from "../test/helpers.js";
import {
  buildXlsx,
  cefLine,
  crc32,
  csvHeader,
  csvLine,
  neutralizeFormula,
  syslogLine,
  xmlText,
} from "./export.js";

/** Minimal zip reader for the tests: name → inflated content (checks the CRCs too). */
function unzip(buffer: Buffer): Map<string, string> {
  const files = new Map<string, string>();
  const end = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = buffer.readUInt16LE(end + 10);
  let offset = buffer.readUInt32LE(end + 16);
  for (let i = 0; i < count; i++) {
    expect(buffer.readUInt32LE(offset)).toBe(0x02014b50);
    const crc = buffer.readUInt32LE(offset + 16);
    const size = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const local = buffer.readUInt32LE(offset + 42);
    const name = buffer.subarray(offset + 46, offset + 46 + nameLength).toString("utf8");
    const localNameLength = buffer.readUInt16LE(local + 26);
    const data = inflateRawSync(
      buffer.subarray(local + 30 + localNameLength, local + 30 + localNameLength + size),
    );
    expect(crc32(data)).toBe(crc);
    files.set(name, data.toString("utf8"));
    offset += 46 + nameLength;
  }
  return files;
}

const entry = (overrides: Partial<AuditEntry> = {}): AuditEntry => ({
  id: "01937a8e-0000-7000-8000-000000000001",
  ts: "2026-11-29T10:00:00.000Z",
  userId: "01937a8e-0000-7000-8000-0000000000aa",
  username: "admin",
  deviceId: null,
  protocol: null,
  action: "login",
  result: "success",
  target: null,
  detail: null,
  clientIp: "192.168.77.1",
  ...overrides,
});

describe("audit export formats", () => {
  it("neutralizes spreadsheet formulas", () => {
    for (const bad of ["=1+1", "+cmd", "-2", "@SUM(A1)", "\tx"]) {
      expect(neutralizeFormula(bad)).toBe(`'${bad}`);
    }
    expect(neutralizeFormula("safe")).toBe("safe");
    const line = csvLine({ entry: entry({ username: '=HYPERLINK("x")' }), device: "" });
    expect(line).toContain(`"'=HYPERLINK(""x"")"`);
    expect(csvHeader()).toBe(
      '"time","user","action","result","device","protocol","target","detail","client_ip","id"\r\n',
    );
  });

  it("writes RFC 5424 syslog lines with escaped structured data", () => {
    const line = syslogLine(
      {
        entry: entry({ result: "failure", target: 'a"b]c\\d', detail: { reason: "invalid" } }),
        device: "",
      },
      "pitika host",
    );
    expect(line).toMatch(
      /^<84>1 2026-11-29T10:00:00\.000Z pitika_host pitikaconsole - login \[pitika@32473 /,
    );
    expect(line).toContain('target="a\\"b\\]c\\\\d"');
    expect(line.endsWith(' admin login failure {"reason":"invalid"}\n')).toBe(true);
    expect(syslogLine({ entry: entry(), device: "" }, "h").startsWith("<86>1 ")).toBe(true);
  });

  it("writes CEF with escaped header and extension values", () => {
    const line = cefLine(
      {
        entry: entry({ action: "service.start", target: "a=b\nc", result: "denied" }),
        device: "web|1",
      },
      "0.1.0",
    );
    expect(line).toMatch(
      /^CEF:0\|PitikaConsole\|PitikaConsole\|0\.1\.0\|service\.start\|service\.start denied\|7\|/,
    );
    expect(line).toContain("cs1=a\\=b\\nc");
    expect(line).toContain("cs2=web|1");
    expect(line).toContain(`rt=${String(Date.parse("2026-11-29T10:00:00.000Z"))}`);
  });

  it("builds a valid .xlsx (zip + OOXML) with inline strings", () => {
    const xlsx = buildXlsx([
      { entry: entry({ username: "=cmd|' /C calc'!A0", detail: { n: 1 } }), device: "pc <1>" },
    ]);
    expect(xlsx.subarray(0, 2).toString()).toBe("PK");
    const files = unzip(xlsx);
    expect([...files.keys()]).toEqual([
      "[Content_Types].xml",
      "_rels/.rels",
      "xl/workbook.xml",
      "xl/_rels/workbook.xml.rels",
      "xl/styles.xml",
      "xl/worksheets/sheet1.xml",
    ]);
    const sheet = files.get("xl/worksheets/sheet1.xml") ?? "";
    expect(sheet).toContain('<c r="A1" t="inlineStr" s="1"><is><t>time</t></is></c>');
    expect(sheet).toContain("<t>&apos;=cmd|&apos; /C calc&apos;!A0</t>".replace(/&apos;/g, "'"));
    expect(sheet).toContain("<t>pc &lt;1&gt;</t>");
    expect(sheet).toContain('<autoFilter ref="A1:J2"/>');
    expect(sheet).not.toContain("<f>");
  });

  it("strips characters XML cannot carry", () => {
    expect(xmlText("a\u0001b\u0000c&")).toBe("abc&amp;");
  });
});

describe("GET /audit/export", () => {
  const apps: FastifyInstance[] = [];
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });

  it("exports every matching row (not just one page), audits it, in each format", async () => {
    const clock = new FakeClock();
    const app = await testApp({ now: clock.now });
    apps.push(app);
    const { client } = await setupAdmin(app, clock);
    for (let i = 0; i < 450; i++) {
      clock.advance(1000);
      app.ctx.audit.record({
        action: "service.start",
        result: i % 2 === 0 ? "success" : "failure",
        username: "admin",
        target: `unit:${String(i)}`,
      });
    }
    const csv = await client.get("/api/v1/audit/export?format=csv&action=service.*");
    expect(csv.statusCode).toBe(200);
    expect(csv.headers["content-type"]).toContain("text/csv");
    expect(csv.headers["content-disposition"]).toMatch(
      /attachment; filename="pitikaconsole-audit-.*\.csv"/,
    );
    expect(csv.headers["x-export-rows"]).toBe("450");
    expect(csv.body.startsWith("\ufeff")).toBe(true);
    expect(csv.body.trim().split("\r\n")).toHaveLength(451);

    const failures = await client.get(
      "/api/v1/audit/export?format=ndjson&action=service.*&result=failure",
    );
    const rows = failures.body
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { result: string });
    expect(rows).toHaveLength(225);
    expect(rows.every((r) => r.result === "failure")).toBe(true);

    const json = await client.get("/api/v1/audit/export?format=json&action=service.*");
    expect(JSON.parse(json.body)).toHaveLength(450);
    const empty = await client.get("/api/v1/audit/export?format=json&action=nothing.here");
    expect(JSON.parse(empty.body)).toEqual([]);

    const syslog = await client.get("/api/v1/audit/export?format=syslog&action=service.*");
    expect(syslog.body.trim().split("\n")).toHaveLength(450);
    const cef = await client.get("/api/v1/audit/export?format=cef&action=service.*");
    expect(
      cef.body
        .trim()
        .split("\n")
        .every((l) => l.startsWith("CEF:0|")),
    ).toBe(true);

    const xlsx = await client.request({
      method: "GET",
      url: "/api/v1/audit/export?format=xlsx&action=service.*",
    });
    const sheet = unzip(xlsx.rawPayload).get("xl/worksheets/sheet1.xml") ?? "";
    expect(sheet.match(/<row /g)).toHaveLength(451);

    const exports = app.ctx.audit.list({ limit: 20, action: "audit.export" }).items;
    expect(exports).toHaveLength(7);
    expect(exports.at(-1)?.detail).toMatchObject({
      format: "csv",
      rows: 450,
      truncated: false,
      filters: { action: "service.*" },
    });
  });

  it("is admin-only and validates the format", async () => {
    const clock = new FakeClock();
    const app = await testApp({ now: clock.now });
    apps.push(app);
    const anonymous = await app.inject({ method: "GET", url: "/api/v1/audit/export?format=csv" });
    expect(anonymous.statusCode).toBe(401);
    const { client } = await setupAdmin(app, clock);
    expect((await client.get("/api/v1/audit/export?format=pdf")).statusCode).toBe(400);
  });
});
