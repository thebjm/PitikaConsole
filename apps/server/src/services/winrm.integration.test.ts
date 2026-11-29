// End-to-end Services tests over WinRM: the real app talking to the in-process fake WinRM server
// (NTLM-sealed HTTP and HTTPS), answering like PowerShell would. The fake is not Windows.
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { WebSocket } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { parseServiceLogMessage } from "@pitikaconsole/shared";
import type {
  ServiceDetails,
  ServiceListResponse,
  ServiceLogServerMessage,
  ServiceTestResponse,
} from "@pitikaconsole/shared";
import type { TestClient } from "../test/helpers.js";
import { FakeClock, giveVaultAccess, login, setupAdmin, testApp } from "../test/helpers.js";
import { startFakeWinrm } from "../test/fake-winrm.js";
import type { FakeCommandReply, FakeWinrm } from "../test/fake-winrm.js";

const USER = "WINPC\\admin";
const PASSWORD = "Win-Device-Pass-9";
const cleanup: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

interface WinService {
  Name: string;
  DisplayName: string;
  Status: string;
  StartType: string;
}

/** Answers the fixed PowerShell scripts from services/commands.ts. */
function powershell(services: WinService[]) {
  return (script: string): FakeCommandReply => {
    if (script.includes("Win32_OperatingSystem")) {
      return { stdout: "WINPC · Microsoft Windows 11 Pro · PowerShell 5.1 · 2 services\r\n" };
    }
    if (script.includes("Get-Service | Select-Object")) return { stdout: JSON.stringify(services) };
    const action = /(Start|Stop|Restart)-Service -Name '([^']+)'/.exec(script);
    if (action) {
      const svc = services.find((s) => s.Name === action[2]);
      if (!svc) {
        return {
          exitCode: 1,
          stderr: `#< CLIXML\r\n<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04"><S S="Error">Start-Service : Cannot find any service with service name '${action[2] ?? ""}'._x000D__x000A_</S></Objs>`,
        };
      }
      svc.Status = action[1] === "Stop" ? "Stopped" : "Running";
      return {};
    }
    const details = /\$g=Get-Service -Name '([^']+)'/.exec(script);
    if (details) {
      const svc = services.find((s) => s.Name === details[1]);
      if (!svc) return { exitCode: 1, stderr: "Cannot find any service with service name." };
      return {
        stdout: JSON.stringify({
          service: svc,
          cim: { PathName: "C:\\svc.exe", StartName: "LocalSystem", ProcessId: 42 },
        }),
      };
    }
    if (script.includes("Get-WinEvent")) {
      return {
        endless: true,
        stdout:
          "2026-11-29T10:00:00+05:30 [Information] The Print Spooler service entered the running state.\r\n#pitika-heartbeat\r\n",
      };
    }
    return { exitCode: 1, stderr: "unknown script" };
  };
}

interface Harness {
  app: FastifyInstance;
  clock: FakeClock;
  admin: TestClient;
  base: string;
  winrm: FakeWinrm;
  services: WinService[];
}

async function harness(https: boolean): Promise<Harness> {
  const services: WinService[] = [
    { Name: "Spooler", DisplayName: "Print Spooler", Status: "Running", StartType: "Automatic" },
    {
      Name: "MSSQL$SQLEXPRESS",
      DisplayName: "SQL Server (SQLEXPRESS)",
      Status: "Stopped",
      StartType: "Manual",
    },
  ];
  const winrm = await startFakeWinrm({
    https,
    auth: "ntlm",
    username: USER,
    password: PASSWORD,
    onCommand: powershell(services),
  });
  cleanup.push(() => winrm.close());
  const clock = new FakeClock();
  const app = await testApp({ now: clock.now });
  cleanup.push(() => app.close());
  await app.listen({ host: "127.0.0.1", port: 0 });
  const port = (app.server.address() as AddressInfo).port;
  const { client: admin } = await setupAdmin(app, clock);
  return { app, clock, admin, base: `127.0.0.1:${String(port)}`, winrm, services };
}

