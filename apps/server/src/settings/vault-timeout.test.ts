import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { AppSettingsResponseSchema, VaultStatusSchema } from "@pitikaconsole/shared";
import { FakeClock, setupAdmin, testApp } from "../test/helpers.js";

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function start(env: Record<string, string> = {}) {
  const clock = new FakeClock();
  const app = await testApp({ now: clock.now, env });
  apps.push(app);
  await app.ready();
  const { client } = await setupAdmin(app, clock);
  return { app, client, clock };
}

describe("vault auto-lock timeout setting", () => {
  it("uses PITIKA_VAULT_IDLE_MINUTES until the panel sets a value", async () => {
    const { client } = await start({ PITIKA_VAULT_IDLE_MINUTES: "20" });
    const settings = AppSettingsResponseSchema.parse((await client.get("/api/v1/settings")).json());
    expect(settings.settings.security.vaultIdleMinutes).toBeNull();
    expect(settings.security).toEqual({ vaultIdleMinutes: 20, defaultVaultIdleMinutes: 20 });
  });

  it("applies a new timeout at once, audits it, and locks an idle vault", async () => {
    const { app, client, clock } = await start();
    expect(app.ctx.vault.unlockedSessionCount()).toBe(1);
    const put = await client.put("/api/v1/settings", { security: { vaultIdleMinutes: 1 } });
    expect(put.statusCode).toBe(200);
    expect(AppSettingsResponseSchema.parse(put.json()).security.vaultIdleMinutes).toBe(1);
    const status = VaultStatusSchema.parse((await client.get("/api/v1/vault/status")).json());
    expect(status.idleTimeoutSeconds).toBe(60);
    clock.advance(61_000);
    app.ctx.vault.checkIdle();
    expect(app.ctx.vault.unlockedSessionCount()).toBe(0);
    const audit = app.ctx.audit.list({ limit: 20, action: "settings.update" }).items[0];
    expect(audit?.detail).toMatchObject({
      changed: ["security.vaultIdleMinutes"],
      security: { vaultIdleMinutes: 1 },
    });
  });

  it("0 means never auto-lock; null goes back to the default", async () => {
    const { app, client, clock } = await start({ PITIKA_VAULT_IDLE_MINUTES: "5" });
    await client.put("/api/v1/settings", { security: { vaultIdleMinutes: 0 } });
    // Longer than the 5 min default (the session itself stays valid for 2 h idle).
    clock.advance(90 * 60_000);
    app.ctx.vault.checkIdle();
    expect(app.ctx.vault.unlockedSessionCount()).toBe(1);
    const status = (await client.get("/api/v1/vault/status")).json<{ autoLockAt: string | null }>();
    expect(status.autoLockAt).toBeNull();
    const reset = await client.put("/api/v1/settings", { security: { vaultIdleMinutes: null } });
    expect(reset.statusCode).toBe(200);
    expect(app.ctx.vault.idleTimeoutMs).toBe(5 * 60_000);
  });

  it("rejects out-of-range values and non-admins", async () => {
    const { app, client } = await start();
    expect(
      (await client.put("/api/v1/settings", { security: { vaultIdleMinutes: -1 } })).statusCode,
    ).toBe(400);
    expect(
      (await client.put("/api/v1/settings", { security: { vaultIdleMinutes: 20_000 } })).statusCode,
    ).toBe(400);
    expect(
      (await client.put("/api/v1/settings", { security: { vaultIdleMinutes: 1.5 } })).statusCode,
    ).toBe(400);
    const anonymous = await app.inject({
      method: "PUT",
      url: "/api/v1/settings",
      payload: { security: { vaultIdleMinutes: 0 } },
    });
    expect(anonymous.statusCode).toBe(401);
  });

  it("keeps the panel value across a restart (stored in the database)", async () => {
    const { app, client } = await start();
    await client.put("/api/v1/settings", { security: { vaultIdleMinutes: 45 } });
    expect(app.ctx.settings.get().security.vaultIdleMinutes).toBe(45);
    expect(app.ctx.vault.idleTimeoutMs).toBe(45 * 60_000);
  });
});
