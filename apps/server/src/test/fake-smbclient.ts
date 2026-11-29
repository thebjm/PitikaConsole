// A stand-in for Samba's smbclient, for tests only. It understands the handful of commands the
// SMB storage adapter sends (ls, mkdir, put, get, del, rename), keeps "shares" in a temp folder,
// checks the password from the -A auth file, and logs every call (arguments, auth file mode and
// folder mode — never the password) so tests can assert how smbclient was invoked.
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface FakeSmbConfig {
  password: string;
  shares: string[];
  supportsEncryption: boolean;
  /** Newer Samba (4.15+) has --client-protection; older uses -e. */
  helpHasProtection: boolean;
}

export interface FakeSmbCall {
  args: string[];
  authFile: string;
  authMode: number;
  dirMode: number;
  username: string | null;
  domain: string | null;
  authHasPassword: boolean;
}

export interface FakeSmbclient {
  binary: string;
  /** Folder that holds one sub-folder per share. */
  root: string;
  calls(): FakeSmbCall[];
  close(): void;
}

const SCRIPT = String.raw`#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const here = path.dirname(fileURLToPath(import.meta.url));
const cfg = JSON.parse(fs.readFileSync(path.join(here, "config.json"), "utf8"));
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("Version 4.19.5-Fake"); process.exit(0); }
if (args[0] === "--help") {
  console.log(cfg.helpHasProtection ? "  --client-protection=sign|encrypt|off" : "  -e, --encrypt");
  process.exit(0);
}
const authFile = args[args.indexOf("-A") + 1];
const content = fs.readFileSync(authFile, "utf8");
const kv = {};
for (const line of content.split("\n")) {
  const i = line.indexOf("=");
  if (i > 0) kv[line.slice(0, i).trim()] = line.slice(i + 1).trim();
}
fs.appendFileSync(path.join(here, "calls.jsonl"), JSON.stringify({
  args, authFile,
  authMode: fs.statSync(authFile).mode & 0o777,
  dirMode: fs.statSync(path.dirname(authFile)).mode & 0o777,
  username: kv.username ?? null, domain: kv.domain ?? null,
  authHasPassword: "password" in kv,
}) + "\n");
const out = (s) => process.stdout.write(s + "\n");
const fail = (s) => { out(s); process.exit(1); };
const encrypt = args.includes("--client-protection=encrypt") || args.includes("-e");
if (encrypt && !cfg.supportsEncryption) fail("session setup failed: NT_STATUS_NOT_SUPPORTED");
if (kv.password !== cfg.password) fail("session setup failed: NT_STATUS_LOGON_FAILURE");
const share = /^\/\/[^/]+\/(.+)$/.exec(args[0])[1];
if (!cfg.shares.includes(share)) fail("tree connect failed: NT_STATUS_BAD_NETWORK_NAME");
const root = path.join(here, "shares", share);
fs.mkdirSync(root, { recursive: true });
const commandText = args[args.indexOf("-c") + 1];
const commands = [];
let current = [], token = "", quoted = false, has = false;
for (const ch of commandText) {
  if (ch === '"') { quoted = !quoted; has = true; continue; }
  if (!quoted && (ch === " " || ch === ";")) {
    if (has) { current.push(token); token = ""; has = false; }
    if (ch === ";") { if (current.length) commands.push(current); current = []; }
    continue;
  }
  token += ch; has = true;
}
if (has) current.push(token);
if (current.length) commands.push(current);
const local = (p) => {
  const resolved = path.resolve(root, p.replace(/\\/g, "/"));
  if (resolved !== root && !resolved.startsWith(root + path.sep)) fail("NT_STATUS_ACCESS_DENIED");
  return resolved;
};
const line = (name, attr, size) =>
  out("  " + name.padEnd(36) + " " + attr.padStart(6) + " " + String(size).padStart(10) + "  Sun Nov 29 10:00:00 2026");
const free = () => out("\n\t\t1000 blocks of size 4096. 500 blocks available");
for (const [cmd, a, b] of commands) {
  if (cmd === "ls") {
    if (a === undefined) {
      for (const e of fs.readdirSync(root, { withFileTypes: true })) {
        line(e.name, e.isDirectory() ? "D" : "A", e.isDirectory() ? 0 : fs.statSync(path.join(root, e.name)).size);
      }
    } else {
      const p = local(a);
      if (!fs.existsSync(p)) fail("NT_STATUS_NO_SUCH_FILE listing \\" + a);
      const st = fs.statSync(p);
      line(path.basename(p), st.isDirectory() ? "D" : "A", st.isDirectory() ? 0 : st.size);
    }
    free();
  } else if (cmd === "mkdir") {
    const p = local(a);
    if (fs.existsSync(p)) fail("NT_STATUS_OBJECT_NAME_COLLISION making remote directory \\" + a);
    if (!fs.existsSync(path.dirname(p))) fail("NT_STATUS_OBJECT_PATH_NOT_FOUND making remote directory \\" + a);
    fs.mkdirSync(p);
  } else if (cmd === "put") {
    const p = local(b);
    if (!fs.existsSync(path.dirname(p))) fail("NT_STATUS_OBJECT_PATH_NOT_FOUND opening remote file \\" + b);
    fs.copyFileSync(a, p);
    out("putting file " + a + " as \\" + b + " (1.0 kb/s) (average 1.0 kb/s)");
  } else if (cmd === "get") {
    const p = local(a);
    if (!fs.existsSync(p)) fail("NT_STATUS_OBJECT_NAME_NOT_FOUND opening remote file \\" + a);
    fs.copyFileSync(p, b);
    out("getting file \\" + a + " of size " + fs.statSync(p).size + " as " + b);
  } else if (cmd === "del") {
    const p = local(a);
    if (!fs.existsSync(p)) fail("NT_STATUS_NO_SUCH_FILE listing \\" + a);
    fs.unlinkSync(p);
  } else if (cmd === "rename") {
    const from = local(a), to = local(b);
    if (!fs.existsSync(from)) fail("NT_STATUS_OBJECT_NAME_NOT_FOUND renaming files \\" + a);
    fs.renameSync(from, to);
  } else {
    fail(cmd + ": command not found");
  }
}
process.exit(0);
`;

export function startFakeSmbclient(config: Partial<FakeSmbConfig> = {}): FakeSmbclient {
  const dir = mkdtempSync(join(tmpdir(), "pitika-fake-smb-"));
  const binary = join(dir, "smbclient.mjs");
  writeFileSync(binary, SCRIPT);
  chmodSync(binary, 0o755);
  const full: FakeSmbConfig = {
    password: "smb-secret-pass",
    shares: ["rec"],
    supportsEncryption: true,
    helpHasProtection: true,
    ...config,
  };
  writeFileSync(join(dir, "config.json"), JSON.stringify(full));
  return {
    binary,
    root: join(dir, "shares"),
    calls: () => {
      const log = join(dir, "calls.jsonl");
      if (!existsSync(log)) return [];
      return readFileSync(log, "utf8")
        .split("\n")
        .filter((l) => l !== "")
        .map((l) => JSON.parse(l) as FakeSmbCall);
    },
    close: () => {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
