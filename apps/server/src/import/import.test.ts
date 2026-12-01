import { afterEach, describe, expect, it } from "vitest";
import type { ImportPreviewResponse } from "@pitikaconsole/shared";
import { CSV_TEMPLATE } from "@pitikaconsole/shared";
import type { TestClient } from "../test/helpers.js";
import { FakeClock, giveVaultAccess, login, setupAdmin, testApp } from "../test/helpers.js";
import { csvField, parseCsv, toCsv } from "./csv.js";
import {
  parseCsvImport,
  parseGuacamoleXml,
  parseImport,
  parseMremoteng,
  parsePuttyReg,
  parseSshConfig,
  splitHostPort,
} from "./parsers.js";
import { XmlError, parseXml } from "./xml.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

describe("CSV reader / writer", () => {
  it("handles quotes, commas, newlines and CRLF", () => {
    const rows = parseCsv('a,"b,c","d ""q"""\r\n"multi\nline",x,\r\n');
    expect(rows.map((r) => r.cells)).toEqual([
      ["a", "b,c", 'd "q"'],
      ["multi\nline", "x", ""],
    ]);
    expect(toCsv([["a,b", 'q"', null]])).toBe('"a,b","q""",\r\n');
  });

  it("guards against spreadsheet formula injection", () => {
    expect(csvField("=HYPERLINK(1)")).toBe("'=HYPERLINK(1)");
    expect(csvField("+1")).toBe("'+1");
    expect(csvField("plain")).toBe("plain");
  });
});

describe("safe XML parser", () => {
  it("parses elements, attributes and predefined entities", () => {
    const root = parseXml('<?xml version="1.0"?><a x="1 &amp; 2"><b>t&lt;</b><!-- c --><c/></a>');
    expect(root.name).toBe("a");
    expect(root.attrs.x).toBe("1 & 2");
    expect(root.children.map((c) => c.name)).toEqual(["b", "c"]);
    expect(root.children[0]?.text).toBe("t<");
  });

  it("refuses DOCTYPE / entity declarations and malformed input", () => {
    expect(() =>
      parseXml('<!DOCTYPE a [<!ENTITY x SYSTEM "file:///etc/passwd">]><a>&x;</a>'),
    ).toThrow(XmlError);
    expect(() => parseXml("<a><b></a>")).toThrow(XmlError);
    expect(() => parseXml("not xml")).toThrow(XmlError);
  });
});

