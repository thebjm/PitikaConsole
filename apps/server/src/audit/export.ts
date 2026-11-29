import { hostname } from "node:os";
import { deflateRawSync } from "node:zlib";
import type { AuditEntry, AuditExportFormat } from "@pitikaconsole/shared";

// Audit log export formats. Everything is written by hand (no spreadsheet or SIEM library):
// CSV, JSON, NDJSON, Excel .xlsx (a minimal Office Open XML workbook in a small zip writer),
// syslog RFC 5424 and ArcSight CEF.

export interface ExportRow {
  entry: AuditEntry;
  /** Device name for entry.deviceId ("" when none or deleted). */
  device: string;
}

export const EXPORT_COLUMNS = [
  "time",
  "user",
  "action",
  "result",
  "device",
  "protocol",
  "target",
  "detail",
  "client_ip",
  "id",
] as const;

function columns(row: ExportRow): string[] {
  const e = row.entry;
  return [
    e.ts,
    e.username ?? "",
    e.action,
    e.result,
    row.device,
    e.protocol ?? "",
    e.target ?? "",
    e.detail ? JSON.stringify(e.detail) : "",
    e.clientIp ?? "",
    e.id,
  ];
}

/**
 * CSV / spreadsheet injection guard: a cell starting with = + - @ (or tab / CR) would be taken as
 * a formula by Excel, LibreOffice and Google Sheets. Prefix it with an apostrophe.
 */
export function neutralizeFormula(value: string): string {
  return /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
}

export const MIME_TYPES: Record<AuditExportFormat, string> = {
  csv: "text/csv; charset=utf-8",
  json: "application/json; charset=utf-8",
  ndjson: "application/x-ndjson; charset=utf-8",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  syslog: "text/plain; charset=utf-8",
  cef: "text/plain; charset=utf-8",
};

export const FILE_EXTENSIONS: Record<AuditExportFormat, string> = {
  csv: "csv",
  json: "json",
  ndjson: "ndjson",
  xlsx: "xlsx",
  syslog: "log",
  cef: "cef",
};

// ───────────── CSV ─────────────

const csvCell = (value: string): string => `"${neutralizeFormula(value).replace(/"/g, '""')}"`;

export const csvHeader = (): string => `${EXPORT_COLUMNS.map(csvCell).join(",")}\r\n`;
export const csvLine = (row: ExportRow): string => `${columns(row).map(csvCell).join(",")}\r\n`;

// ───────────── JSON / NDJSON ─────────────

function jsonObject(row: ExportRow): Record<string, unknown> {
  const e = row.entry;
  return {
    id: e.id,
    time: e.ts,
    userId: e.userId,
    user: e.username,
    action: e.action,
    result: e.result,
    deviceId: e.deviceId,
    device: row.device === "" ? null : row.device,
    protocol: e.protocol,
    target: e.target,
    detail: e.detail,
    clientIp: e.clientIp,
  };
}

export const ndjsonLine = (row: ExportRow): string => `${JSON.stringify(jsonObject(row))}\n`;
export const jsonItem = (row: ExportRow, first: boolean): string =>
  `${first ? "" : ",\n"}  ${JSON.stringify(jsonObject(row))}`;

// ───────────── Syslog (RFC 5424) ─────────────

/** Example private enterprise number from RFC 5612 (documentation use); SD-ID "pitika@32473". */
const SD_ID = "pitika@32473";

const printable = (value: string, max: number): string =>
  value.replace(/[^\x21-\x7e]/g, "_").slice(0, max) || "-";

