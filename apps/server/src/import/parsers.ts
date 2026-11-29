import { CSV_COLUMNS, OsTypeSchema, ProtocolSchema } from "@pitikaconsole/shared";
import type { ImportCandidateInput, ImportFormat, Protocol } from "@pitikaconsole/shared";
import { parseCsv } from "./csv.js";
import { XmlError, localName, parseXml } from "./xml.js";
import type { XmlElement } from "./xml.js";

/** A parsed row plus problems found while reading it (checked again against the schemas later). */
export type ParsedCandidate = ImportCandidateInput & { errors?: string[]; warnings?: string[] };

export interface ParseResult {
  candidates: ParsedCandidate[];
  /** Passwords present in the files and deliberately ignored. */
  skippedPasswords: number;
  notices: string[];
}

export interface ImportFile {
  name: string;
  text: string;
}

type ImportConnectionInput = NonNullable<ImportCandidateInput["connections"]>[number];

const emptyResult = (): ParseResult => ({ candidates: [], skippedPasswords: 0, notices: [] });

function merge(into: ParseResult, from: ParseResult): void {
  into.candidates.push(...from.candidates);
  into.skippedPasswords += from.skippedPasswords;
  for (const notice of from.notices) if (!into.notices.includes(notice)) into.notices.push(notice);
}

function toPort(value: string | undefined): number | null {
  if (value === undefined || value.trim() === "") return null;
  const port = Number(value.trim());
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : Number.NaN;
}

function clip(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

/** Split "host:port" / "[v6]:port" / "host". */
export function splitHostPort(value: string): { host: string; port: number | null } {
  const text = value.trim();
  const v6 = /^\[([^\]]+)\](?::(\d+))?$/.exec(text);
  if (v6) return { host: v6[1] ?? "", port: v6[2] === undefined ? null : Number(v6[2]) };
  const parts = text.split(":");
  if (parts.length === 2 && /^\d+$/.test(parts[1] ?? "")) {
    return { host: parts[0] ?? "", port: Number(parts[1]) };
  }
  return { host: text, port: null };
}

export function parseImport(format: ImportFormat, files: ImportFile[]): ParseResult {
  const result = emptyResult();
  for (const file of files) {
    let parsed: ParseResult;
    try {
      parsed = PARSERS[format](file);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "could not be read";
      parsed = emptyResult();
      parsed.notices.push(`${file.name}: ${reason}`);
    }
    merge(result, parsed);
  }
  return result;
}

const PARSERS: Record<ImportFormat, (file: ImportFile) => ParseResult> = {
  csv: parseCsvImport,
  "ssh-config": parseSshConfig,
  mremoteng: parseMremoteng,
  remmina: parseRemmina,
  "putty-reg": parsePuttyReg,
  "guacamole-xml": parseGuacamoleXml,
};

// ───────────────────────────── CSV ─────────────────────────────

function unguard(value: string): string {
  return /^'[=+\-@]/.test(value) ? value.slice(1) : value;
}