describe("parsers", () => {
  it("reads the CSV template and groups rows into devices", () => {
    const result = parseCsvImport({ name: "t.csv", text: CSV_TEMPLATE });
    expect(result.candidates.map((c) => c.name)).toEqual(["web-01", "desk-pc", "switch-1"]);
    expect(result.candidates[0]).toMatchObject({
      host: "192.168.1.10",
      group: "Servers",
      osType: "linux",
      tags: ["prod", "web"],
      connections: [
        { protocol: "ssh", port: 22, username: "admin" },
        { protocol: "web", port: 443, options: { scheme: "https", startPage: "/" } },
      ],
    });
  });

  it("reports malformed CSV rows and never reads the password column", () => {
    const text = [
      "name,host,protocol,port,options_json,password",
      "a,,ssh,22,,",
      "b,10.0.0.2,gopher,70,,",
      "c,10.0.0.3,ssh,99999,,",
      "d,10.0.0.4,ssh,22,{bad,hunter2",
    ].join("\n");
    const result = parseCsvImport({ name: "bad.csv", text });
    expect(result.skippedPasswords).toBe(1);
    expect(JSON.stringify(result)).not.toContain("hunter2");
    const errors = Object.fromEntries(result.candidates.map((c) => [c.name, c.errors]));
    expect(errors.a).toContain("host is empty");
    expect(errors.b?.[0]).toMatch(/unknown protocol/);
    expect(errors.c?.[0]).toMatch(/not 1-65535/);
    expect(errors.d?.[0]).toMatch(/options_json/);
    expect(() => parseCsvImport({ name: "x.csv", text: "name,address\n" })).toThrow(
      /no "host" column/,
    );
  });

  it("reads ~/.ssh/config: aliases, defaults, ProxyJump, and skips wildcards", () => {
    const text = `
# comment
Host bastion
  HostName 203.0.113.5
  User jump
  Port 2222

Host web db
  HostName %h.internal
  ProxyJump bastion

Host nas
  HostName 192.168.1.50
  User admin
  IdentityFile ~/.ssh/id_ed25519

Host *.example.com !skip
  User wild

Match host foo
  User matched

Host *
  User fallback
  Port 22
`;
    const result = parseSshConfig({ name: "config", text });
    expect(result.candidates.map((c) => c.name)).toEqual(["bastion", "web", "db", "nas"]);
    const byName = Object.fromEntries(result.candidates.map((c) => [c.name, c]));
    expect(byName.bastion?.connections?.[0]).toMatchObject({ port: 2222, username: "jump" });
    expect(byName.web?.connections?.[0]).toMatchObject({
      username: "fallback",
      port: 22,
      options: { jumpHost: { host: "203.0.113.5", port: 2222, username: "jump" } },
    });
    expect(byName.nas?.warnings?.join(" ")).toMatch(/IdentityFile/);
    expect(result.notices.join(" ")).toMatch(/Match blocks/);
  });

  it("reads mRemoteNG folders as groups and only counts passwords", () => {
    const text = `<?xml version="1.0" encoding="utf-8"?>
<mrng:Connections xmlns:mrng="http://mremoteng.org" Name="Connections" FullFileEncryption="false" Protected="abc">
  <Node Name="Office" Type="Container">
    <Node Name="Servers" Type="Container">
      <Node Name="dc01" Type="Connection" Hostname="192.168.1.5" Protocol="RDP" Port="3389" Username="admin" Domain="CORP" Password="ENCRYPTEDBLOB==" Descr="Domain controller"/>
      <Node Name="lnx" Type="Connection" Hostname="192.168.1.6" Protocol="SSH2" Port="22" Username="root" Password=""/>
    </Node>
    <Node Name="printer" Type="Connection" Hostname="192.168.1.9" Protocol="HTTPS" Port="443"/>
  </Node>
  <Node Name="odd" Type="Connection" Hostname="10.0.0.1" Protocol="IntApp" Port="1"/>
  <Node Name="nohost" Type="Connection" Hostname="" Protocol="SSH2"/>
</mrng:Connections>`;
    const result = parseMremoteng({ name: "confCons.xml", text });
    expect(result.skippedPasswords).toBe(1);
    expect(JSON.stringify(result)).not.toContain("ENCRYPTEDBLOB");
    const [dc, lnx, printer, odd, nohost] = result.candidates;
    expect(dc).toMatchObject({
      name: "dc01",
      group: "Office / Servers",
      osType: "windows",
      notes: "Domain controller",
      connections: [
        { protocol: "rdp", port: 3389, username: "admin", options: { domain: "CORP" } },
      ],
    });
    expect(lnx?.connections?.[0]).toMatchObject({ protocol: "ssh", username: "root" });
    expect(printer).toMatchObject({
      group: "Office",
      connections: [{ protocol: "web", options: { scheme: "https", startPage: "/" } }],
    });
    expect(odd?.connections).toEqual([]);
    expect(odd?.warnings?.[0]).toMatch(/not supported/);
    expect(nohost?.errors).toContain("no hostname");
    expect(() =>
      parseMremoteng({
        name: "e.xml",
        text: '<Connections FullFileEncryption="true">x</Connections>',
      }),
    ).toThrow(/encrypted/);
  });

  it("reads Remmina profiles, one per file", () => {
    const rdp = `[remmina]\nname=Desk\nprotocol=RDP\nserver=192.168.1.20:3390\nusername=bob\ndomain=HOME\npassword=c2VjcmV0\ngroup=Office/PCs\n`;
    const vnc = `[remmina]\nname=Pi\nprotocol=VNC\nserver=192.168.1.30:1\n`;
    const www = `[remmina]\nname=Router\nprotocol=WWW\nserver=https://192.168.1.1:8443/admin\n`;
    const result = parseImport("remmina", [
      { name: "desk.remmina", text: rdp },
      { name: "pi.remmina", text: vnc },
      { name: "router.remmina", text: www },
      { name: "broken.remmina", text: "nothing here" },
    ]);
    expect(result.skippedPasswords).toBe(1);
    expect(result.candidates[0]).toMatchObject({
      name: "Desk",
      host: "192.168.1.20",
      group: "Office / PCs",
      connections: [{ protocol: "rdp", port: 3390, username: "bob", options: { domain: "HOME" } }],
    });
    expect(result.candidates[1]?.connections?.[0]).toMatchObject({ protocol: "vnc", port: 5901 });
    expect(result.candidates[2]).toMatchObject({
      host: "192.168.1.1",
      connections: [
        { protocol: "web", port: 8443, options: { scheme: "https", startPage: "/admin" } },
      ],
    });
    expect(result.notices).toContain("broken.remmina: no [remmina] section");
  });

  it("reads a PuTTY .reg export", () => {
    const text = [
      "Windows Registry Editor Version 5.00",
      "",
      "[HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\Default%20Settings]",
      '"HostName"=""',
      "",
      "[HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\core%20switch]",
      '"HostName"="admin@192.168.1.2"',
      '"Protocol"="telnet"',
      '"PortNumber"=dword:00000017',
      "",
      "[HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\web]",
      '"HostName"="192.168.1.10"',
      '"Protocol"="ssh"',
      '"PortNumber"=dword:00000016',
      '"UserName"="deploy"',
      '"PublicKeyFile"="C:\\\\keys\\\\web.ppk"',
      "",
      "[HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\serial]",
      '"HostName"="COM1"',
      '"Protocol"="serial"',
    ].join("\r\n");
    const result = parsePuttyReg({ name: "putty.reg", text });
    expect(result.candidates.map((c) => c.name)).toEqual(["core switch", "web", "serial"]);
    expect(result.candidates[0]).toMatchObject({
      host: "192.168.1.2",
      connections: [{ protocol: "telnet", port: 23, username: "admin" }],
    });
    expect(result.candidates[1]?.connections?.[0]).toMatchObject({
      protocol: "ssh",
      port: 22,
      username: "deploy",
    });
    expect(result.candidates[1]?.warnings?.[0]).toMatch(/private key/);
    expect(result.candidates[2]?.connections).toEqual([]);
    expect(() => parsePuttyReg({ name: "x.reg", text: "nothing" })).toThrow(/no PuTTY sessions/);
  });

  it("reads Guacamole user-mapping.xml without passwords", () => {
    const text = `<user-mapping>
  <authorize username="bob" password="loginpw">
    <connection name="Win">
      <protocol>rdp</protocol>
      <param name="hostname">192.168.1.20</param>
      <param name="port">3389</param>
      <param name="username">bob</param>
      <param name="password">rdp-secret</param>
      <param name="security">nla</param>
      <param name="ignore-cert">true</param>
    </connection>
  </authorize>
  <authorize username="alice" password="pw2">
    <protocol>vnc</protocol>
    <param name="hostname">192.168.1.30</param>
    <param name="port">5900</param>
  </authorize>
</user-mapping>`;
    const result = parseGuacamoleXml({ name: "user-mapping.xml", text });
    expect(result.skippedPasswords).toBe(3);
    const serialized = JSON.stringify(result);
    for (const secret of ["loginpw", "rdp-secret", "pw2"]) expect(serialized).not.toContain(secret);
    expect(result.candidates[0]).toMatchObject({
      name: "Win",
      connections: [
        {
          protocol: "rdp",
          port: 3389,
          username: "bob",
          options: { security: "nla", ignoreCert: true },
        },
      ],
    });
    expect(result.candidates[1]).toMatchObject({ name: "alice", host: "192.168.1.30" });
    // XXE attempt: rejected, reported as a notice, nothing parsed.
    const xxe = parseImport("guacamole-xml", [
      {
        name: "evil.xml",
        text: '<!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]><user-mapping>&e;</user-mapping>',
      },
    ]);
    expect(xxe.candidates).toEqual([]);
    expect(xxe.notices[0]).toMatch(/evil.xml: not valid XML/);
  });

  it("splits host:port forms", () => {
    expect(splitHostPort("h:22")).toEqual({ host: "h", port: 22 });
    expect(splitHostPort("[fe80::1]:22")).toEqual({ host: "fe80::1", port: 22 });
    expect(splitHostPort("fe80::1")).toEqual({ host: "fe80::1", port: null });
  });
});

