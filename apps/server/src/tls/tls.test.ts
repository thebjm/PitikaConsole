import { X509Certificate } from "node:crypto";
import { request as httpsRequest } from "node:https";
import type { AddressInfo } from "node:net";
import type { TLSSocket } from "node:tls";
import { request as httpRequest } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { TlsCertificateInfoSchema, TlsStatusSchema } from "@pitikaconsole/shared";
import { AuthKey } from "../auth/auth-key.js";
import { eq } from "drizzle-orm";
import { openDatabase } from "../db/index.js";
import { appSettings } from "../db/schema.js";
import { FakeClock, setupAdmin, testApp } from "../test/helpers.js";
import { TEST_PFX_BASE64, TEST_PFX_PASSWORD } from "../test/tls-fixtures.js";
import { CertificateError, describeCertificate, preparePem, preparePfx } from "./certificate.js";
import { TlsManager } from "./manager.js";
import { redirectLocation, startHttpRedirect } from "./redirect.js";
import { generateSelfSigned, ipBytes } from "./x509.js";
import type { FastifyInstance } from "fastify";

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

/** GET over HTTPS without trusting the certificate; returns the status and peer certificate. */
function httpsGet(
  port: number,
  path: string,
): Promise<{ status: number; body: string; fp: string }> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      { host: "127.0.0.1", port, path, rejectUnauthorized: false, agent: false },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (body += chunk));
        res.on("end", () => {
          const socket = res.socket as unknown as TLSSocket;
          resolve({
            status: res.statusCode ?? 0,
            body,
            fp: socket.getPeerCertificate().fingerprint256,
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("self-signed certificate generation (Node crypto only)", () => {
  it("builds a valid X.509 v3 certificate with DNS and IP SANs", () => {
    const now = new Date(Date.UTC(2026, 10, 29));
    const { certPem, keyPem } = generateSelfSigned({
      names: ["localhost", "127.0.0.1", "::1", "192.168.77.129", "pitika.home.arpa"],
      now,
      days: 825,
    });
    const cert = new X509Certificate(certPem);
    expect(cert.subjectAltName).toBe(
      "DNS:localhost, IP Address:127.0.0.1, IP Address:0:0:0:0:0:0:0:1, IP Address:192.168.77.129, DNS:pitika.home.arpa",
    );
    expect(cert.ca).toBe(true);
    expect(cert.keyUsage).toEqual(["1.3.6.1.5.5.7.3.1"]);
    expect(cert.verify(cert.publicKey)).toBe(true);
    expect(new Date(cert.validTo).getTime()).toBe(now.getTime() + 825 * 86_400_000);
    expect(keyPem).toContain("BEGIN PRIVATE KEY");
    expect(cert.checkHost("pitika.home.arpa")).toBe("pitika.home.arpa");
    expect(cert.checkIP("192.168.77.129")).toBe("192.168.77.129");
  });

  it("encodes IPv6 addresses", () => {
    expect(ipBytes("::1").toString("hex")).toBe("00000000000000000000000000000001");
    expect(ipBytes("fe80::1:2").toString("hex")).toBe("fe800000000000000000000000010002");
    expect(ipBytes("::ffff:10.0.0.1").toString("hex")).toBe("00000000000000000000ffff0a000001");
  });
});

describe("certificate upload validation", () => {
  const a = generateSelfSigned({ names: ["a.example"] });
  const b = generateSelfSigned({ names: ["b.example"] });

  it("accepts a matching PEM pair and describes it", () => {
    const material = preparePem({ certificate: a.certPem, privateKey: a.keyPem });
    const info = describeCertificate(material.certPem, "uploaded", "pem");
    expect(TlsCertificateInfoSchema.parse(info)).toMatchObject({
      sans: ["a.example"],
      selfSigned: true,
      keyType: "EC prime256v1",
      chainLength: 1,
      expired: false,
    });
  });

  it("rejects a key that does not match the certificate", () => {
    expect(() => preparePem({ certificate: a.certPem, privateKey: b.keyPem })).toThrow(
      /does not match/,
    );
  });

  it("rejects garbage", () => {
    expect(() => preparePem({ certificate: "hello", privateKey: a.keyPem })).toThrow(
      CertificateError,
    );
    expect(() => preparePem({ certificate: a.certPem, privateKey: "nope" })).toThrow(
      /not valid PEM/,
    );
  });

  it("reads a .pfx with its password and refuses a wrong one", async () => {
    const pfx = Buffer.from(TEST_PFX_BASE64, "base64");
    const material = await preparePfx(pfx, TEST_PFX_PASSWORD);
    const info = describeCertificate(material.certPem, "uploaded", "pfx");
    expect(info.sans).toEqual(["pfx-test.example", "10.0.0.5"]);
    expect(info.subject).toBe("CN=pfx-test.example");
    await expect(preparePfx(pfx, "wrong")).rejects.toThrow(/wrong password/);
  });
});

describe("TlsManager storage", () => {
  it("stores the key sealed with auth.key and renews when names change", async () => {
    const database = openDatabase(":memory:");
    const authKey = await AuthKey.load(":memory:");
    const clock = new FakeClock();
    const first = new TlsManager({
      db: database.db,
      authKey,
      extraSans: [],
      enabled: true,
      httpRedirectPort: null,
      now: clock.now,
    });
    first.init();
    const fp1 = first.info()?.fingerprintSha256;
    // The stored row contains no PEM text: the key is sealed.
    const raw = JSON.stringify(
      database.db.select().from(appSettings).where(eq(appSettings.key, "tls")).get(),
    );
    expect(raw).not.toContain("PRIVATE KEY");
    // Same names: reused.
    const again = new TlsManager({
      db: database.db,
      authKey,
      extraSans: [],
      enabled: true,
      httpRedirectPort: null,
      now: clock.now,
    });
    again.init();
    expect(again.info()?.fingerprintSha256).toBe(fp1);
    // A new PITIKA_TLS_SAN name: regenerated with it.
    const more = new TlsManager({
      db: database.db,
      authKey,
      extraSans: ["192.168.77.129"],
      enabled: true,
      httpRedirectPort: null,
      now: clock.now,
    });
    more.init();
    expect(more.info()?.fingerprintSha256).not.toBe(fp1);
    expect(more.info()?.sans).toContain("192.168.77.129");
    database.close();
  });
});

describe("built-in HTTPS server", () => {
  it("serves HTTPS, hot-reloads an uploaded certificate and offers it for download", async () => {
    const clock = new FakeClock(Date.now());
    const app = await testApp({ now: clock.now, env: { PITIKA_TLS: "on" } });
    apps.push(app);
    await app.listen({ host: "127.0.0.1", port: 0 });
    const port = (app.server.address() as AddressInfo).port;

    const health = await httpsGet(port, "/api/v1/health");
    expect(health.status).toBe(200);
    const selfSignedFp = app.ctx.tls.info()?.fingerprintSha256;
    expect(health.fp).toBe(selfSignedFp);

    const { client } = await setupAdmin(app, clock);
    const status = TlsStatusSchema.parse((await client.get("/api/v1/settings/tls")).json());
    expect(status).toMatchObject({ enabled: true, certificate: { source: "self-signed" } });

    // Mismatched upload: refused, nothing changes.
    const a = generateSelfSigned({ names: ["new.example"] });
    const b = generateSelfSigned({ names: ["other.example"] });
    const bad = await client.put("/api/v1/settings/tls/certificate", {
      kind: "pem",
      certificate: a.certPem,
      privateKey: b.keyPem,
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toMatchObject({ error: { code: "invalid_certificate" } });

    // Good upload: new handshakes get the new certificate without a restart.
    const good = await client.put("/api/v1/settings/tls/certificate", {
      kind: "pem",
      certificate: a.certPem,
      privateKey: a.keyPem,
    });
    expect(good.statusCode).toBe(200);
    const uploaded = TlsStatusSchema.parse(good.json());
    expect(uploaded.certificate).toMatchObject({ source: "uploaded", sans: ["new.example"] });
    const after = await httpsGet(port, "/api/v1/health");
    expect(after.fp).toBe(uploaded.certificate?.fingerprintSha256);
    expect(after.fp).not.toBe(selfSignedFp);

    // .pfx upload works the same way.
    const pfx = await client.put("/api/v1/settings/tls/certificate", {
      kind: "pfx",
      pfxBase64: TEST_PFX_BASE64,
      passphrase: TEST_PFX_PASSWORD,
    });
    expect(pfx.statusCode).toBe(200);
    expect(TlsStatusSchema.parse(pfx.json()).certificate?.format).toBe("pfx");

    // Download (public) returns the PEM in use.
    const download = await app.inject({ method: "GET", url: "/api/v1/tls/certificate.pem" });
    expect(download.statusCode).toBe(200);
    expect(download.headers["content-disposition"]).toContain("pitikaconsole.crt");
    expect(new X509Certificate(download.body).subject).toBe("CN=pfx-test.example");

    // Back to self-signed.
    const reset = await client.post("/api/v1/settings/tls/self-signed");
    expect(TlsStatusSchema.parse(reset.json()).certificate?.source).toBe("self-signed");

    const actions = app.ctx.audit
      .list({ limit: 50, action: "settings.tls.*" })
      .items.map((e) => `${e.action}:${e.result}`);
    expect(actions).toEqual([
      "settings.tls.self_signed:success",
      "settings.tls.upload:success",
      "settings.tls.upload:success",
      "settings.tls.upload:failure",
    ]);
  });

  it("is admin-only for the settings routes", async () => {
    const app = await testApp();
    apps.push(app);
    const response = await app.inject({ method: "GET", url: "/api/v1/settings/tls" });
    expect(response.statusCode).toBe(401);
  });

  it("stays plain HTTP when PITIKA_TLS is off (dev mode)", async () => {
    const app = await testApp();
    apps.push(app);
    await app.listen({ host: "127.0.0.1", port: 0 });
    const port = (app.server.address() as AddressInfo).port;
    const status = await new Promise<number>((resolve, reject) => {
      httpRequest({ host: "127.0.0.1", port, path: "/api/v1/health" }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      })
        .on("error", reject)
        .end();
    });
    expect(status).toBe(200);
    expect(app.ctx.tls.status().enabled).toBe(false);
  });
});

describe("HTTP → HTTPS redirect", () => {
  it("builds safe locations", () => {
    expect(redirectLocation("192.168.77.129:8080", "/login?x=1", 8443)).toBe(
      "https://192.168.77.129:8443/login?x=1",
    );
    expect(redirectLocation("pitika.lan", "/", 443)).toBe("https://pitika.lan/");
    expect(redirectLocation("[fe80::1]:80", "//evil.example/", 8443)).toBe(
      "https://[fe80::1]:8443/",
    );
    expect(redirectLocation("evil.example/x", "/", 8443)).toBeNull();
    expect(redirectLocation(undefined, "/", 8443)).toBeNull();
  });

  it("answers with 308", async () => {
    const fixed = await startHttpRedirect({ host: "127.0.0.1", port: 0, httpsPort: 8443 });
    try {
      const { status, location } = await new Promise<{ status: number; location: string }>(
        (resolve, reject) => {
          httpRequest(
            {
              host: "127.0.0.1",
              port: fixed.port,
              path: "/x",
              headers: { host: "pitika.lan:8080" },
            },
            (res) => {
              res.resume();
              resolve({ status: res.statusCode ?? 0, location: String(res.headers.location) });
            },
          )
            .on("error", reject)
            .end();
        },
      );
      expect(status).toBe(308);
      expect(location).toBe("https://pitika.lan:8443/x");
    } finally {
      await fixed.close();
    }
  });
});