async function addDevice(
  h: Harness,
  options: Record<string, unknown>,
  password = PASSWORD,
): Promise<string> {
  const cred = await h.admin.post("/api/v1/credentials", {
    label: "win admin",
    username: USER,
    secretType: "password",
    secret: password,
  });
  expect(cred.statusCode, cred.body).toBe(201);
  const response = await h.admin.post("/api/v1/devices", {
    name: "winpc",
    host: "127.0.0.1",
    osType: "windows",
    connections: [
      {
        protocol: "winrm",
        port: h.winrm.port,
        credentialId: cred.json<{ id: string }>().id,
        options,
      },
    ],
  });
  expect(response.statusCode, response.body).toBe(201);
  return response.json<{ connections: { id: string }[] }>().connections[0]?.id ?? "";
}

function openLogs(
  h: Harness,
  token: string,
): Promise<{ messages: ServiceLogServerMessage[]; socket: WebSocket }> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://${h.base}/api/v1/tunnels/logs?token=${token}`, {
      headers: { origin: `http://${h.base}` },
    });
    const messages: ServiceLogServerMessage[] = [];
    socket.on("message", (data) => {
      const parsed = parseServiceLogMessage((data as Buffer).toString("utf8"));
      if (parsed.ok) messages.push(parsed.message);
    });
    socket.once("open", () => {
      resolve({ messages, socket });
    });
    socket.once("unexpected-response", (_req, res) => {
      reject(new Error(`HTTP ${String(res.statusCode)}`));
    });
  });
}

