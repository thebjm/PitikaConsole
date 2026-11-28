import { describe, expect, it } from "vitest";
import { ConfigError, isLoopbackHost, loadConfig } from "./config.js";

describe("loadConfig", () => {
  it("defaults to loopback on port 8080", () => {
    const config = loadConfig({});
    expect(config).toMatchObject({
      env: "development",
      host: "127.0.0.1",
      port: 8080,
      logLevel: "info",
      allowedOrigins: [],
      trustProxy: false,
      webDistDir: undefined,
    });
  });

  it("refuses a non-loopback bind unless explicitly allowed", () => {
    expect(() => loadConfig({ PITIKA_HOST: "0.0.0.0" })).toThrow(ConfigError);
    expect(() => loadConfig({ PITIKA_HOST: "192.168.1.10" })).toThrow(/loopback by default/);
    expect(loadConfig({ PITIKA_HOST: "0.0.0.0", PITIKA_ALLOW_NON_LOOPBACK: "true" }).host).toBe(
      "0.0.0.0",
    );
  });

  it("rejects invalid ports, log levels, hosts and booleans", () => {
    expect(() => loadConfig({ PITIKA_PORT: "70000" })).toThrow(/PITIKA_PORT/);
    expect(() => loadConfig({ PITIKA_PORT: "abc" })).toThrow(/PITIKA_PORT/);
    expect(() => loadConfig({ PITIKA_LOG_LEVEL: "loud" })).toThrow(/PITIKA_LOG_LEVEL/);
    expect(() => loadConfig({ PITIKA_HOST: "example.com" })).toThrow(/PITIKA_HOST/);
    expect(() => loadConfig({ PITIKA_TRUST_PROXY: "yes" })).toThrow(/PITIKA_TRUST_PROXY/);
  });

  it("parses and normalizes allowed origins", () => {
    const config = loadConfig({
      PITIKA_ALLOWED_ORIGINS: "https://pitika.home.arpa:8443/, http://localhost:5173",
    });
    expect(config.allowedOrigins).toEqual([
      "https://pitika.home.arpa:8443",
      "http://localhost:5173",
    ]);
    expect(() => loadConfig({ PITIKA_ALLOWED_ORIGINS: "javascript:alert(1)" })).toThrow(
      /valid http\(s\) origin/,
    );
  });

  it("treats an empty web dist dir as API-only", () => {
    expect(loadConfig({ PITIKA_WEB_DIST_DIR: "  " }).webDistDir).toBeUndefined();
    expect(loadConfig({ PITIKA_WEB_DIST_DIR: "../web/dist" }).webDistDir).toBe("../web/dist");
  });
});

describe("Phase 1 settings", () => {
  it("has safe defaults", () => {
    const config = loadConfig({});
    expect(config).toMatchObject({
      dataDir: "./data",
      cookieSecure: false,
      sessionTtlMs: 12 * 60 * 60 * 1000,
      sessionIdleMs: 2 * 60 * 60 * 1000,
      vaultIdleMs: 15 * 60 * 1000,
      requireMfaForAll: false,
      loginRateLimitPerMinute: 10,
      statusIntervalMs: 30_000,
    });
    expect(loadConfig({ NODE_ENV: "production" }).cookieSecure).toBe(true);
    expect(loadConfig({ NODE_ENV: "production", PITIKA_COOKIE_SECURE: "false" }).cookieSecure).toBe(
      false,
    );
  });

  it("requires MFA for every account when bound beyond loopback", () => {
    expect(
      loadConfig({ PITIKA_HOST: "0.0.0.0", PITIKA_ALLOW_NON_LOOPBACK: "true" }).requireMfaForAll,
    ).toBe(true);
    expect(loadConfig({ PITIKA_REQUIRE_MFA_FOR_ALL: "true" }).requireMfaForAll).toBe(true);
  });

  it("accepts 0 to disable vault auto-lock and status checks, and validates ranges", () => {
    const config = loadConfig({
      PITIKA_VAULT_IDLE_MINUTES: "0",
      PITIKA_STATUS_INTERVAL_SECONDS: "0",
    });
    expect(config.vaultIdleMs).toBe(0);
    expect(config.statusIntervalMs).toBe(0);
    expect(() => loadConfig({ PITIKA_VAULT_IDLE_MINUTES: "-1" })).toThrow(
      /PITIKA_VAULT_IDLE_MINUTES/,
    );
    expect(() => loadConfig({ PITIKA_COOKIE_SECURE: "maybe" })).toThrow(/PITIKA_COOKIE_SECURE/);
  });

  it("refuses PITIKA_DATABASE_URL until PostgreSQL support lands", () => {
    expect(() => loadConfig({ PITIKA_DATABASE_URL: "postgres://u@db/pitika" })).toThrow(
      /PostgreSQL/,
    );
  });
});

describe("isLoopbackHost", () => {
  it("recognizes loopback addresses only", () => {
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("127.1.2.3")).toBe(true);
    expect(isLoopbackHost("::1")).toBe(true);
    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("0.0.0.0")).toBe(false);
    expect(isLoopbackHost("10.0.0.1")).toBe(false);
  });

  it("configures guacd with loopback defaults and a validated drive root", () => {
    expect(loadConfig({})).toMatchObject({
      guacdHost: "127.0.0.1",
      guacdPort: 4822,
      guacdConnectTimeoutMs: 15_000,
      guacMaxSessionsPerUser: 5,
      guacdDriveRoot: "/tmp",
      guacdDriveLocalDir: undefined,
      guacMaxUploadBytes: 200 * 1024 * 1024,
    });
    expect(loadConfig({ PITIKA_GUACD_HOST: "guacd", PITIKA_GUACD_DRIVE_ROOT: "" })).toMatchObject({
      guacdHost: "guacd",
      guacdDriveRoot: null,
    });
    expect(() => loadConfig({ PITIKA_GUACD_DRIVE_ROOT: "relative/dir" })).toThrow(ConfigError);
    expect(() => loadConfig({ PITIKA_GUACD_DRIVE_ROOT: "/tmp/../etc" })).toThrow(ConfigError);
    expect(() => loadConfig({ PITIKA_GUACD_PORT: "0" })).toThrow(ConfigError);
  });
});
