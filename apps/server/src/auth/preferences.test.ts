import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { DEFAULT_PREFERENCES, UserPreferencesSchema } from "@pitikaconsole/shared";
import { staticCacheControl } from "../app.js";
import { FakeClock, TestClient, login, setupAdmin, testApp } from "../test/helpers.js";

let app: FastifyInstance | undefined;
const cleanup: (() => void)[] = [];

afterEach(async () => {
  await app?.close();
  app = undefined;
  for (const fn of cleanup.splice(0)) fn();
});

const layout = {
  version: 1,
  savedAt: "2026-11-29T08:00:00.000Z",
  dockview: { grid: { root: {} }, panels: { welcome: { id: "welcome" } } },
};

describe("user preferences API", () => {
  it("returns defaults, saves a partial update and keeps users apart", async () => {
    const clock = new FakeClock();
    app = await testApp({ now: clock.now });
    const { client: admin } = await setupAdmin(app, clock);

    const first = await admin.get("/api/v1/me/preferences");
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual(DEFAULT_PREFERENCES);

    const saved = await admin.put("/api/v1/me/preferences", {
      theme: "dark",
      accent: "pitika",
      terminal: { fontSize: 16 },
      layout,
    });
    expect(saved.statusCode, saved.body).toBe(200);
    const body = UserPreferencesSchema.parse(saved.json());
    expect(body).toMatchObject({
      theme: "dark",
      accent: "pitika",
      terminal: { theme: "follow-app", fontSize: 16 },
      layout,
    });
    // A second partial update keeps the other fields.
    await admin.put("/api/v1/me/preferences", { terminal: { theme: "solarized-dark" } });
    expect((await admin.get("/api/v1/me/preferences")).json()).toMatchObject({
      theme: "dark",
      terminal: { theme: "solarized-dark", fontSize: 16 },
      layout,
    });

    // A viewer has its own document, and may write it.
    const created = await admin.post("/api/v1/users", {
      username: "viewer1",
      password: "Viewer-Strong-Pass-42",
      role: "viewer",
    });
    expect(created.statusCode).toBe(201);
    const viewer = await login(app, "viewer1", "Viewer-Strong-Pass-42", clock);
    expect((await viewer.get("/api/v1/me/preferences")).json()).toEqual(DEFAULT_PREFERENCES);
    expect((await viewer.put("/api/v1/me/preferences", { theme: "light" })).statusCode).toBe(200);
    expect((await admin.get("/api/v1/me/preferences")).json()).toMatchObject({ theme: "dark" });
  });

  it("refuses anonymous access, missing CSRF, unknown keys and oversized layouts", async () => {
    const clock = new FakeClock();
    app = await testApp({ now: clock.now });
    const { client: admin } = await setupAdmin(app, clock);
    const anon = new TestClient(app);
    expect((await anon.get("/api/v1/me/preferences")).statusCode).toBe(401);
    expect((await anon.put("/api/v1/me/preferences", { theme: "dark" })).statusCode).toBe(401);

    const noCsrf = await admin.request({
      method: "PUT",
      url: "/api/v1/me/preferences",
      payload: { theme: "dark" },
      csrf: false,
    });
    expect(noCsrf.statusCode).toBe(403);

    expect((await admin.put("/api/v1/me/preferences", { password: "x" })).statusCode).toBe(400);
    expect((await admin.put("/api/v1/me/preferences", { theme: "neon" })).statusCode).toBe(400);
    const big = { ...layout, dockview: { blob: "x".repeat(50 * 1024) } };
    const tooBig = await admin.put("/api/v1/me/preferences", { layout: big });
    expect([400, 413]).toContain(tooBig.statusCode);
    expect((await admin.get("/api/v1/me/preferences")).json()).toEqual(DEFAULT_PREFERENCES);
  });
});

describe("static web app caching", () => {
  it("caches hashed bundles for a year and revalidates everything else", () => {
    expect(staticCacheControl("/srv/web/assets/index-DQ3x9_aB.js")).toBe(
      "public, max-age=31536000, immutable",
    );
    expect(staticCacheControl("C:\\web\\assets\\vendor-AbCdEfGh12.css")).toBe(
      "public, max-age=31536000, immutable",
    );
    expect(staticCacheControl("/srv/web/sw.js")).toBe("no-cache");
    expect(staticCacheControl("/srv/web/index.html")).toBe("no-cache");
    expect(staticCacheControl("/srv/web/manifest.webmanifest")).toBe("no-cache");
    expect(staticCacheControl("/srv/web/brand/icon-192.png")).toBe("no-cache");
  });

  it("serves sw.js and index.html with no-cache and hashed assets as immutable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pitika-web-"));
    cleanup.push(() => {
      rmSync(dir, { recursive: true, force: true });
    });
    mkdirSync(join(dir, "assets"));
    writeFileSync(join(dir, "index.html"), "<!doctype html><title>t</title>");
    writeFileSync(join(dir, "sw.js"), "self.addEventListener('fetch', () => {});");
    writeFileSync(join(dir, "assets", "index-DQ3x9_aB.js"), "console.log(1)");
    app = await testApp({ env: { PITIKA_WEB_DIST_DIR: dir } });
    const sw = await app.inject({ url: "/sw.js" });
    expect(sw.statusCode).toBe(200);
    expect(sw.headers["cache-control"]).toBe("no-cache");
    const asset = await app.inject({ url: "/assets/index-DQ3x9_aB.js" });
    expect(asset.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    const spa = await app.inject({ url: "/some/client/route" });
    expect(spa.statusCode).toBe(200);
    expect(spa.headers["cache-control"]).toBe("no-cache");
  });
});
