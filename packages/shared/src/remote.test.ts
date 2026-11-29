import { describe, expect, it } from "vitest";
import { ConnectionOptionsSchemas, RDP_KEYBOARD_LAYOUTS } from "./domain.js";
import { REMOTE_CLIENT_OPCODES, REMOTE_STATUS, isRemoteProtocol } from "./remote.js";
import { TunnelSessionSchema } from "./ssh.js";

describe("engine protocol options", () => {
  it("fills RDP defaults and accepts the Phase 3 fields", () => {
    expect(ConnectionOptionsSchemas.rdp.parse({})).toEqual({
      security: "any",
      ignoreCert: false,
      colorDepth: 24,
      clipboard: true,
      driveRedirection: false,
      audio: true,
      console: false,
    });
    expect(
      ConnectionOptionsSchemas.rdp.parse({
        keyboardLayout: "de-de-qwertz",
        width: 1920,
        height: 1080,
      }),
    ).toMatchObject({ keyboardLayout: "de-de-qwertz", width: 1920 });
    expect(RDP_KEYBOARD_LAYOUTS).toContain("en-us-qwerty");
    expect(ConnectionOptionsSchemas.rdp.parse({ resizeMethod: "reconnect" })).toMatchObject({
      resizeMethod: "reconnect",
    });
    expect(ConnectionOptionsSchemas.rdp.safeParse({ resizeMethod: "stretch" }).success).toBe(false);
  });

  it("refuses unknown or dangerous fields", () => {
    for (const evil of [{ recordingPath: "/x" }, { drivePath: "/" }, { "recording-path": "/" }]) {
      expect(ConnectionOptionsSchemas.rdp.safeParse(evil).success).toBe(false);
    }
    expect(ConnectionOptionsSchemas.rdp.safeParse({ keyboardLayout: "../../x" }).success).toBe(
      false,
    );
    expect(ConnectionOptionsSchemas.telnet.safeParse({ typescriptPath: "/tmp" }).success).toBe(
      false,
    );
  });

  it("validates VNC and Telnet fields", () => {
    expect(ConnectionOptionsSchemas.vnc.parse({})).toEqual({
      colorDepth: 24,
      clipboard: true,
      readOnly: false,
      cursor: "local",
    });
    expect(ConnectionOptionsSchemas.telnet.parse({ usernameRegex: "[Ll]ogin:" })).toMatchObject({
      usernameRegex: "[Ll]ogin:",
      terminalType: "xterm",
      fontSize: 12,
      colorScheme: "gray-black",
      scrollback: 1000,
      clipboard: true,
    });
    expect(ConnectionOptionsSchemas.telnet.safeParse({ passwordRegex: "a\nb" }).success).toBe(
      false,
    );
    expect(ConnectionOptionsSchemas.telnet.safeParse({ fontSize: 200 }).success).toBe(false);
  });
});

describe("remote constants", () => {
  it("classifies protocols and keeps handshake opcodes out of the client allowlist", () => {
    expect(isRemoteProtocol("rdp")).toBe(true);
    expect(isRemoteProtocol("telnet")).toBe(true);
    expect(isRemoteProtocol("ssh")).toBe(false);
    expect(isRemoteProtocol("web")).toBe(false);
    for (const opcode of ["select", "connect", "args", "get", "put", "audio", "pipe"]) {
      expect(REMOTE_CLIENT_OPCODES as readonly string[]).not.toContain(opcode);
    }
    expect(REMOTE_STATUS.clientOverrun).toBe(0x30d);
  });

  it("allows engine and web protocols in session records", () => {
    const base = {
      id: "0193a0b2-1c2d-7e4f-8a9b-0c1d2e3f4a5b",
      connectionId: "0193a0b2-1c2d-7e4f-8a9b-0c1d2e3f4a5c",
      deviceId: "0193a0b2-1c2d-7e4f-8a9b-0c1d2e3f4a5d",
      deviceName: "win",
      host: "10.0.0.5",
      port: 3389,
      userId: "0193a0b2-1c2d-7e4f-8a9b-0c1d2e3f4a5e",
      username: "admin",
      state: "ready",
      createdAt: "2026-11-28T12:00:00.000Z",
      readyAt: null,
      jumpHost: null,
      sftpOpen: false,
    };
    expect(TunnelSessionSchema.safeParse({ ...base, protocol: "rdp" }).success).toBe(true);
    expect(TunnelSessionSchema.safeParse({ ...base, protocol: "web" }).success).toBe(true);
    expect(TunnelSessionSchema.safeParse({ ...base, protocol: "winrm" }).success).toBe(false);
  });
});
