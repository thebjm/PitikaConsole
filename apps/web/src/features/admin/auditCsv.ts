import type { AuditEntry } from "@pitikaconsole/shared";

/** `<input type="datetime-local">` value (local time) → ISO string, or undefined when empty. */
export function localToIso(value: string): string | undefined {
  if (value === "") return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function csvCell(value: string): string {
  // Quote everything; neutralise spreadsheet formulas (CSV injection).
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return `"${safe.replace(/"/g, '""')}"`;
}

export function auditToCsv(entries: AuditEntry[], deviceName: (id: string) => string): string {
  const header = [
    "time",
    "user",
    "action",
    "result",
    "device",
    "protocol",
    "target",
    "detail",
    "client_ip",
  ];
  const rows = entries.map((e) => [
    e.ts,
    e.username ?? "",
    e.action,
    e.result,
    e.deviceId ? deviceName(e.deviceId) : "",
    e.protocol ?? "",
    e.target ?? "",
    e.detail ? JSON.stringify(e.detail) : "",
    e.clientIp ?? "",
  ]);
  return `${[header, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n")}\r\n`;
}