const sdValue = (value: string): string => value.replace(/[\\"\]]/g, (c) => `\\${c}`);

/** authpriv facility (10); info for success, warning for failure/denied. */
function syslogPri(result: string): number {
  return 10 * 8 + (result === "success" ? 6 : 4);
}

export function syslogLine(row: ExportRow, host: string = hostname()): string {
  const e = row.entry;
  const params: [string, string | null][] = [
    ["id", e.id],
    ["user", e.username],
    ["userId", e.userId],
    ["action", e.action],
    ["result", e.result],
    ["device", row.device === "" ? null : row.device],
    ["deviceId", e.deviceId],
    ["protocol", e.protocol],
    ["target", e.target],
    ["clientIp", e.clientIp],
  ];
  const sd = params
    .filter((p): p is [string, string] => p[1] !== null && p[1] !== "")
    .map(([k, v]) => `${k}="${sdValue(v)}"`)
    .join(" ");
  const message = `${e.username ?? "-"} ${e.action} ${e.result}${
    e.detail ? ` ${JSON.stringify(e.detail)}` : ""
  }`.replace(/[\r\n]+/g, " ");
  return `<${String(syslogPri(e.result))}>1 ${e.ts} ${printable(host, 255)} pitikaconsole - ${printable(
    e.action,
    32,
  )} [${SD_ID} ${sd}] ${message}\n`;
}

// ───────────── CEF ─────────────

const cefHeader = (value: string): string =>
  value.replace(/[\\|]/g, (c) => `\\${c}`).replace(/[\r\n]+/g, " ");
const cefExt = (value: string): string =>
  value.replace(/[\\=]/g, (c) => `\\${c}`).replace(/\r\n|\r|\n/g, "\\n");

function cefSeverity(result: string): number {
  return result === "success" ? 3 : result === "denied" ? 7 : 6;
}

export function cefLine(row: ExportRow, version: string): string {
  const e = row.entry;
  const ext: [string, string | null][] = [
    ["rt", String(Date.parse(e.ts))],
    ["act", e.action],
    ["outcome", e.result],
    ["suser", e.username],
    ["suid", e.userId],
    ["src", e.clientIp],
    ["app", e.protocol],
    ["externalId", e.id],
    ["cs1Label", "target"],
    ["cs1", e.target],
    ["cs2Label", "device"],
    ["cs2", row.device === "" ? null : row.device],
    ["cs3Label", "deviceId"],
    ["cs3", e.deviceId],
    ["cs4Label", "detail"],
    ["cs4", e.detail ? JSON.stringify(e.detail) : null],
  ];
  const extension = ext
    .filter((p): p is [string, string] => p[1] !== null && p[1] !== "")
    .map(([k, v]) => `${k}=${cefExt(v)}`)
    .join(" ");
  return `CEF:0|PitikaConsole|PitikaConsole|${cefHeader(version)}|${cefHeader(e.action)}|${cefHeader(
    `${e.action} ${e.result}`,
  )}|${String(cefSeverity(e.result))}|${extension}\n`;
}

// ───────────── XLSX ─────────────

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** A small store/deflate zip writer (no zip64: exports are capped far below 4 GB). */
export function zip(files: { name: string; data: Buffer }[], date = new Date()): Buffer {
  const dosTime =
    (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  const dosDate =
    ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.name, "utf8");
    const compressed = deflateRawSync(file.data);
    const crc = crc32(file.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(file.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, compressed);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); // made by
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(file.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + compressed.length;
  }
  const centralSize = centrals.reduce((sum, b) => sum + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}

/** XML text: escape markup and drop characters XML 1.0 does not allow. */
export function xmlText(value: string): string {
  return (
    value
      // eslint-disable-next-line no-control-regex -- removing control characters is the point
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
  );
}

function columnName(index: number): string {
  let name = "";
  let n = index + 1;
  while (n > 0) {
    const rem = (n - 1) % 26;
    name = String.fromCharCode(65 + rem) + name;
    n = Math.floor((n - 1) / 26);
  }
  return name;
}

/** Excel's cell limit is 32 767 characters. */
const XLSX_CELL_MAX = 32_767;

function sheetRow(values: string[], rowNumber: number, style: number): string {
  const cells = values
    .map((value, i) => {
      const text = xmlText(neutralizeFormula(value).slice(0, XLSX_CELL_MAX));
      const space = /^\s|\s$/.test(text) ? ' xml:space="preserve"' : "";
      return `<c r="${columnName(i)}${String(rowNumber)}" t="inlineStr"${
        style > 0 ? ` s="${String(style)}"` : ""
      }><is><t${space}>${text}</t></is></c>`;
    })
    .join("");
  return `<row r="${String(rowNumber)}">${cells}</row>`;
}

/** A one-sheet workbook ("Audit log") with a bold, frozen header row and an auto filter. */
export function buildXlsx(rows: ExportRow[], date = new Date()): Buffer {
  const lastCol = columnName(EXPORT_COLUMNS.length - 1);
  const sheetRows = [
    sheetRow([...EXPORT_COLUMNS], 1, 1),
    ...rows.map((row, i) => sheetRow(columns(row), i + 2, 0)),
  ].join("");
  const widths = [24, 18, 26, 10, 22, 10, 30, 50, 16, 38]
    .map(
      (w, i) =>
        `<col min="${String(i + 1)}" max="${String(i + 1)}" width="${String(w)}" customWidth="1"/>`,
    )
    .join("");
  const sheet =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    `<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>` +
    `<cols>${widths}</cols><sheetData>${sheetRows}</sheetData>` +
    `<autoFilter ref="A1:${lastCol}${String(rows.length + 1)}"/></worksheet>`;
  const files = [
    {
      name: "[Content_Types].xml",
      text:
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
        `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
        `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
        `<Default Extension="xml" ContentType="application/xml"/>` +
        `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
        `<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>` +
        `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>` +
        `</Types>`,
    },
    {
      name: "_rels/.rels",
      text:
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
        `</Relationships>`,
    },
    {
      name: "xl/workbook.xml",
      text:
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
        `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
        `<sheets><sheet name="Audit log" sheetId="1" r:id="rId1"/></sheets>` +
        `<definedNames><definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">'Audit log'!$A$1:$${lastCol}$${String(rows.length + 1)}</definedName></definedNames>` +
        `</workbook>`,
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      text:
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>` +
        `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
        `</Relationships>`,
    },
    {
      name: "xl/styles.xml",
      text:
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
        `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
        `<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>` +
        `<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>` +
        `<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>` +
        `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
        `<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs>` +
        `<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>` +
        `</styleSheet>`,
    },
    { name: "xl/worksheets/sheet1.xml", text: sheet },
  ];
  return zip(
    files.map((f) => ({ name: f.name, data: Buffer.from(f.text, "utf8") })),
    date,
  );
}