export function parseCsvImport(file: ImportFile): ParseResult {
  const result = emptyResult();
  const rows = parseCsv(file.text);
  const header = rows.shift();
  if (header === undefined) throw new Error("the file is empty");
  const columns = header.cells.map((c) =>
    c
      .trim()
      .toLowerCase()
      .replace(/[\s-]+/g, "_"),
  );
  const index = (name: string): number => columns.indexOf(name);
  if (index("host") === -1) {
    throw new Error(`no "host" column (expected columns: ${CSV_COLUMNS.join(", ")})`);
  }
  const unknown = columns.filter(
    (c) => c !== "" && !(CSV_COLUMNS as readonly string[]).includes(c) && c !== "password",
  );
  if (unknown.length > 0)
    result.notices.push(`${file.name}: ignored columns ${unknown.join(", ")}`);
  const hasPasswordColumn = index("password") !== -1;
  const byIdentity = new Map<string, ParsedCandidate>();
  for (const row of rows) {
    const cell = (name: string): string => {
      const i = index(name);
      return i === -1 ? "" : unguard((row.cells[i] ?? "").trim());
    };
    if (hasPasswordColumn && cell("password") !== "") result.skippedPasswords += 1;
    const host = cell("host");
    const name = cell("name") || host;
    const errors: string[] = [];
    const warnings: string[] = [];
    if (host === "") errors.push("host is empty");
    const osText = cell("os_type").toLowerCase();
    const os = OsTypeSchema.safeParse(osText === "" ? "other" : osText);
    if (!os.success) warnings.push(`unknown os_type "${osText}", using "other"`);
    const key = `${host.toLowerCase()}\u0000${name.toLowerCase()}`;
    let candidate = byIdentity.get(key);
    if (candidate === undefined) {
      candidate = {
        name: clip(name, 128),
        host: clip(host, 253),
        group: cell("group") === "" ? null : clip(cell("group"), 64),
        osType: os.success ? os.data : "other",
        tags: cell("tags")
          .split(/[;|]/)
          .map((t) => t.trim())
          .filter((t) => t !== ""),
        favorite: /^(true|yes|1|y)$/i.test(cell("favorite")),
        notes: cell("notes") === "" ? null : cell("notes"),
        connections: [],
        source: `${file.name} line ${String(row.line)}`,
        errors,
        warnings,
      };
      byIdentity.set(key, candidate);
    } else {
      candidate.errors?.push(...errors);
      candidate.warnings?.push(...warnings);
    }
    const protocolText = cell("protocol").toLowerCase();
    if (protocolText === "") continue;
    const protocol = ProtocolSchema.safeParse(protocolText);
    if (!protocol.success) {
      candidate.errors?.push(`line ${String(row.line)}: unknown protocol "${protocolText}"`);
      continue;
    }
    const port = toPort(cell("port"));
    if (Number.isNaN(port)) {
      candidate.errors?.push(`line ${String(row.line)}: port "${cell("port")}" is not 1-65535`);
      continue;
    }
    let options: Record<string, unknown> = {};
    const optionsText = cell("options_json");
    if (optionsText !== "") {
      try {
        const value: unknown = JSON.parse(optionsText);
        if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error();
        options = value as Record<string, unknown>;
      } catch {
        candidate.errors?.push(`line ${String(row.line)}: options_json is not a JSON object`);
        continue;
      }
    }
    candidate.connections?.push({
      protocol: protocol.data,
      port,
      options,
      username: cell("username") === "" ? null : clip(cell("username"), 128),
    });
  }
  result.candidates.push(...byIdentity.values());
  if (hasPasswordColumn) {
    result.notices.push("The password column was ignored: imports never store passwords.");
  }
  return result;
}

// ───────────────────────────── OpenSSH config ─────────────────────────────

interface SshBlock {
  patterns: string[];
  settings: [string, string][];
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i");
}

function blockMatches(patterns: string[], alias: string): boolean {
  let matched = false;
  for (const pattern of patterns) {
    if (pattern.startsWith("!")) {
      if (globToRegExp(pattern.slice(1)).test(alias)) return false;
    } else if (globToRegExp(pattern).test(alias)) {
      matched = true;
    }
  }
  return matched;
}

/** "[user@]host[:port]" (one ProxyJump hop). */
function parseJump(value: string): { host: string; port: number | null; user: string | null } {
  const at = value.lastIndexOf("@");
  const user = at === -1 ? null : value.slice(0, at);
  const { host, port } = splitHostPort(at === -1 ? value : value.slice(at + 1));
  return { host, port, user };
}

/**
 * OpenSSH client config: every concrete `Host` alias (no * ? or !) becomes a device. Settings
 * follow OpenSSH rules: blocks are read top to bottom and the first value found wins, so
 * `Host *` defaults at the end apply. `Match` blocks and `Include` are not evaluated.
 */
