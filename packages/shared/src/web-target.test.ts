import { describe, expect, it } from "vitest";
import {
  ConnectionInputSchema,
  ConnectionOptionsSchemas,
  defaultPort,
  normalizeStartPage,
  normalizeWebConnection,
  resolveWebTarget,
  splitWebUrl,
} from "./domain.js";

describe("web start page", () => {
  it("accepts paths, queries and SPA hash routes, tidying what users type", () => {
    expect(normalizeStartPage("")).toBe("/");
    expect(normalizeStartPage("/login")).toBe("/login");
    expect(normalizeStartPage("login")).toBe("/login");
    expect(normalizeStartPage("#/dashboard")).toBe("/#/dashboard");
    expect(normalizeStartPage("?tab=1")).toBe("/?tab=1");
    expect(normalizeStartPage(" /ui/?a=1#/x/y ")).toBe("/ui/?a=1#/x/y");
  });

  it("never lets the start page leave the device", () => {
    for (const bad of [
      "//evil.example/",
      "http://evil.example/",
      "https:evil",
      "javascript:alert(1)",
      "/\\evil.example",
      "\\\\evil",
      "/a b",
      "/a\u0000b",
      "/".repeat(3000),
    ]) {
      expect(normalizeStartPage(bad)).toBeNull();
    }
    const schema = ConnectionOptionsSchemas.web;
    expect(schema.safeParse({ scheme: "http", startPage: "//evil" }).success).toBe(false);
    expect(schema.safeParse({ scheme: "http", startPage: "login" }).success).toBe(false);
    expect(schema.safeParse({ scheme: "http", startPage: "/#/x" }).success).toBe(true);
    expect(schema.safeParse({ scheme: "ftp" }).success).toBe(false);
    expect(schema.safeParse({ scheme: "http", host: "not a host" }).success).toBe(false);
  });
});

describe("splitWebUrl", () => {
  it("splits a pasted URL into scheme, host, port and start page", () => {
    expect(splitWebUrl("http://10.10.9.175:3001")).toEqual({
      scheme: "http",
      host: "10.10.9.175",
      port: 3001,
      startPage: "/",
    });
    expect(splitWebUrl("https://nas.lan/ui/#/login")).toEqual({
      scheme: "https",
      host: "nas.lan",
      port: null,
      startPage: "/ui/#/login",
    });
    expect(splitWebUrl("192.168.1.1:8080/admin?x=1")).toEqual({
      scheme: "http",
      host: "192.168.1.1",
      port: 8080,
      startPage: "/admin?x=1",
    });
    expect(splitWebUrl("http://[fe80::1]:8443/")?.host).toBe("fe80::1");
  });

  it("refuses non-web schemes and embedded user names", () => {
    expect(splitWebUrl("ftp://x/")).toBeNull();
    expect(splitWebUrl("http://user:pw@x/")).toBeNull();
    expect(splitWebUrl("")).toBeNull();
  });
});

describe("normalizeWebConnection (older single-URL connections)", () => {
  it("splits an old url; the URL's port wins over a stale port field", () => {
    expect(
      normalizeWebConnection({ url: "http://10.10.9.175:3001", ignoreCert: true }, 443),
    ).toEqual({
      options: { ignoreCert: true, scheme: "http", host: "10.10.9.175" },
      port: 3001,
    });
    expect(normalizeWebConnection({ url: "https://r.lan/cgi/login?a=1" }, 80)).toEqual({
      options: { scheme: "https", host: "r.lan", startPage: "/cgi/login?a=1" },
      port: 443,
    });
  });

  it("leaves current-format options alone and drops a stray url", () => {
    const current = { scheme: "http", startPage: "/x" };
    expect(normalizeWebConnection(current, 8080)).toEqual({ options: current, port: 8080 });
    expect(normalizeWebConnection({ scheme: "https", url: "http://other/" }, 8443)).toEqual({
      options: { scheme: "https" },
      port: 8443,
    });
  });

  it("stores web connections in the current format", () => {
    const parsed = ConnectionInputSchema.parse({
      protocol: "web",
      port: 443,
      options: { url: "http://10.10.9.175:3001/login", hostHeader: "dashboard" },
    });
    expect(parsed.port).toBe(3001);
    expect(parsed.options).toEqual({
      scheme: "http",
      host: "10.10.9.175",
      startPage: "/login",
      ignoreCert: false,
      hostHeader: "dashboard",
    });
  });
});

describe("resolveWebTarget", () => {
  it("uses the port field, the device host and the start page", () => {
    const resolved = resolveWebTarget(
      { port: 3001, options: { scheme: "http", startPage: "/#/dashboard" } },
      "10.10.9.175",
    );
    expect(resolved).toEqual({
      target: {
        scheme: "http",
        host: "10.10.9.175",
        port: 3001,
        startPage: "/#/dashboard",
        origin: "http://10.10.9.175:3001",
        startUrl: "http://10.10.9.175:3001/#/dashboard",
      },
    });
  });

  it("defaults to https on 443 and honours a host override (IPv6 too)", () => {
    expect(resolveWebTarget({ options: {} }, "router.lan")).toMatchObject({
      target: { origin: "https://router.lan", port: 443, startPage: "/" },
    });
    expect(
      resolveWebTarget({ port: 8443, options: { scheme: "https", host: "fe80::1" } }, "x"),
    ).toMatchObject({ target: { origin: "https://[fe80::1]:8443" } });
  });

  it("reads older single-URL connections leniently", () => {
    expect(
      resolveWebTarget({ port: 443, options: { url: "http://10.10.9.175:3001/app" } }, "ignored"),
    ).toMatchObject({ target: { origin: "http://10.10.9.175:3001", startPage: "/app" } });
  });

  it("reports bad start pages and hosts instead of guessing", () => {
    expect(resolveWebTarget({ options: { startPage: "//evil" } }, "a.lan")).toHaveProperty("error");
    expect(resolveWebTarget({ options: {} }, "")).toHaveProperty("error");
  });

  it("derives the default port from the scheme", () => {
    expect(defaultPort("web", { scheme: "http" })).toBe(80);
    expect(defaultPort("web", { scheme: "https" })).toBe(443);
    expect(defaultPort("web", {})).toBe(443);
  });
});
