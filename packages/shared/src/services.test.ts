import { describe, expect, it } from "vitest";
import {
  SUDO_PASSWORD_ERROR_CODES,
  ServiceActionRequestSchema,
  ServiceLogTicketRequestSchema,
  isValidServiceName,
  parseServiceLogMessage,
  serviceSources,
  sshServiceKind,
} from "./services.js";
import { AuditQuerySchema, ConnectionOptionsSchemas } from "./domain.js";
import type { Device } from "./domain.js";

const conn = (protocol: string, extra: Partial<Device["connections"][number]> = {}) =>
  ({
    id: `00000000-0000-4000-8000-00000000000${String(Math.floor(Math.random() * 10))}`,
    deviceId: "00000000-0000-4000-8000-000000000000",
    protocol,
    port: 22,
    credentialId: "00000000-0000-4000-8000-0000000000aa",
    options: {},
    createdAt: "2026-11-29T00:00:00.000Z",
    ...extra,
  }) as Device["connections"][number];

describe("service names", () => {
  it("allowlists per kind", () => {
    expect(isValidServiceName("systemd", "nginx.service")).toBe(true);
    expect(isValidServiceName("systemd", "getty@tty1.service")).toBe(true);
    expect(isValidServiceName("systemd", "getty@.service")).toBe(false);
    expect(isValidServiceName("systemd", "nginx")).toBe(false);
    expect(isValidServiceName("systemd", "a b.service")).toBe(false);
    expect(isValidServiceName("windows", "MSSQL$SQLEXPRESS")).toBe(true);
    expect(isValidServiceName("windows", "Some Service")).toBe(true);
    expect(isValidServiceName("windows", "x'y")).toBe(false);
    expect(isValidServiceName("docker", "pitika-engine")).toBe(true);
    expect(isValidServiceName("docker", "a".repeat(64))).toBe(true);
    expect(isValidServiceName("docker", "../x")).toBe(false);
  });
});

describe("WinRM options", () => {
  it("defaults to HTTPS + NTLM and refuses Basic over plain HTTP", () => {
    expect(ConnectionOptionsSchemas.winrm.parse({})).toEqual({
      useHttps: true,
      ignoreCert: false,
      auth: "ntlm",
    });
    expect(ConnectionOptionsSchemas.winrm.safeParse({ useHttps: false }).success).toBe(true);
    expect(
      ConnectionOptionsSchemas.winrm.safeParse({ useHttps: false, auth: "basic" }).success,
    ).toBe(false);
    expect(ConnectionOptionsSchemas.winrm.safeParse({ auth: "kerberos" }).success).toBe(false);
    expect(ConnectionOptionsSchemas.winrm.safeParse({ caCertPem: "nope" }).success).toBe(false);
  });
});

describe("service sources", () => {
  it("derives entries from SSH, Docker and WinRM connections", () => {
    const sources = serviceSources({
      osType: "linux",
      connections: [conn("ssh"), conn("docker"), conn("winrm"), conn("rdp")],
    });
    expect(sources.map((s) => [s.kind, s.disabledReason === null])).toEqual([
      ["systemd", true],
      ["docker", true],
      ["windows", true],
    ]);
    expect(
      serviceSources({ osType: "windows", connections: [conn("winrm", { credentialId: null })] })[0]
        ?.disabledReason,
    ).toContain("No credential");
    expect(sshServiceKind({ osType: "windows" }, {})).toBe("windows");
    expect(sshServiceKind({ osType: "network" }, {})).toBeNull();
    expect(sshServiceKind({ osType: "network" }, { services: "systemd" })).toBe("systemd");
    expect(sshServiceKind({ osType: "linux" }, { services: "off" })).toBeNull();
    expect(
      serviceSources({ osType: "linux", connections: [conn("ssh", { credentialId: null })] })[0]
        ?.disabledReason,
    ).toContain("No credential");
  });

  it("accepts a one-line sudo password with actions and log tickets, nothing else", () => {
    const ok = { action: "start", confirm: true, sudoPassword: "pa ss'w\"ord$" };
    expect(ServiceActionRequestSchema.safeParse(ok).success).toBe(true);
    for (const bad of ["", "two\nlines", "cr\r", "nul\0", "x".repeat(1025)]) {
      expect(
        ServiceActionRequestSchema.safeParse({ action: "start", confirm: true, sudoPassword: bad })
          .success,
        JSON.stringify(bad),
      ).toBe(false);
    }
    expect(ServiceLogTicketRequestSchema.safeParse({}).success).toBe(true);
    expect(ServiceLogTicketRequestSchema.safeParse({ sudoPassword: "x" }).success).toBe(true);
    expect(
      ConnectionOptionsSchemas.ssh.safeParse({ sudo: true, sudoUseCredential: true }).success,
    ).toBe(true);
    expect(SUDO_PASSWORD_ERROR_CODES).toEqual([
      "sudo_password_required",
      "sudo_password_incorrect",
    ]);
  });

  it("validates the new connection options", () => {
    expect(ConnectionOptionsSchemas.ssh.safeParse({ sudo: true, services: "auto" }).success).toBe(
      true,
    );
    expect(ConnectionOptionsSchemas.ssh.safeParse({ services: "maybe" }).success).toBe(false);
    expect(ConnectionOptionsSchemas.docker.safeParse({ socketPath: "relative.sock" }).success).toBe(
      false,
    );
    expect(ConnectionOptionsSchemas.docker.safeParse({ caCertPem: "nope" }).success).toBe(false);
    expect(
      ConnectionOptionsSchemas.docker.safeParse({
        mode: "tcp-tls",
        caCertPem: "-----BEGIN CERTIFICATE-----\nAAA\n-----END CERTIFICATE-----",
      }).success,
    ).toBe(true);
  });
});

describe("service API shapes", () => {
  it("requires confirm: true for actions", () => {
    expect(ServiceActionRequestSchema.safeParse({ action: "stop" }).success).toBe(false);
    expect(ServiceActionRequestSchema.safeParse({ action: "stop", confirm: true }).success).toBe(
      true,
    );
    expect(ServiceActionRequestSchema.safeParse({ action: "kill", confirm: true }).success).toBe(
      false,
    );
  });

  it("parses log messages", () => {
    expect(parseServiceLogMessage('{"type":"lines","lines":["a"]}')).toEqual({
      ok: true,
      message: { type: "lines", lines: ["a"] },
    });
    expect(parseServiceLogMessage("nope").ok).toBe(false);
    expect(parseServiceLogMessage('{"type":"dropped","count":0}').ok).toBe(false);
  });

  it("accepts audit result and date filters", () => {
    expect(
      AuditQuerySchema.parse({ result: "denied", from: "2026-11-29T00:00:00.000Z" }),
    ).toMatchObject({
      result: "denied",
    });
    expect(AuditQuerySchema.safeParse({ from: "2026-11-29" }).success).toBe(false);
  });
});