export function parseSshConfig(file: ImportFile): ParseResult {
  const result = emptyResult();
  const blocks: SshBlock[] = [{ patterns: ["*"], settings: [] }];
  let skippingMatch = false;
  let sawMatch = false;
  let sawInclude = false;
  for (const raw of file.text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const match = /^(\S+?)(?:\s*=\s*|\s+)(.*)$/.exec(line);
    if (!match) continue;
    const keyword = (match[1] ?? "").toLowerCase();
    const value = (match[2] ?? "").replace(/^"(.*)"$/, "$1").trim();
    if (keyword === "host") {
      skippingMatch = false;
      blocks.push({ patterns: value.split(/\s+/).filter((p) => p !== ""), settings: [] });
    } else if (keyword === "match") {
      skippingMatch = true;
      sawMatch = true;
    } else if (keyword === "include") {
      sawInclude = true;
    } else if (!skippingMatch) {
      blocks[blocks.length - 1]?.settings.push([keyword, value]);
    }
  }
  const aliases: string[] = [];
  for (const block of blocks.slice(1)) {
    for (const pattern of block.patterns) {
      if (!/[*?!]/.test(pattern) && !aliases.includes(pattern)) aliases.push(pattern);
    }
  }
  const resolve = (alias: string): Map<string, string> => {
    const settings = new Map<string, string>();
    for (const block of blocks) {
      if (!blockMatches(block.patterns, alias)) continue;
      for (const [key, value] of block.settings) if (!settings.has(key)) settings.set(key, value);
    }
    return settings;
  };
  for (const alias of aliases) {
    const settings = resolve(alias);
    const warnings: string[] = [];
    const errors: string[] = [];
    const host = settings.get("hostname") ?? alias;
    const port = toPort(settings.get("port"));
    if (Number.isNaN(port)) errors.push(`Port "${settings.get("port") ?? ""}" is not 1-65535`);
    const options: Record<string, unknown> = {};
    const proxyJump = settings.get("proxyjump");
    if (proxyJump !== undefined && proxyJump.toLowerCase() !== "none") {
      const hops = proxyJump.split(",").map((h) => h.trim());
      if (hops.length > 1) warnings.push("ProxyJump has several hops; only the first one is used");
      const hop = parseJump(hops[0] ?? "");
      // A hop may be another alias from this file: use its HostName / Port / User.
      const hopSettings = aliases.includes(hop.host) ? resolve(hop.host) : null;
      const jumpHost = hopSettings?.get("hostname") ?? hop.host;
      const jumpPort = hop.port ?? toPort(hopSettings?.get("port")) ?? 22;
      const jumpUser = hop.user ?? hopSettings?.get("user") ?? null;
      options.jumpHost = {
        host: jumpHost,
        port: Number.isNaN(jumpPort) ? 22 : jumpPort,
        ...(jumpUser === null ? {} : { username: jumpUser }),
      };
      warnings.push("Jump host imported without a credential; pick one in the device form");
    }
    if (settings.has("proxycommand"))
      warnings.push("ProxyCommand is not supported and was ignored");
    if (settings.has("identityfile")) {
      warnings.push("IdentityFile was not imported: add the key as a credential and attach it");
    }
    if (
      settings.has("localforward") ||
      settings.has("remoteforward") ||
      settings.has("dynamicforward")
    ) {
      warnings.push("Port forwards are not supported and were ignored");
    }
    result.candidates.push({
      name: clip(alias, 128),
      host: clip(host, 253),
      group: null,
      osType: "other",
      connections: [
        {
          protocol: "ssh",
          port: Number.isNaN(port) ? null : port,
          options,
          username: settings.get("user") ?? null,
        },
      ],
      source: `${file.name}: Host ${alias}`,
      errors,
      warnings,
    });
  }
  if (sawMatch) result.notices.push(`${file.name}: Match blocks were skipped`);
  if (sawInclude)
    result.notices.push(`${file.name}: Include lines were not followed; import those files too`);
  if (aliases.length === 0) result.notices.push(`${file.name}: no Host entries without wildcards`);
  return result;
}

// ───────────────────────────── mRemoteNG ─────────────────────────────

const MREMOTE_PROTOCOLS: Record<string, { protocol: Protocol; scheme?: "http" | "https" }> = {
  rdp: { protocol: "rdp" },
  vnc: { protocol: "vnc" },
  ssh1: { protocol: "ssh" },
  ssh2: { protocol: "ssh" },
  telnet: { protocol: "telnet" },
  http: { protocol: "web", scheme: "http" },
  https: { protocol: "web", scheme: "https" },
};

/**
 * mRemoteNG confCons.xml: containers become groups ("Parent / Child"), connections become
 * devices. Passwords in this file are encrypted with mRemoteNG's key; they are never read, only
 * counted. A fully encrypted file (FullFileEncryption="true") cannot be read at all.
 */
