import { describe, expect, it } from "vitest";
import {
  ConnectionInputSchema,
  CreateCredentialRequestSchema,
  CreateDeviceRequestSchema,
  TagsSchema,
  checkPasswordStrength,
  isValidHost,
} from "./domain.js";
import { roleAtLeast } from "./schemas.js";

describe("checkPasswordStrength", () => {
  it("accepts strong passwords and long passphrases", () => {
    expect(checkPasswordStrength("Correct-Horse-Battery-9", "admin")).toEqual([]);
    expect(checkPasswordStrength("purple elephant dancing slowly", "admin")).toEqual([]);
  });

  it("rejects short, simple, repetitive or username-based passwords", () => {
    expect(checkPasswordStrength("Ab1!", "x").length).toBeGreaterThan(0);
    expect(checkPasswordStrength("alllowercase", "x").length).toBeGreaterThan(0);
    expect(checkPasswordStrength("aaaaaaaaaaaaaaaaaaaa", "x").length).toBeGreaterThan(0);
    expect(checkPasswordStrength("Bhaskar-Admin-2026", "bhaskar").map((p) => p.message)).toContain(
      "Do not include the username",
    );
  });
});

describe("inventory schemas", () => {
  it("validates hosts", () => {
    for (const host of ["192.168.1.10", "nas.home.arpa", "pve-01", "::1", "fe80::1"]) {
      expect(isValidHost(host)).toBe(true);
    }
    for (const host of ["", "not a host", "http://x", "a..b", "-bad.example"]) {
      expect(isValidHost(host)).toBe(false);
    }
  });

  it("normalises tags", () => {
    expect(TagsSchema.parse(["Lab", "proxmox", "lab", " NAS "])).toEqual(["lab", "nas", "proxmox"]);
    expect(() => TagsSchema.parse(["has space"])).toThrow();
  });

  it("applies per-protocol defaults and rejects unknown options", () => {
    expect(ConnectionInputSchema.parse({ protocol: "ssh" })).toMatchObject({
      port: 22,
      credentialId: null,
      options: { keepaliveSeconds: 30, term: "xterm-256color" },
    });
    expect(
      ConnectionInputSchema.parse({ protocol: "web", options: { url: "http://10.0.0.1:8080/" } })
        .port,
    ).toBe(8080);
    // A bare web connection opens https://<device host>:443/.
    expect(ConnectionInputSchema.parse({ protocol: "web" }).port).toBe(443);
    expect(() =>
      ConnectionInputSchema.parse({ protocol: "vnc", options: { evil: true } }),
    ).toThrow();
    expect(() => ConnectionInputSchema.parse({ protocol: "ftp" })).toThrow();
  });

  it("parses a device with connections", () => {
    const device = CreateDeviceRequestSchema.parse({
      name: "pve-01",
      host: "192.168.77.10",
      connections: [{ protocol: "rdp", port: 3390 }],
    });
    expect(device).toMatchObject({ osType: "other", tags: [], favorite: false, notes: null });
    expect(device.connections[0]).toMatchObject({ protocol: "rdp", port: 3390 });
  });

  it("only allows a passphrase on private keys", () => {
    expect(() =>
      CreateCredentialRequestSchema.parse({
        label: "x",
        username: null,
        secretType: "password",
        secret: "s",
        passphrase: "p",
      }),
    ).toThrow();
    expect(
      CreateCredentialRequestSchema.parse({
        label: "k",
        username: "root",
        secretType: "key",
        secret: "-----BEGIN OPENSSH PRIVATE KEY-----",
        passphrase: "p",
      }).passphrase,
    ).toBe("p");
  });
});

describe("roleAtLeast", () => {
  it("orders admin > operator > viewer", () => {
    expect(roleAtLeast("admin", "operator")).toBe(true);
    expect(roleAtLeast("operator", "operator")).toBe(true);
    expect(roleAtLeast("viewer", "operator")).toBe(false);
    expect(roleAtLeast("operator", "admin")).toBe(false);
  });
});
