import { describe, expect, it } from "vitest";
import { ConnectionOptionsSchemas, JumpHostSchema } from "./domain.js";
import {
  RemotePathSchema,
  SftpDeleteRequestSchema,
  formatBytes,
  hasControlCharacters,
  isValidRemoteName,
  joinRemotePath,
  parentRemotePath,
  parseSshClientMessage,
  parseSshServerMessage,
} from "./ssh.js";

describe("SSH tunnel messages", () => {
  it("accepts the documented client messages and rejects anything else", () => {
    expect(parseSshClientMessage('{"type":"resize","cols":120,"rows":40}')).toEqual({
      ok: true,
      message: { type: "resize", cols: 120, rows: 40 },
    });
    expect(parseSshClientMessage('{"type":"hostkey.answer","accept":false}').ok).toBe(true);
    expect(parseSshClientMessage('{"type":"ping"}').ok).toBe(true);
    expect(parseSshClientMessage('{"type":"resize","cols":0,"rows":40}').ok).toBe(false);
    expect(parseSshClientMessage('{"type":"exec","command":"rm -rf /"}').ok).toBe(false);
    expect(parseSshClientMessage("not json").ok).toBe(false);
  });

  it("parses server messages including mismatch fingerprints", () => {
    const parsed = parseSshServerMessage(
      JSON.stringify({
        type: "error",
        code: "hostkey_mismatch",
        message: "changed",
        expected: "SHA256:a",
        received: "SHA256:b",
      }),
    );
    expect(parsed).toMatchObject({ ok: true, message: { expected: "SHA256:a" } });
    expect(parseSshServerMessage('{"type":"error","code":"nope","message":"x"}').ok).toBe(false);
  });
});

describe("jump host option", () => {
  it("takes a connection reference or an inline host, never both", () => {
    expect(
      JumpHostSchema.safeParse({ connectionId: "0190a0a0-0000-7000-8000-000000000001" }).success,
    ).toBe(true);
    expect(JumpHostSchema.parse({ host: "bastion.lan" })).toEqual({
      host: "bastion.lan",
      port: 22,
    });
    expect(
      JumpHostSchema.safeParse({ connectionId: "0190a0a0-0000-7000-8000-000000000001", host: "x" })
        .success,
    ).toBe(false);
    expect(ConnectionOptionsSchemas.ssh.parse({})).toEqual({
      keepaliveSeconds: 30,
      term: "xterm-256color",
    });
  });
});

describe("SFTP paths", () => {
  it("refuses control characters and empty paths", () => {
    expect(hasControlCharacters("a\nb")).toBe(true);
    expect(hasControlCharacters("a\u007fb")).toBe(true);
    expect(hasControlCharacters("/home/alice/My Files")).toBe(false);
    expect(RemotePathSchema.safeParse("").success).toBe(false);
    expect(RemotePathSchema.safeParse("/tmp/\u0000x").success).toBe(false);
    expect(RemotePathSchema.safeParse("~/docs").success).toBe(true);
  });

  it("validates names and joins paths", () => {
    expect(isValidRemoteName("notes.txt")).toBe(true);
    for (const bad of ["", ".", "..", "a/b", "x\ty", "n".repeat(256)]) {
      expect(isValidRemoteName(bad)).toBe(false);
    }
    expect(joinRemotePath("/", "etc")).toBe("/etc");
    expect(joinRemotePath("/home/alice", "x")).toBe("/home/alice/x");
    expect(parentRemotePath("/")).toBeNull();
    expect(parentRemotePath("/home")).toBe("/");
    expect(parentRemotePath("/home/alice/")).toBe("/home");
  });

  it("requires an explicit confirm to delete", () => {
    expect(SftpDeleteRequestSchema.safeParse({ path: "/tmp/x" }).success).toBe(false);
    expect(SftpDeleteRequestSchema.safeParse({ path: "/tmp/x", confirm: false }).success).toBe(
      false,
    );
    expect(SftpDeleteRequestSchema.safeParse({ path: "/tmp/x", confirm: true }).success).toBe(true);
  });

  it("formats sizes", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1536)).toBe("1.5 KiB");
    expect(formatBytes(200 * 1024 * 1024)).toBe("200 MiB");
  });
});