export function parseMremoteng(file: ImportFile): ParseResult {
  const result = emptyResult();
  let root: XmlElement;
  try {
    root = parseXml(file.text);
  } catch (error) {
    throw new Error(
      error instanceof XmlError ? `not valid XML (${error.message})` : "not valid XML",
      { cause: error },
    );
  }
  if (localName(root) !== "Connections") throw new Error("not an mRemoteNG confCons.xml file");
  if ((root.attrs.FullFileEncryption ?? "").toLowerCase() === "true") {
    throw new Error(
      "the whole file is encrypted. In mRemoteNG turn off Tools → Options → Security → " +
        '"Encrypt complete connection file", save, and import again (passwords stay out either way)',
    );
  }
  const walk = (nodes: XmlElement[], path: string[]): void => {
    for (const node of nodes) {
      if (localName(node) !== "Node") continue;
      const a = node.attrs;
      const name = (a.Name ?? "").trim();
      if ((a.Type ?? "").toLowerCase() === "container") {
        walk(node.children, [...path, name || "Folder"]);
        continue;
      }
      if ((a.Password ?? "") !== "") result.skippedPasswords += 1;
      const host = (a.Hostname ?? "").trim();
      const errors: string[] = [];
      const warnings: string[] = [];
      if (host === "") errors.push("no hostname");
      const map = MREMOTE_PROTOCOLS[(a.Protocol ?? "").toLowerCase()];
      const connections: ImportConnectionInput[] = [];
      const port = toPort(a.Port);
      if (map === undefined) {
        warnings.push(
          `protocol ${a.Protocol ?? "?"} is not supported; the device has no connection`,
        );
      } else {
        const options: Record<string, unknown> = {};
        if (map.protocol === "rdp" && (a.Domain ?? "").trim() !== "")
          options.domain = a.Domain?.trim();
        if (map.scheme !== undefined) {
          options.scheme = map.scheme;
          options.startPage = "/";
        }
        connections.push({
          protocol: map.protocol,
          port: Number.isNaN(port) ? null : port,
          options,
          username: (a.Username ?? "").trim() === "" ? null : clip((a.Username ?? "").trim(), 128),
        });
      }
      const group = path.length === 0 ? null : clip(path.join(" / "), 64);
      result.candidates.push({
        name: clip(name || host, 128),
        host: clip(host, 253),
        group,
        osType: map?.protocol === "rdp" ? "windows" : "other",
        notes: (a.Descr ?? "").trim() === "" ? null : (a.Descr ?? "").trim(),
        connections,
        source: `${file.name}: ${[...path, name].join(" / ")}`,
        errors,
        warnings,
      });
    }
  };
  walk(root.children, []);
  return result;
}

// ───────────────────────────── Remmina ─────────────────────────────

function parseIni(text: string): Map<string, Map<string, string>> {
  const sections = new Map<string, Map<string, string>>();
  let current = new Map<string, string>();
  sections.set("", current);
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#") || line.startsWith(";")) continue;
    const section = /^\[(.+)\]$/.exec(line);
    if (section) {
      current = new Map();
      sections.set((section[1] ?? "").toLowerCase(), current);
      continue;
    }
    const eq = line.indexOf("=");
    if (eq > 0) current.set(line.slice(0, eq).trim().toLowerCase(), line.slice(eq + 1).trim());
  }
  return sections;
}