async function until(predicate: () => boolean, what: string, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe("services: Windows over WinRM", () => {
  it("lists, details, acts (audited), tests and follows events over sealed HTTP", async () => {
    const h = await harness(false);
    const id = await addDevice(h, { useHttps: false });

    const test = await h.admin.post(`/api/v1/services/${id}/test`);
    expect(test.statusCode, test.body).toBe(200);
    expect(test.json<ServiceTestResponse>()).toMatchObject({
      ok: true,
      message: "WINPC · Microsoft Windows 11 Pro · PowerShell 5.1 · 2 services",
    });
    expect(test.json<ServiceTestResponse>().target).toContain("WinRM HTTP, encrypted");
    expect(h.app.ctx.audit.list({ limit: 10, action: "service.test" }).items[0]).toMatchObject({
      result: "success",
      protocol: "winrm",
    });

    const list = await h.admin.get(`/api/v1/services/${id}`);
    expect(list.statusCode, list.body).toBe(200);
    const body = list.json<ServiceListResponse>();
    expect(body.kind).toBe("windows");
    expect(body.items.map((i) => [i.id, i.status])).toEqual([
      ["MSSQL$SQLEXPRESS", "stopped"],
      ["Spooler", "running"],
    ]);
    // Everything went encrypted; nothing was sent as plain SOAP.
    expect(h.winrm.plaintextRejected).toBe(0);
    expect(h.winrm.authentications[0]).toMatchObject({ user: "admin", domain: "WINPC" });

    const details = await h.admin.get(`/api/v1/services/${id}/items/Spooler`);
    expect(details.statusCode, details.body).toBe(200);
    expect(details.json<ServiceDetails>().properties.StartName).toBe("LocalSystem");

    const start = await h.admin.post(
      `/api/v1/services/${id}/items/${encodeURIComponent("MSSQL$SQLEXPRESS")}/actions`,
      { action: "start", confirm: true },
    );
    expect(start.statusCode, start.body).toBe(200);
    expect(start.json()).toMatchObject({ item: { id: "MSSQL$SQLEXPRESS", status: "running" } });
    const audit = h.app.ctx.audit.list({ limit: 50, action: "service.start" }).items[0];
    expect(audit).toMatchObject({
      target: "windows:MSSQL$SQLEXPRESS",
      protocol: "winrm",
      result: "success",
    });
    expect(JSON.stringify(h.app.ctx.audit.list({ limit: 200 }).items)).not.toContain(PASSWORD);

    const missing = await h.admin.post(`/api/v1/services/${id}/items/Nope/actions`, {
      action: "stop",
      confirm: true,
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ error: { code: "not_found" } });

    const bad = await h.admin.post(
      `/api/v1/services/${id}/items/${encodeURIComponent("Spooler'; Stop-Computer; '")}/actions`,
      { action: "stop", confirm: true },
    );
    expect(bad.statusCode).toBe(400);

    const ticket = await h.admin.post(`/api/v1/services/${id}/items/Spooler/logs`);
    expect(ticket.statusCode, ticket.body).toBe(201);
    const logs = await openLogs(h, ticket.json<{ token: string }>().token);
    const lines = () => logs.messages.flatMap((m) => (m.type === "lines" ? m.lines : []));
    await until(() => lines().length >= 2, "event lines");
    expect(lines()[0]).toBe(
      "2026-11-29T10:00:00+05:30 [Information] The Print Spooler service entered the running state.",
    );
    expect(lines()).not.toContain("#pitika-heartbeat");
    logs.socket.close();
    await until(() => h.winrm.openShells.size === 0, "log shell deleted");
    expect(h.winrm.signals).toBeGreaterThanOrEqual(1);
  });

  it("works over HTTPS with the listener certificate pasted as CA", async () => {
    const h = await harness(true);
    const id = await addDevice(h, { caCertPem: h.winrm.certPem });
    const list = await h.admin.get(`/api/v1/services/${id}`);
    expect(list.statusCode, list.body).toBe(200);
    expect(h.winrm.authentications[0]?.channelBinding).toBe(true);
    // Without the CA (and without "ignore"), the self-signed certificate is refused.
    const strict = await addDevice(h, {});
    const refused = await h.admin.get(`/api/v1/services/${strict}`);
    expect(refused.statusCode).toBe(502);
    expect(refused.json()).toMatchObject({ error: { code: "connect_failed" } });
    const relaxed = await addDevice(h, { ignoreCert: true });
    expect((await h.admin.get(`/api/v1/services/${relaxed}`)).statusCode).toBe(200);
  });

  it("reports a wrong password, refuses Basic over HTTP and needs the vault", async () => {
    const h = await harness(false);
    const wrong = await addDevice(h, { useHttps: false }, "not-the-password");
    const refused = await h.admin.get(`/api/v1/services/${wrong}`);
    expect(refused.statusCode).toBe(502);
    expect(refused.json()).toMatchObject({ error: { code: "auth_failed" } });
    expect(refused.body).not.toContain("not-the-password");

    const basic = await h.admin.post("/api/v1/devices", {
      name: "basic-http",
      host: "127.0.0.1",
      osType: "windows",
      connections: [{ protocol: "winrm", port: 5985, options: { useHttps: false, auth: "basic" } }],
    });
    expect(basic.statusCode).toBe(400);

    const id = await addDevice(h, { useHttps: false });
    h.app.ctx.vault.lock("manual");
    const locked = await h.admin.get(`/api/v1/services/${id}`);
    expect(locked.statusCode).toBe(423);
  });

  it("lets viewers read but not act, test or follow logs", async () => {
    const h = await harness(false);
    const id = await addDevice(h, { useHttps: false });
    const created = await h.admin.post("/api/v1/users", {
      username: "viewer1",
      password: "Viewer-Strong-Pass-42",
      role: "viewer",
    });
    const viewer = await login(h.app, "viewer1", "Viewer-Strong-Pass-42", h.clock);
    await giveVaultAccess(h.admin, created.json<{ id: string }>().id, viewer);
    expect((await viewer.get(`/api/v1/services/${id}`)).statusCode).toBe(200);
    expect(
      (
        await viewer.post(`/api/v1/services/${id}/items/Spooler/actions`, {
          action: "stop",
          confirm: true,
        })
      ).statusCode,
    ).toBe(403);
    expect((await viewer.post(`/api/v1/services/${id}/test`)).statusCode).toBe(403);
    expect((await viewer.post(`/api/v1/services/${id}/items/Spooler/logs`)).statusCode).toBe(403);
    expect(h.services.find((s) => s.Name === "Spooler")?.Status).toBe("Running");
  });
});
