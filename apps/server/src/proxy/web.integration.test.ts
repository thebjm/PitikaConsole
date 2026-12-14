// End-to-end web-tab tests: the real app on a loopback port proxying in-process HTTP, HTTPS
// (self-signed) and WebSocket device servers.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as createHttpServer, request as rawRequest } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import type { FastifyInstance } from "fastify";
import { WebSocket, WebSocketServer } from "ws";
import type { RawData } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import type { TestClient } from "../test/helpers.js";
import { FakeClock, login, setupAdmin, testApp } from "../test/helpers.js";

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

interface Device {
  port: number;
  origin: string;
  hits: { method: string; url: string; headers: IncomingMessage["headers"]; body: string }[];
}

function deviceHandler(device: Device) {
  return (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      device.hits.push({
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
        body,
      });
      const url = req.url ?? "/";
      if (url === "/" || url.startsWith("/index")) {
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "x-frame-options": "DENY",
          "content-security-policy": "frame-ancestors 'none'; default-src 'self'",
          "strict-transport-security": "max-age=99999",
          "access-control-allow-origin": "*",
        });
        res.end(
          `<html><head><title>Router</title><link href="/s.css" rel="stylesheet"></head><body>` +
            `<a href="${device.origin}/abs">abs</a><a href="/root">root</a>` +
            `<a href="//evil.example/x">evil</a><form action="/login" method="post"></form>` +
            `</body></html>`,
        );
      } else if (url === "/ada/auth" || url === "/signin") {
        // A single-page app like Underscore ADA/ELA: it routes by location.pathname and
        // loads relative assets; through the proxy both used to break (blank / 404).
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(
          `<html><head><title>SPA</title><script src="assets/app.js"></script></head>` +
            `<body><div id="app"></div><iframe src="inner"></iframe></body></html>`,
        );
      } else if (url === "/s.css") {
        res.writeHead(200, { "content-type": "text/css" });
        res.end("body{background:url(/bg.png)}");
      } else if (url === "/gz") {
        res.writeHead(200, { "content-type": "text/html", "content-encoding": "gzip" });
        res.end(gzipSync('<html><head></head><body><img src="/z.png"></body></html>'));
      } else if (url === "/big.js") {
        // A vendor bundle larger than the HTML/CSS rewrite limit once decoded
        // (Radware Cyber Controller): scripts must stream, not fail.
        const big = `/*${"x".repeat(9 * 1024 * 1024)}*/top.location.href=self.location.href;`;
        res.writeHead(200, {
          "content-type": "application/javascript",
          "content-encoding": "gzip",
        });
        res.end(gzipSync(big));
      } else if (url === "/redir") {
        res.writeHead(302, { location: `${device.origin}/landing?a=1` });
        res.end();
      } else if (url === "/redir-rel") {
        res.writeHead(301, { location: "/rel-landing" });
        res.end();
      } else if (url === "/redir-out") {
        res.writeHead(302, { location: "http://evil.example/steal" });
        res.end();
      } else if (url === "/login") {
        res.writeHead(303, {
          location: "/",
          "set-cookie": ["sid=s3cret; Path=/; HttpOnly", "theme=dark; Path=/"],
        });
        res.end();
      } else if (url.startsWith("/echo")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ headers: req.headers, body, url }));
      } else if (url === "/bin") {
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.end(Buffer.alloc(300_000, 7));
      } else if (url === "/private") {
        if (
          req.headers.authorization !==
          `Basic ${Buffer.from("admin:Dev1ce-Pass").toString("base64")}`
        ) {
          res.writeHead(401, { "www-authenticate": 'Basic realm="dev"' });
          res.end("no");
          return;
        }
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("welcome");
      } else {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("nope");
      }
    });
  };
}

function text(data: RawData): string {
  return (Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as Buffer)).toString("utf8");
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve((server.address() as AddressInfo).port);
    });
  });
}