/** One .remmina profile per file (several files can be uploaded at once). */
export function parseRemmina(file: ImportFile): ParseResult {
  const result = emptyResult();
  const profile = parseIni(file.text).get("remmina");
  if (profile === undefined) throw new Error("no [remmina] section");
  if ((profile.get("password") ?? "") !== "") result.skippedPasswords += 1;
  const protocolName = (profile.get("protocol") ?? "").toUpperCase();
  const server = profile.get("server") ?? "";
  const errors: string[] = [];
  const warnings: string[] = [];
  const connections: ImportConnectionInput[] = [];
  let host = "";
  const username = profile.get("username") ?? "";
  if (protocolName === "WWW") {
    try {
      const url = new URL(server);
      host = url.hostname;
      connections.push({
        protocol: "web",
        port: url.port === "" ? null : Number(url.port),
        options: {
          scheme: url.protocol === "http:" ? "http" : "https",
          startPage: `${url.pathname}${url.search}` || "/",
        },
        username: null,
      });
    } catch {
      errors.push(`server "${server}" is not a URL`);
    }
  } else {
    const split = splitHostPort(server);
    host = split.host;
    let port = split.port;
    const map: Record<string, Protocol> = { RDP: "rdp", VNC: "vnc", SSH: "ssh", SFTP: "ssh" };
    const protocol = map[protocolName];
    if (protocol === undefined) {
      warnings.push(
        `protocol ${protocolName || "?"} is not supported; the device has no connection`,
      );
    } else {
      if (protocol === "vnc" && port !== null && port < 100) {
        warnings.push(`VNC display :${String(port)} read as port ${String(5900 + port)}`);
        port = 5900 + port;
      }
      if (protocolName === "SFTP") warnings.push("SFTP profile imported as an SSH connection");
      const options: Record<string, unknown> = {};
      const domain = profile.get("domain") ?? "";
      if (protocol === "rdp" && domain !== "") options.domain = domain;
      connections.push({
        protocol,
        port,
        options,
        username: username === "" ? null : clip(username, 128),
      });
    }
  }
  if (host === "") errors.push("no server");
  if ((profile.get("ssh_tunnel_enabled") ?? "0") === "1") {
    warnings.push("Remmina SSH tunnel settings were not imported");
  }
  const name = profile.get("name") ?? file.name.replace(/\.remmina$/i, "");
  const group = profile.get("group") ?? "";
  result.candidates.push({
    name: clip(name || host, 128),
    host: clip(host, 253),
    group: group === "" ? null : clip(group.replace(/\//g, " / "), 64),
    osType: protocolName === "RDP" ? "windows" : "other",
    connections,
    source: file.name,
    errors,
    warnings,
  });
  return result;
}

// ───────────────────────────── PuTTY (.reg export) ─────────────────────────────

/**
 * PuTTY stores sessions in the Windows registry. Export them with
 * `reg export HKCU\Software\SimonTatham\PuTTY\Sessions putty.reg` and import that file.
 */
export function parsePuttyReg(file: ImportFile): ParseResult {
  const result = emptyResult();
  const sections = new Map<string, Map<string, string>>();
  let current: Map<string, string> | null = null;
  for (const raw of file.text.split(/\r?\n/)) {
    const line = raw.trim();
    const header = /^\[HKEY_[^\]]*\\SimonTatham\\PuTTY\\Sessions\\([^\]\\]+)\]$/i.exec(line);
    if (header) {
      current = new Map();
      sections.set(header[1] ?? "", current);
      continue;
    }
    if (line.startsWith("[")) {
      current = null;
      continue;
    }
    if (current === null) continue;
    const value = /^"([^"]+)"=(?:"((?:[^"\\]|\\.)*)"|dword:([0-9a-fA-F]{8}))$/.exec(line);
    if (!value) continue;
    const key = (value[1] ?? "").toLowerCase();
    if (value[3] !== undefined) current.set(key, String(Number.parseInt(value[3], 16)));
    else current.set(key, (value[2] ?? "").replace(/\\(.)/g, "$1"));
  }
  if (sections.size === 0)
    throw new Error(
      "no PuTTY sessions found (export HKCU\\Software\\SimonTatham\\PuTTY\\Sessions)",
    );
  for (const [rawName, values] of sections) {
    let name: string;
    try {
      name = decodeURIComponent(rawName);
    } catch {
      name = rawName;
    }
    const host = values.get("hostname") ?? "";
    if (host === "" && name === "Default Settings") continue;
    const protocolName = (values.get("protocol") ?? "ssh").toLowerCase();
    const errors: string[] = [];
    const warnings: string[] = [];
    if (host === "") errors.push("no host name");
    const connections: ImportConnectionInput[] = [];
    if (protocolName === "ssh" || protocolName === "telnet") {
      const port = toPort(values.get("portnumber"));
      connections.push({
        protocol: protocolName,
        port: Number.isNaN(port) ? null : port,
        options: {},
        username:
          (values.get("username") ?? "") === "" ? null : clip(values.get("username") ?? "", 128),
      });
    } else {
      warnings.push(`protocol ${protocolName} is not supported; the device has no connection`);
    }
    if ((values.get("publickeyfile") ?? "") !== "") {
      warnings.push("The private key file was not imported: add it as a credential");
    }
    // "user@host" in HostName is a PuTTY shortcut.
    const at = host.lastIndexOf("@");
    const cleanHost = at === -1 ? host : host.slice(at + 1);
    const first = connections[0];
    if (at !== -1 && first !== undefined && first.username === null)
      first.username = host.slice(0, at);
    result.candidates.push({
      name: clip(name, 128),
      host: clip(cleanHost, 253),
      group: null,
      osType: "other",
      connections,
      source: `${file.name}: ${name}`,
      errors,
      warnings,
    });
  }
  return result;
}