describe("import routes", () => {
  async function harness() {
    const clock = new FakeClock();
    const app = await testApp({ now: clock.now });
    cleanup.push(() => app.close());
    const { client: admin } = await setupAdmin(app, clock);
    const user = async (username: string, role: "operator" | "viewer"): Promise<TestClient> => {
      await admin.post("/api/v1/users", {
        username,
        password: "Strong-Password-For-Tests-42",
        role,
      });
      return login(app, username, "Strong-Password-For-Tests-42", clock);
    };
    return { app, admin, user };
  }

  it("previews without writing, dedupes, suggests credentials, dry-runs and commits", async () => {
    const { admin, user } = await harness();
    const cred = await admin.post("/api/v1/credentials", {
      label: "admin key",
      username: "admin",
      secretType: "password",
      secret: "pw-not-in-import",
    });
    expect(cred.statusCode).toBe(201);
    const credId = cred.json<{ id: string }>().id;
    const existing = await admin.post("/api/v1/devices", {
      name: "web-01",
      host: "192.168.1.10",
      osType: "linux",
      connections: [],
    });
    expect(existing.statusCode).toBe(201);

    const text = `${CSV_TEMPLATE}desk-pc,192.168.1.20,Office,windows,,true,,vnc,5900,,\r\n`;
    const preview = await admin.post("/api/v1/import/preview", {
      format: "csv",
      files: [{ name: "hosts.csv", text }],
    });
    expect(preview.statusCode, preview.body).toBe(200);
    const body = preview.json<ImportPreviewResponse>();
    expect(body.rows.map((r) => r.name)).toEqual(["web-01", "desk-pc", "switch-1"]);
    expect(body.rows[0]?.duplicateOf).toMatchObject({ name: "web-01" });
    expect(body.rows[0]?.connections[0]?.credentialId).toBe(credId);
    expect(body.rows[1]?.connections.map((c) => c.protocol)).toEqual(["rdp", "vnc"]);
    expect((await admin.get("/api/v1/devices")).json<{ items: unknown[] }>().items).toHaveLength(1);

    const previewOnly = new Set(["key", "errors", "warnings", "duplicateOf", "duplicateInImport"]);
    const devices = body.rows.map((row) =>
      Object.fromEntries(Object.entries(row).filter(([k]) => !previewOnly.has(k))),
    );
    const dry = await admin.post("/api/v1/import/commit", { source: "csv", dryRun: true, devices });
    expect(dry.json()).toMatchObject({
      dryRun: true,
      created: [
        { name: "desk-pc", id: null },
        { name: "switch-1", id: null },
      ],
      skipped: [{ name: "web-01" }],
      groupsCreated: ["Office", "Network"],
    });
    expect((await admin.get("/api/v1/devices")).json<{ items: unknown[] }>().items).toHaveLength(1);

    // Attaching a shared credential needs shared vault access: an operator without it is refused,
    // and gets no credential suggestions in the preview.
    const operator = await user("oper1", "operator");
    const refused = await operator.post("/api/v1/import/commit", { source: "csv", devices });
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toMatchObject({ error: { code: "no_shared_vault_access" } });
    const opPreview = await operator.post("/api/v1/import/preview", {
      format: "csv",
      files: [{ name: "hosts.csv", text }],
    });
    expect(opPreview.json<ImportPreviewResponse>().rows[0]?.connections[0]?.credentialId).toBe(
      null,
    );
    const operatorMe = (await operator.get("/api/v1/auth/me")).json<{ user: { id: string } }>();
    await giveVaultAccess(admin, operatorMe.user.id, operator);
    const committed = await operator.post("/api/v1/import/commit", { source: "csv", devices });
    expect(committed.statusCode, committed.body).toBe(200);
    expect(committed.json<{ created: unknown[] }>().created).toHaveLength(2);
    const list = (await admin.get("/api/v1/devices")).json<{
      items: {
        name: string;
        notes: string | null;
        groupId: string | null;
        connections: { credentialId: string | null }[];
      }[];
    }>().items;
    expect(list.map((d) => d.name).sort()).toEqual(["desk-pc", "switch-1", "web-01"]);
    const desk = list.find((d) => d.name === "desk-pc");
    expect(desk?.notes).toContain("Usernames from import (attach a credential): rdp: bob");
    expect(desk?.groupId).not.toBeNull();

    // Second commit: everything is a duplicate now.
    const again = await operator.post("/api/v1/import/commit", { source: "csv", devices });
    expect(again.json<{ created: unknown[] }>().created).toEqual([]);

    // Viewers cannot import.
    const viewer = await user("viewer1", "viewer");
    expect(
      (await viewer.post("/api/v1/import/preview", { format: "csv", files: [{ name: "a", text }] }))
        .statusCode,
    ).toBe(403);
    expect(
      (await viewer.post("/api/v1/import/commit", { source: "csv", devices })).statusCode,
    ).toBe(403);

    const audit = (await admin.get("/api/v1/audit?limit=100")).json<{
      items: { action: string; detail: unknown }[];
    }>().items;
    const imports = audit.filter((a) => a.action === "inventory.import");
    expect(imports).toHaveLength(2);
    expect(JSON.stringify(audit)).not.toContain("pw-not-in-import");
  });

  it("refuses to set the admin-only record flag through an import and exports CSV that round-trips", async () => {
    const { admin, user } = await harness();
    const operator = await user("oper1", "operator");
    const created = await admin.post("/api/v1/devices", {
      name: "rec",
      host: "192.168.1.77",
      osType: "linux",
      tags: ["a", "b"],
      connections: [
        { protocol: "ssh", port: 22, options: { record: true } },
        { protocol: "web", port: 8080, options: { scheme: "http", startPage: "/x" } },
      ],
    });
    expect(created.statusCode, created.body).toBe(201);
    // Operators cannot turn recording on through the device form...
    const denied = await operator.post("/api/v1/devices", {
      name: "rec2",
      host: "192.168.1.78",
      osType: "linux",
      connections: [{ protocol: "ssh", port: 22, options: { record: true } }],
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.json()).toMatchObject({ error: { code: "admin_only_option" } });
    // ...and an import drops the flag instead.
    const imported = await operator.post("/api/v1/import/commit", {
      source: "csv",
      devices: [
        {
          name: "rec3",
          host: "192.168.1.79",
          connections: [{ protocol: "ssh", options: { record: true } }],
        },
      ],
    });
    expect(imported.statusCode, imported.body).toBe(200);

    expect((await operator.get("/api/v1/export?format=csv")).statusCode).toBe(403);
    const csv = await admin.get("/api/v1/export?format=csv");
    expect(csv.statusCode).toBe(200);
    expect(csv.headers["content-type"]).toContain("text/csv");
    expect(csv.body).not.toContain("record");
    const reparsed = parseCsvImport({ name: "export.csv", text: csv.body });
    const rec = reparsed.candidates.find((c) => c.name === "rec");
    expect(rec).toMatchObject({
      host: "192.168.1.77",
      tags: ["a", "b"],
      connections: [
        { protocol: "ssh", port: 22, options: {} },
        { protocol: "web", port: 8080, options: { scheme: "http", startPage: "/x" } },
      ],
    });
    const devices = (await admin.get("/api/v1/devices")).json<{
      items: { name: string; connections: { options: Record<string, unknown> }[] }[];
    }>().items;
    expect(devices.find((d) => d.name === "rec3")?.connections[0]?.options.record).not.toBe(true);
  });
});
