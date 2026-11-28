import { describe, expect, it } from "vitest";
import {
  HealthResponseSchema,
  ProtocolSchema,
  RoleSchema,
  WsServerMessageSchema,
  parseWsClientMessage,
} from "./schemas.js";

describe("HealthResponseSchema", () => {
  const valid = {
    status: "ok",
    name: "pitikaconsole",
    version: "0.1.0",
    apiVersion: "v1",
    uptimeSeconds: 1.5,
    time: new Date().toISOString(),
  };

  it("accepts a well-formed health body", () => {
    expect(HealthResponseSchema.parse(valid)).toEqual(valid);
  });

  it("rejects a wrong status, negative uptime or non-ISO time", () => {
    expect(HealthResponseSchema.safeParse({ ...valid, status: "down" }).success).toBe(false);
    expect(HealthResponseSchema.safeParse({ ...valid, uptimeSeconds: -1 }).success).toBe(false);
    expect(HealthResponseSchema.safeParse({ ...valid, time: "yesterday" }).success).toBe(false);
  });
});

describe("parseWsClientMessage", () => {
  it("parses a ping", () => {
    expect(parseWsClientMessage(JSON.stringify({ type: "ping", id: "a1" }))).toEqual({
      ok: true,
      message: { type: "ping", id: "a1" },
    });
  });

  it("rejects invalid JSON, unknown types and oversized ids", () => {
    expect(parseWsClientMessage("{not json")).toEqual({ ok: false });
    expect(parseWsClientMessage(JSON.stringify({ type: "exec", cmd: "rm" }))).toEqual({
      ok: false,
    });
    expect(parseWsClientMessage(JSON.stringify({ type: "ping", id: "x".repeat(65) }))).toEqual({
      ok: false,
    });
  });
});

describe("WsServerMessageSchema", () => {
  it("accepts pong and error messages", () => {
    const time = new Date().toISOString();
    expect(
      WsServerMessageSchema.safeParse({ type: "pong", id: "1", serverTime: time }).success,
    ).toBe(true);
    expect(
      WsServerMessageSchema.safeParse({ type: "error", code: "invalid_message", message: "bad" })
        .success,
    ).toBe(true);
  });
});

describe("enums", () => {
  it("matches the spec's roles and protocols", () => {
    expect(RoleSchema.options).toEqual(["admin", "operator", "viewer"]);
    expect(ProtocolSchema.options).toEqual([
      "ssh",
      "rdp",
      "vnc",
      "telnet",
      "web",
      "winrm",
      "docker",
    ]);
  });
});