// ───────────────────────────── Guacamole user-mapping.xml ─────────────────────────────

const MAPPING_PROTOCOLS = new Set(["rdp", "vnc", "ssh", "telnet"]);

export function parseGuacamoleXml(file: ImportFile): ParseResult {
  const result = emptyResult();
  let root: XmlElement;
  try {
    root = parseXml(file.text);
  } catch (error) {
    throw new Error(
      error instanceof XmlError ? `not valid XML (${error.message})` : "not valid XML",
      { cause: error },
    );
  }
  if (localName(root) !== "user-mapping") throw new Error("not a Guacamole user-mapping.xml file");
  let loginPasswords = 0;
  const textOf = (element: XmlElement | undefined): string => (element?.text ?? "").trim();
  const handle = (connection: XmlElement, name: string, source: string): void => {
    const protocol = textOf(connection.children.find((c) => c.name === "protocol")).toLowerCase();
    const params = new Map<string, string>();
    for (const child of connection.children) {
      if (child.name === "param" && child.attrs.name !== undefined) {
        params.set(child.attrs.name.toLowerCase(), child.text.trim());
      }
    }
    if ((params.get("password") ?? "") !== "") result.skippedPasswords += 1;
    if ((params.get("passphrase") ?? "") !== "" || (params.get("private-key") ?? "") !== "") {
      result.skippedPasswords += 1;
    }
    const host = params.get("hostname") ?? "";
    const errors: string[] = host === "" ? ["no hostname parameter"] : [];
    const warnings: string[] = [];
    const connections: ImportConnectionInput[] = [];
    if (!MAPPING_PROTOCOLS.has(protocol)) {
      warnings.push(`protocol ${protocol || "?"} is not supported; the device has no connection`);
    } else {
      const options: Record<string, unknown> = {};
      if (protocol === "rdp") {
        if ((params.get("domain") ?? "") !== "") options.domain = params.get("domain");
        const security = params.get("security");
        if (security === "any" || security === "nla" || security === "tls" || security === "rdp") {
          options.security = security;
        }
        if (params.get("ignore-cert") === "true") options.ignoreCert = true;
      }
      if (protocol === "vnc" && params.get("read-only") === "true") options.readOnly = true;
      const port = toPort(params.get("port"));
      connections.push({
        protocol: protocol as Protocol,
        port: Number.isNaN(port) ? null : port,
        options,
        username:
          (params.get("username") ?? "") === "" ? null : clip(params.get("username") ?? "", 128),
      });
    }
    result.candidates.push({
      name: clip(name || host, 128),
      host: clip(host, 253),
      group: null,
      osType: protocol === "rdp" ? "windows" : "other",
      connections,
      source,
      errors,
      warnings,
    });
  };
  for (const authorize of root.children.filter((c) => c.name === "authorize")) {
    if ((authorize.attrs.password ?? "") !== "") loginPasswords += 1;
    const user = authorize.attrs.username ?? "";
    const named = authorize.children.filter((c) => c.name === "connection");
    for (const connection of named) {
      const name = connection.attrs.name ?? "";
      handle(connection, name, `${file.name}: ${user} / ${name}`);
    }
    if (named.length === 0 && authorize.children.some((c) => c.name === "protocol")) {
      handle(authorize, user, `${file.name}: ${user}`);
    }
  }
  result.skippedPasswords += loginPasswords;
  if (loginPasswords > 0) {
    result.notices.push("Guacamole login passwords (authorize password=...) were ignored.");
  }
  return result;
}