async function startDevice(): Promise<Device & { wsMessages: string[] }> {
  const device = { port: 0, origin: "", hits: [], wsMessages: [] as string[] } as Device & {
    wsMessages: string[];
  };
  const server = createHttpServer(deviceHandler(device));
  const wss = new WebSocketServer({
    server,
    handleProtocols: (protocols) => (protocols.has("chat") ? "chat" : false),
  });
  wss.on("connection", (socket, req) => {
    socket.send(`hello ${req.headers.cookie ?? "-"} ${req.headers.origin ?? "-"}`);
    socket.on("message", (data, binary) => {
      device.wsMessages.push(text(data));
      socket.send(data, { binary });
    });
  });
  device.port = await listen(server);
  device.origin = `http://127.0.0.1:${String(device.port)}`;
  cleanup.push(
    () =>
      new Promise<void>((resolve) => {
        for (const client of wss.clients) client.terminate();
        wss.close();
        server.closeAllConnections();
        server.close(() => {
          resolve();
        });
      }),
  );
  return device;
}

function selfSigned(): { key: string; cert: string } | null {
  const dir = mkdtempSync(join(tmpdir(), "pitika-cert-"));
  try {
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "2",
        "-subj",
        "/CN=device.test",
        "-keyout",
        join(dir, "key.pem"),
        "-out",
        join(dir, "cert.pem"),
      ],
      { stdio: "ignore" },
    );
    return {
      key: readFileSync(join(dir, "key.pem"), "utf8"),
      cert: readFileSync(join(dir, "cert.pem"), "utf8"),
    };
  } catch {
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

interface Harness {
  app: FastifyInstance;
  clock: FakeClock;
  admin: TestClient;
  base: string;
}

async function harness(env: Record<string, string> = {}): Promise<Harness> {
  const clock = new FakeClock();
  const app = await testApp({ now: clock.now, env });
  cleanup.push(() => app.close());
  await app.listen({ host: "127.0.0.1", port: 0 });
  const port = (app.server.address() as AddressInfo).port;
  const { client: admin } = await setupAdmin(app, clock);
  return { app, clock, admin, base: `http://127.0.0.1:${String(port)}` };
}

async function webDevice(
  client: TestClient,
  url: string,
  options: Record<string, unknown> = {},
  credentialId: string | null = null,
): Promise<string> {
  const response = await client.post("/api/v1/devices", {
    name: "router",
    host: "127.0.0.1",
    osType: "network",
    connections: [{ protocol: "web", credentialId, options: { url, ...options } }],
  });
  expect(response.statusCode, response.body).toBe(201);
  return response.json<{ connections: { id: string }[] }>().connections[0]?.id ?? "";
}

interface Opened {
  session: { id: string; protocol: string };
  web: { proxyBase: string; startPath: string; targetOrigin: string };
}

async function openTab(client: TestClient, connectionId: string): Promise<Opened> {
  const response = await client.post("/api/v1/sessions", { connectionId });
  expect(response.statusCode, response.body).toBe(201);
  return response.json<Opened>();
}

/** A raw request with the exact path given (fetch would normalise it). */
function raw(
  base: string,
  path: string,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; headers: IncomingMessage["headers"]; body: Buffer }> {
  const url = new URL(base);
  return new Promise((resolve, reject) => {
    const req = rawRequest(
      {
        host: url.hostname,
        port: url.port,
        path,
        method: init.method ?? "GET",
        headers: init.headers ?? {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on("error", reject);
    req.end(init.body);
  });
}

describe("web tabs (reverse proxy)", () => {
  it("serves the device through the tab prefix with frame blockers stripped and URLs rewritten", async () => {
    const device = await startDevice();
    const h = await harness();
    const connectionId = await webDevice(h.admin, `${device.origin}/index.html`);
    const tab = await openTab(h.admin, connectionId);
    expect(tab.session.protocol).toBe("web");
    expect(tab.web.startPath).toBe("/index.html");
    expect(tab.web.targetOrigin).toBe(device.origin);
    const p = tab.web.proxyBase;
    expect(p).toMatch(new RegExp(`^/proxy/${connectionId}/[A-Za-z0-9_-]{40,}$`));

    // Bare prefix → start page.
    const start = await raw(h.base, p);
    expect(start.status).toBe(302);
    expect(start.headers.location).toBe(`${p}/index.html`);

    const page = await raw(h.base, `${p}/`, { headers: { "sec-fetch-dest": "iframe" } });
    expect(page.status).toBe(200);
    expect(page.headers["x-frame-options"]).toBeUndefined();
    expect(page.headers["strict-transport-security"]).toBeUndefined();
    expect(page.headers["access-control-allow-origin"]).toBeUndefined();
    expect(page.headers["content-security-policy"]).toContain("sandbox allow-scripts");
    expect(page.headers["content-security-policy"]).not.toContain("allow-same-origin");
    // No frame-ancestors: it would blank frames a device page embeds in itself, because a
    // sandboxed page is an opaque-origin ancestor and no value matches that.
    expect(page.headers["content-security-policy"]).not.toContain("frame-ancestors");
    expect(page.headers["referrer-policy"]).toBe("no-referrer");
    const html = page.body.toString("utf8");
    expect(html).toContain('data-pitika="shim"');
    expect(html).toContain(`href="${p}/abs"`);
    expect(html).toContain(`href="${p}/root"`);
    expect(html).toContain('href="//evil.example/x"');
    expect(html).toContain(`action="${p}/login"`);
    expect(html).toContain(`href="${p}/s.css"`);

    const css = await raw(h.base, `${p}/s.css`);
    expect(css.body.toString()).toBe(`body{background:url(${p}/bg.png)}`);

    const gz = await raw(h.base, `${p}/gz`, { headers: { "accept-encoding": "gzip" } });
    expect(gz.headers["content-encoding"]).toBeUndefined();
    expect(gz.body.toString()).toContain(`src="${p}/z.png"`);

    const bin = await raw(h.base, `${p}/bin`);
    expect(bin.body.length).toBe(300_000);

    // The app's own security headers stay on the app.
    const app = await raw(h.base, "/api/v1/health");
    expect(String(app.headers["content-security-policy"])).toContain("frame-ancestors 'none'");
    expect(String(app.headers["content-security-policy"])).toContain("frame-src 'self'");

    // Audit: open recorded, page contents never.
    const audit = (await h.admin.get("/api/v1/audit?limit=50")).json<{
      items: { action: string; protocol: string | null }[];
    }>();
    expect(audit.items.some((e) => e.action === "web.open" && e.protocol === "web")).toBe(true);
  });

  it("serves a single-page app start page with its relative assets inside the proxy", async () => {
    const device = await startDevice();
    const h = await harness();
    const connectionId = await webDevice(h.admin, `${device.origin}/ada/auth`);
    const tab = await openTab(h.admin, connectionId);
    const p = tab.web.proxyBase;
    const page = await raw(h.base, `${p}/ada/auth`, {
      headers: { "sec-fetch-dest": "iframe" },
    });
    expect(page.status).toBe(200);
    const html = page.body.toString("utf8");
    // Relative assets are resolved against the device document, so they stay in the proxy
    // even though the framed page's address is the device path (the shim strips the prefix).
    expect(html).toContain(`src="${p}/ada/assets/app.js"`);
    expect(html).toContain(`src="${p}/ada/inner"`);
    expect(html).toContain('data-pitika="shim"');
    expect(device.hits.at(-1)?.url).toBe("/ada/auth");
  });

  it("streams large JavaScript bundles through the script rewriter", async () => {
    const device = await startDevice();
    const h = await harness();
    const connectionId = await webDevice(h.admin, `${device.origin}/`);
    const tab = await openTab(h.admin, connectionId);
    const res = await raw(h.base, `${tab.web.proxyBase}/big.js`);
    expect(res.status).toBe(200);
    expect(res.body.length).toBeGreaterThan(9 * 1024 * 1024);
    expect(res.body.toString("latin1")).toContain("__pitikaTopLocation.href=self.location.href;");
  });

  it("rewrites redirects, keeps foreign redirects out, and isolates cookies per connection", async () => {
    const device = await startDevice();
    const h = await harness();
    const connectionId = await webDevice(h.admin, `${device.origin}/`);
    const tab = await openTab(h.admin, connectionId);
    const p = tab.web.proxyBase;

    expect((await raw(h.base, `${p}/redir`)).headers.location).toBe(`${p}/landing?a=1`);
    expect((await raw(h.base, `${p}/redir-rel`)).headers.location).toBe(`${p}/rel-landing`);
    const out = await raw(h.base, `${p}/redir-out`);
    expect(out.headers.location).toBe(
      `${p}/__pitika__/external?url=${encodeURIComponent("http://evil.example/steal")}`,
    );
    const external = await raw(h.base, String(out.headers.location));
    expect(external.status).toBe(200);
    expect(external.body.toString()).toContain("http://evil.example/steal");

    // Device cookies stay on the server; PitikaConsole's own cookie and CSRF never reach the device.
    const loginRes = await raw(h.base, `${p}/login`, { method: "POST", body: "user=a" });
    expect(loginRes.status).toBe(303);
    expect(loginRes.headers["set-cookie"]).toBeUndefined();
    const visible = JSON.parse(
      Buffer.from(String(loginRes.headers["x-pitika-cookies"]), "base64url").toString(),
    ) as { name: string }[];
    expect(visible.map((c) => c.name)).toEqual(["theme"]);
    const echo = await raw(h.base, `${p}/echo`, {
      headers: {
        cookie: String(h.admin.cookie),
        "x-csrf-token": "app-csrf",
        authorization: "Bearer app-token",
        origin: "null",
        "x-forwarded-for": "1.2.3.4",
      },
    });
    const seen = JSON.parse(echo.body.toString()) as { headers: Record<string, string> };
    expect(seen.headers.cookie).toBe("sid=s3cret; theme=dark");
    expect(seen.headers["x-csrf-token"]).toBeUndefined();
    expect(seen.headers.authorization).toBeUndefined();
    expect(seen.headers["x-forwarded-for"]).toBeUndefined();
    expect(seen.headers.host).toBe(`127.0.0.1:${String(device.port)}`);
    expect(seen.headers.origin).toBe(device.origin);
    expect(echo.headers["access-control-allow-origin"]).toBe("null");

    // A second connection to the same device has its own jar.
    const other = await webDevice(h.admin, `${device.origin}/`);
    const tab2 = await openTab(h.admin, other);
    const echo2 = await raw(h.base, `${tab2.web.proxyBase}/echo`);
    expect(
      (JSON.parse(echo2.body.toString()) as { headers: { cookie?: string } }).headers.cookie,
    ).toBeUndefined();

    // document.cookie writes go through the helper endpoint and cannot replace HttpOnly ones.
    const set = await raw(h.base, `${p}/__pitika__/cookie?path=/`, {
      method: "POST",
      body: "sid=hijack; Path=/",
      headers: { "content-type": "text/plain" },
    });
    expect(set.status).toBe(200);
    const echo3 = await raw(h.base, `${p}/echo`);
    expect(
      (JSON.parse(echo3.body.toString()) as { headers: { cookie: string } }).headers.cookie,
    ).toBe("sid=s3cret; theme=dark");

    // CORS preflight from the sandbox is answered locally.
    const before = device.hits.length;
    const preflight = await raw(h.base, `${p}/echo`, {
      method: "OPTIONS",
      headers: { origin: "null", "access-control-request-method": "PUT" },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers["access-control-allow-methods"]).toBe("PUT");
    expect(device.hits.length).toBe(before);
  });

  it("never connects anywhere but the saved origin", async () => {
    const device = await startDevice();
    const evil = await startDevice();
    const h = await harness();
    const connectionId = await webDevice(h.admin, `${device.origin}/`);
    const tab = await openTab(h.admin, connectionId);
    const p = tab.web.proxyBase;
    const evilHost = `127.0.0.1:${String(evil.port)}`;
    for (const path of [
      `${p}//${evilHost}/`,
      `${p}/http://${evilHost}/`,
      `${p}/%2F%2F${evilHost}/`,
      `${p}/\\\\${evilHost}/`,
      `${p}/..%2F..%2F${evilHost}`,
      `${p}/../../${evilHost}/`,
      `${p}/@${evilHost}/`,
      `${p}/%40${evilHost}`,
    ]) {
      await raw(h.base, path);
    }
    expect(evil.hits).toHaveLength(0);
    expect(device.hits.length).toBeGreaterThan(0);

    // The token only opens its own connection; unknown tokens and other ids get nothing.
    const otherId = await webDevice(h.admin, `${evil.origin}/`);
    const token = p.split("/")[3] ?? "";
    expect((await raw(h.base, `/proxy/${otherId}/${token}/`)).status).toBe(404);
    expect((await raw(h.base, `/proxy/${connectionId}/${"A".repeat(43)}/`)).status).toBe(404);
    expect((await raw(h.base, `/proxy/${connectionId}/`)).status).toBe(404);
    expect(evil.hits).toHaveLength(0);
  });

  it("checks roles, the vault, limits, and ends tabs on close and sign-out", async () => {
    const device = await startDevice();
    const h = await harness({ PITIKA_WEB_MAX_SESSIONS_PER_USER: "2" });
    const cred = await h.admin.post("/api/v1/credentials", {
      label: "router admin",
      username: "admin",
      secretType: "password",
      secret: "Dev1ce-Pass",
    });
    expect(cred.statusCode, cred.body).toBe(201);
    const credentialId = cred.json<{ id: string }>().id;
    const connectionId = await webDevice(h.admin, `${device.origin}/`, {}, credentialId);

    // Signed out → 401; viewers → 403.
    const anonymous = await raw(h.base, "/api/v1/sessions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ connectionId }),
    });
    expect(anonymous.status).toBe(401);
    await h.admin.post("/api/v1/users", {
      username: "viewer1",
      password: "Viewer-Strong-Pass-42",
      role: "viewer",
    });
    const viewer = await login(h.app, "viewer1", "Viewer-Strong-Pass-42", h.clock);
    expect((await viewer.post("/api/v1/sessions", { connectionId })).statusCode).toBe(403);

    // Basic auth from the vault, injected server-side only.
    const tab = await openTab(h.admin, connectionId);
    const p = tab.web.proxyBase;
    const priv = await raw(h.base, `${p}/private`);
    expect(priv.body.toString()).toBe("welcome");
    expect(JSON.stringify(priv.headers)).not.toContain("Dev1ce-Pass");

    // Limit, then the list and DELETE.
    const credTab = await openTab(h.admin, connectionId);
    expect((await h.admin.post("/api/v1/sessions", { connectionId })).statusCode).toBe(429);
    const list = (await h.admin.get("/api/v1/sessions")).json<{
      items: { id: string; protocol: string }[];
    }>();
    expect(list.items.filter((s) => s.protocol === "web")).toHaveLength(2);
    expect((await h.admin.delete(`/api/v1/sessions/${tab.session.id}`)).statusCode).toBe(204);
    expect((await raw(h.base, `${p}/private`)).status).toBe(404);

    // Locked vault: open tabs with a credential show a 423 page; new ones are refused.
    const second = list.items.find((s) => s.id !== tab.session.id);
    expect(second).toBeDefined();
    await h.admin.post("/api/v1/vault/lock");
    const secondBase = (await h.admin.get("/api/v1/sessions")).json<{ items: { id: string }[] }>();
    expect(secondBase.items).toHaveLength(1);
    expect((await h.admin.post("/api/v1/sessions", { connectionId })).statusCode).toBe(423);
    const lockedPage = await raw(h.base, `${credTab.web.proxyBase}/private`);
    expect(lockedPage.status).toBe(423);
    expect(lockedPage.body.toString()).toContain("Vault locked");
    await h.admin.delete(`/api/v1/sessions/${second?.id ?? ""}`);
    const open = await openTab(h.admin, await webDevice(h.admin, `${device.origin}/`));
    const noCred = await raw(h.base, `${open.web.proxyBase}/echo`);
    expect(noCred.status).toBe(200);

    // Sign-out ends every tab of that sign-in.
    await h.admin.post("/api/v1/auth/logout");
    expect((await raw(h.base, `${open.web.proxyBase}/echo`)).status).toBe(404);
    const audit = h.app.ctx.audit.list({ limit: 100 });
    expect(audit.items.filter((e) => e.action === "web.close").length).toBeGreaterThanOrEqual(2);
  });

  it("serves a self-signed HTTPS device only when the connection ignores certificate errors", async (t) => {
    const pair = selfSigned();
    if (pair === null) {
      t.skip();
      return;
    }
    const device = { port: 0, origin: "", hits: [] } as Device;
    const server = createHttpsServer(pair, deviceHandler(device));
    device.port = await listen(server);
    device.origin = `https://127.0.0.1:${String(device.port)}`;
    cleanup.push(
      () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => {
            resolve();
          });
        }),
    );
    const h = await harness();
    const strict = await openTab(h.admin, await webDevice(h.admin, `${device.origin}/`));
    const refused = await raw(h.base, `${strict.web.proxyBase}/echo`);
    expect(refused.status).toBe(502);
    expect(refused.body.toString()).toContain("Ignore certificate errors");

    const relaxed = await openTab(
      h.admin,
      await webDevice(h.admin, `${device.origin}/`, { ignoreCert: true, hostHeader: "router.lan" }),
    );
    const ok = await raw(h.base, `${relaxed.web.proxyBase}/echo`);
    expect(ok.status).toBe(200);
    expect((JSON.parse(ok.body.toString()) as { headers: { host: string } }).headers.host).toBe(
      "router.lan",
    );
  });

  it("relays WebSockets with device cookies, subprotocols and the device origin", async () => {
    const device = await startDevice();
    const h = await harness();
    const connectionId = await webDevice(h.admin, `${device.origin}/`);
    const tab = await openTab(h.admin, connectionId);
    const p = tab.web.proxyBase;
    await raw(h.base, `${p}/login`, { method: "POST" });

    const wsBase = h.base.replace("http:", "ws:");
    const socket = new WebSocket(`${wsBase}${p}/live`, ["chat"], { origin: "null" });
    cleanup.push(() => {
      socket.terminate();
    });
    const messages: string[] = [];
    socket.on("message", (data) => messages.push(text(data)));
    await new Promise<void>((resolve, reject) => {
      socket.once("open", () => {
        resolve();
      });
      socket.once("error", reject);
    });
    expect(socket.protocol).toBe("chat");
    socket.send("ping");
    const deadline = Date.now() + 5000;
    while (messages.length < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(messages[0]).toBe(`hello sid=s3cret; theme=dark ${device.origin}`);
    expect(messages[1]).toBe("ping");

    // Foreign page origins and unknown tokens cannot open the relay.
    await expect(
      new Promise((resolve, reject) => {
        const bad = new WebSocket(`${wsBase}${p}/live`, { origin: "http://evil.example" });
        bad.once("open", resolve);
        bad.once("unexpected-response", (_r, res) => {
          reject(new Error(`HTTP ${String(res.statusCode)}`));
        });
        bad.once("error", reject);
      }),
    ).rejects.toThrow("HTTP 403");
    await expect(
      new Promise((resolve, reject) => {
        const bad = new WebSocket(`${wsBase}/proxy/${connectionId}/${"B".repeat(43)}/live`);
        bad.once("open", resolve);
        bad.once("unexpected-response", (_r, res) => {
          reject(new Error(`HTTP ${String(res.statusCode)}`));
        });
        bad.once("error", reject);
      }),
    ).rejects.toThrow("HTTP 404");

    // Closing the tab closes its sockets.
    const closed = new Promise<void>((resolve) =>
      socket.once("close", () => {
        resolve();
      }),
    );
    await h.admin.delete(`/api/v1/sessions/${tab.session.id}`);
    await closed;
  });

  it("answers frame navigations that escape the prefix with the hand-back page", async () => {
    const h = await harness();
    const escape = await raw(h.base, "/login?next=1", { headers: { "sec-fetch-dest": "iframe" } });
    expect(escape.status).toBe(200);
    expect(escape.body.toString()).toContain("kind:'escape'");
    expect(String(escape.headers["content-security-policy"])).toContain("sandbox allow-scripts");
    // API paths and normal navigations are unaffected.
    const api = await raw(h.base, "/api/v1/health", { headers: { "sec-fetch-dest": "iframe" } });
    expect(api.body.toString()).not.toContain("escape");
  });
});

describe("web connection address (scheme / host / port / start page)", () => {
  async function device2(client: TestClient, connection: Record<string, unknown>) {
    return client.post("/api/v1/devices", {
      name: "dash",
      host: "127.0.0.1",
      osType: "linux",
      connections: [{ protocol: "web", ...connection }],
    });
  }

  it("connects to the port field and opens the start page, keeping ?query and #hash", async () => {
    const device = await startDevice();
    const h = await harness();
    const created = await device2(h.admin, {
      port: device.port,
      options: { scheme: "http", startPage: "/index.html?x=1#/dash" },
    });
    expect(created.statusCode, created.body).toBe(201);
    const connection = created.json<{ connections: { id: string; port: number }[] }>()
      .connections[0];
    expect(connection?.port).toBe(device.port);
    const tab = await openTab(h.admin, connection?.id ?? "");
    expect(tab.web.targetOrigin).toBe(device.origin);
    expect(tab.web.startPath).toBe("/index.html?x=1#/dash");
    const p = tab.web.proxyBase;
    const start = await raw(h.base, p);
    expect(start.status).toBe(302);
    expect(start.headers.location).toBe(`${p}/index.html?x=1#/dash`);
    const page = await raw(h.base, `${p}/index.html?x=1`);
    expect(page.status).toBe(200);
    expect(device.hits.at(-1)?.url).toBe("/index.html?x=1");
  });

  it("converts an older single-URL connection: the URL's port wins over a stale port field", async () => {
    const device = await startDevice();
    const h = await harness();
    const created = await device2(h.admin, {
      port: 443,
      options: { url: `${device.origin}/index.html`, ignoreCert: true },
    });
    expect(created.statusCode, created.body).toBe(201);
    const connection = created.json<{
      connections: { id: string; port: number; options: Record<string, unknown> }[];
    }>().connections[0];
    expect(connection?.port).toBe(device.port);
    expect(connection?.options).toMatchObject({
      scheme: "http",
      host: "127.0.0.1",
      startPage: "/index.html",
      ignoreCert: true,
    });
    expect(connection?.options).not.toHaveProperty("url");
    const tab = await openTab(h.admin, connection?.id ?? "");
    expect(tab.web.startPath).toBe("/index.html");
    expect(tab.web.targetOrigin).toBe(device.origin);
  });

  it("rejects start pages that point anywhere but the device", async () => {
    const h = await harness();
    for (const startPage of ["//evil.example/", "http://evil.example/", "/\\evil", "login"]) {
      const response = await device2(h.admin, {
        port: 8080,
        options: { scheme: "http", startPage },
      });
      expect(response.statusCode, startPage).toBe(400);
    }
    const ok = await device2(h.admin, { port: 8080, options: { scheme: "http" } });
    const id = ok.json<{ connections: { id: string }[] }>().connections[0]?.id ?? "";
    const patched = await h.admin.patch(`/api/v1/connections/${id}`, {
      options: { scheme: "http", startPage: "//evil.example" },
    });
    expect(patched.statusCode).toBe(400);
  });

  it("replaces options on update, so a cleared field really goes away", async () => {
    const h = await harness();
    const created = await device2(h.admin, {
      port: 8080,
      options: { scheme: "http", hostHeader: "dashboard", ignoreCert: true },
    });
    const id = created.json<{ connections: { id: string }[] }>().connections[0]?.id ?? "";
    const patched = await h.admin.patch(`/api/v1/connections/${id}`, {
      port: 3001,
      options: { scheme: "http", startPage: "/login" },
    });
    expect(patched.statusCode, patched.body).toBe(200);
    const body = patched.json<{ port: number; options: Record<string, unknown> }>();
    expect(body.port).toBe(3001);
    expect(body.options).toEqual({ scheme: "http", startPage: "/login", ignoreCert: false });
  });
});
