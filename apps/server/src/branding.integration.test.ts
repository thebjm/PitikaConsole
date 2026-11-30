import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { BrandingSchema, COPYRIGHT_NOTICE } from "@pitikaconsole/shared";
import { totpCode } from "./auth/totp.js";
import { ADMIN, FakeClock, TestClient, enrollMfa, login, testApp } from "./test/helpers.js";

let app: FastifyInstance | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
});

function png(width: number, height: number, extra = 0): Buffer {
  const bytes = Buffer.alloc(33 + extra);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0);
  bytes.writeUInt32BE(13, 8);
  bytes.write("IHDR", 12, "ascii");
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}

const logoBody = (bytes: Buffer, contentType = "image/png") => ({
  logo: { contentType, dataBase64: bytes.toString("base64") },
});

/** Superuser (setup with e-mail) + a second, ordinary admin. */
async function start() {
  const clock = new FakeClock();
  app = await testApp({ now: clock.now });
  const head = new TestClient(app);
  const setup = await head.post("/api/v1/setup", { ...ADMIN, email: "head@example.test" });
  expect(setup.statusCode, setup.body).toBe(200);
  const enroll = await head.post("/api/v1/auth/mfa/enroll");
  const { secret } = enroll.json<{ secret: string }>();
  expect(
    (await head.post("/api/v1/auth/mfa/verify", { code: totpCode(secret, clock.now()) }))
      .statusCode,
  ).toBe(200);
  clock.advance(30_000);
  const password = "Strong-Pass-42!-x7";
  const created = await head.post("/api/v1/users", { username: "admin2", password, role: "admin" });
  expect(created.statusCode, created.body).toBe(201);
  const admin2 = await login(app, "admin2", password, clock);
  await enrollMfa(admin2, clock);
  return { app, head, admin2 };
}

describe("organisation branding", () => {
  it("is public to read and starts with the defaults", async () => {
    const { app } = await start();
    const anonymous = new TestClient(app);
    const response = await anonymous.get("/api/v1/branding");
    expect(response.statusCode).toBe(200);
    const body = BrandingSchema.parse(response.json());
    expect(body).toMatchObject({ organizationName: null, logoUrl: null });
    expect(body.version).not.toBe("");
    expect((await anonymous.get("/api/v1/branding/logo")).statusCode).toBe(404);
    expect(COPYRIGHT_NOTICE).toContain("Bhaskar J Mudoi");
  });

  it("can only be changed by the superuser; admins and anonymous callers are refused", async () => {
    const { app, head, admin2 } = await start();
    const anonymous = new TestClient(app);
    expect((await anonymous.put("/api/v1/branding", { organizationName: "X" })).statusCode).toBe(
      401,
    );
    const denied = await admin2.put("/api/v1/branding", { organizationName: "Hijack" });
    expect(denied.statusCode).toBe(403);
    expect(denied.json<{ error: { code: string } }>().error.code).toBe("superuser_required");
    expect((await admin2.delete("/api/v1/branding")).statusCode).toBe(403);
    expect(
      app.ctx.audit
        .list({ limit: 10, action: "access.denied" })
        .items.some((e) => JSON.stringify(e.detail).includes("superuser")),
    ).toBe(true);

    const ok = await head.put("/api/v1/branding", {
      organizationName: "Acme Networks Ltd",
      ...logoBody(png(200, 80)),
    });
    expect(ok.statusCode, ok.body).toBe(200);
    const branding = BrandingSchema.parse(ok.json());
    expect(branding).toMatchObject({
      organizationName: "Acme Networks Ltd",
      logoType: "image/png",
      logoWidth: 200,
      logoHeight: 80,
    });
    expect(branding.logoUrl).toMatch(/^\/api\/v1\/branding\/logo\?v=[0-9a-f]{16}$/);

    // The logo is served to anyone, with safe headers and long caching for the hashed URL.
    const logo = await anonymous.get(branding.logoUrl ?? "");
    expect(logo.statusCode).toBe(200);
    expect(logo.headers["content-type"]).toBe("image/png");
    expect(logo.headers["x-content-type-options"]).toBe("nosniff");
    expect(logo.headers["cache-control"]).toContain("immutable");
    expect(logo.rawPayload.equals(png(200, 80))).toBe(true);
    const plain = await anonymous.get("/api/v1/branding/logo");
    expect(plain.headers["cache-control"]).toBe("no-cache");
    const etag = String(plain.headers.etag);
    const notModified = await anonymous.request({
      method: "GET",
      url: "/api/v1/branding/logo",
      headers: { "if-none-match": etag },
    });
    expect(notModified.statusCode).toBe(304);

    const audit = app.ctx.audit.list({ limit: 5, action: "settings.branding.update" }).items;
    expect(audit[0]?.result).toBe("success");

    // A new logo gets a new URL (cache busting).
    const next = BrandingSchema.parse(
      (await head.put("/api/v1/branding", logoBody(png(64, 64)))).json(),
    );
    expect(next.logoUrl).not.toBe(branding.logoUrl);
    expect(next.organizationName).toBe("Acme Networks Ltd");

    // Reset restores the defaults.
    const reset = await head.delete("/api/v1/branding");
    expect(reset.statusCode).toBe(200);
    expect(BrandingSchema.parse(reset.json())).toMatchObject({
      organizationName: null,
      logoUrl: null,
    });
    expect((await anonymous.get("/api/v1/branding/logo")).statusCode).toBe(404);
    expect(app.ctx.audit.list({ limit: 5, action: "settings.branding.reset" }).items).toHaveLength(
      1,
    );
  });

  it("validates uploads: type by magic bytes, no SVG, size and pixel limits", async () => {
    const { head } = await start();
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>');
    expect((await head.put("/api/v1/branding", logoBody(svg, "image/svg+xml"))).statusCode).toBe(
      400,
    );
    // An SVG (or anything else) renamed to .png is refused by its content.
    const disguised = await head.put("/api/v1/branding", logoBody(svg, "image/png"));
    expect(disguised.statusCode).toBe(400);
    expect(disguised.json<{ error: { code: string } }>().error.code).toBe("invalid_logo");
    expect(
      (await head.put("/api/v1/branding", logoBody(png(10, 10), "image/jpeg"))).statusCode,
    ).toBe(400);
    expect((await head.put("/api/v1/branding", logoBody(png(9000, 10)))).statusCode).toBe(400);
    const tooBig = await head.put("/api/v1/branding", logoBody(png(10, 10, 1024 * 1024)));
    expect([400, 413]).toContain(tooBig.statusCode);
    expect(
      (await head.put("/api/v1/branding", { organizationName: "Bad\u0007Name" })).statusCode,
    ).toBe(400);
    // Nothing was stored.
    expect(BrandingSchema.parse((await head.get("/api/v1/branding")).json()).logoUrl).toBeNull();
  });
});
