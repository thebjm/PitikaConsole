/**
 * RFC 4180 CSV: comma separated, fields optionally in double quotes, "" escapes a quote, quoted
 * fields may contain commas and newlines. A UTF-8 BOM is ignored. Returns rows of raw strings;
 * `line` is the 1-based line where each row starts (for messages).
 */
export function parseCsv(text: string): { cells: string[]; line: number }[] {
  const input = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const rows: { cells: string[]; line: number }[] = [];
  let cells: string[] = [];
  let field = "";
  let quoted = false;
  let line = 1;
  let rowLine = 1;
  let fieldStarted = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input.charAt(i);
    if (quoted) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        if (ch === "\n") line += 1;
        field += ch;
      }
      continue;
    }
    if (ch === '"' && !fieldStarted) {
      quoted = true;
      fieldStarted = true;
    } else if (ch === ",") {
      cells.push(field);
      field = "";
      fieldStarted = false;
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && input[i + 1] === "\n") i += 1;
      cells.push(field);
      if (!(cells.length === 1 && cells[0] === "")) rows.push({ cells, line: rowLine });
      cells = [];
      field = "";
      fieldStarted = false;
      line += 1;
      rowLine = line;
    } else {
      field += ch;
      fieldStarted = true;
    }
  }
  if (quoted) throw new Error(`Unclosed quote in the row starting on line ${String(rowLine)}`);
  if (field !== "" || cells.length > 0) {
    cells.push(field);
    rows.push({ cells, line: rowLine });
  }
  return rows;
}

/** One CSV field: quoted when needed; a leading = + - @ is prefixed with ' (spreadsheet formula guard). */
export function csvField(value: string | number | boolean | null | undefined): string {
  if (value === null || value === undefined) return "";
  let text = String(value);
  if (/^[=+\-@\t\r]/.test(text) && typeof value === "string") text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function toCsv(rows: (string | number | boolean | null | undefined)[][]): string {
  return `${rows.map((row) => row.map(csvField).join(",")).join("\r\n")}\r\n`;
}
