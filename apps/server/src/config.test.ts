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

describe("isLoopbackHost", () => {
  it("recognizes loopback addresses only", () => {
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("127.1.2.3")).toBe(true);
    expect(isLoopbackHost("::1")).toBe(true);
    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("0.0.0.0")).toBe(false);
    expect(isLoopbackHost("10.0.0.1")).toBe(false);
  });
});
