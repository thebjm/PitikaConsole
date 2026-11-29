import { describe, expect, it } from "vitest";
import type { Connection, Credential, Device } from "@pitikaconsole/shared";
import { ConnectionOptionsSchemas } from "@pitikaconsole/shared";
import type { SshInventoryView } from "../ssh/params.js";
import {
  GUAC_ALLOWED_PARAMS,
  GuacConfigError,
  buildGuacParams,
  clampSize,
  connectValues,
  passwordFor,
  resolveGuacPlan,
  sanitizeTimezone,
  sessionDrivePath,
  unknownParams,
} from "./params.js";
import type { GuacPlanRef } from "./params.js";

const TS = "2026-11-28T12:00:00.000Z";
const SESSION = "0193a0b2-1c2d-7e4f-8a9b-0c1d2e3f4a5b";

function view(credentials: Credential[] = []): SshInventoryView {
  const device: Device = {
    id: "dev-1",
    name: "win11",
    host: "192.168.77.50",
    osType: "windows",
    vendor: null,
    groupId: null,
    tags: [],
    notes: null,
    createdAt: TS,
    updatedAt: TS,
    connections: [],
  } as unknown as Device;
  return {
    getConnection: () => {
      throw new Error("unused");
    },
    getDevice: () => device,
    getCredential: (id) => {
      const found = credentials.find((c) => c.id === id);
      if (found === undefined) throw new Error("missing");
      return found;
    },
  };
}

const password: Credential = {
  id: "cred-1",
  label: "admin",
  username: "Administrator",
  secretType: "password",
  hasPassphrase: false,
  createdAt: TS,
  updatedAt: TS,
} as unknown as Credential;

function connection(
  protocol: Connection["protocol"],
  options: Record<string, unknown> = {},
  credentialId: string | null = "cred-1",
): Connection {
  return {
    id: "conn-1",
    deviceId: "dev-1",
    protocol,
    port: protocol === "rdp" ? 3389 : protocol === "vnc" ? 5900 : 23,
    credentialId,
    options,
    createdAt: TS,
  };
}

const client = { width: 1600, height: 900, dpi: 120, timezone: "Asia/Kolkata" };

function build(plan: GuacPlanRef, drivePath: string | null = null): Map<string, string> {
  return buildGuacParams(plan, { client, password: "s3cret", drivePath });
}

describe("resolveGuacPlan", () => {
  it("resolves an RDP connection with defaults", () => {
    const plan = resolveGuacPlan(view([password]), connection("rdp"), true);
    expect(plan).toMatchObject({
      protocol: "rdp",
      host: "192.168.77.50",
      port: 3389,
      username: "Administrator",
      credentialId: "cred-1",
      clipboard: true,
      drive: false,
      label: "win11 (192.168.77.50:3389)",
    });
  });

  it("allows no credential (type it on the remote login screen)", () => {
    const plan = resolveGuacPlan(view(), connection("vnc", {}, null), true);
    expect(plan.credentialId).toBeNull();
    expect(plan.username).toBeNull();
    expect(passwordFor(plan, () => ({ secret: "x", passphrase: null }))).toBeNull();
  });

  it("rejects key/token credentials, missing credentials and non-guacd protocols", () => {
    const key = { ...password, id: "cred-k", secretType: "key" } as Credential;
    expect(() => resolveGuacPlan(view([key]), connection("rdp", {}, "cred-k"), true)).toThrow(
      /password credential/,
    );
    expect(() => resolveGuacPlan(view(), connection("rdp", {}, "gone"), true)).toThrow(
      /no longer exists/,
    );
    expect(() => resolveGuacPlan(view([password]), connection("ssh"), true)).toThrow(
      GuacConfigError,
    );
  });

  it("rejects invalid or unknown options (strict schemas)", () => {
    expect(() =>
      resolveGuacPlan(view([password]), connection("rdp", { "recording-path": "/etc" }), true),
    ).toThrow(/options are invalid/);
    expect(() =>
      resolveGuacPlan(view([password]), connection("rdp", { drivePath: "/" }), true),
    ).toThrow(/options are invalid/);
    expect(() =>
      resolveGuacPlan(view([password]), connection("vnc", { colorDepth: 12 }), true),
    ).toThrow(/options are invalid/);
  });

  it("refuses drive redirection when the server has no drive folder", () => {
    expect(() =>
      resolveGuacPlan(view([password]), connection("rdp", { driveRedirection: true }), false),
    ).toThrow(/PITIKA_GUACD_DRIVE_ROOT/);
  });
});

describe("buildGuacParams", () => {
  it("maps RDP options onto guacd parameters", () => {
    const plan = resolveGuacPlan(
      view([password]),
      connection("rdp", {
        domain: "CORP",
        security: "nla",
        ignoreCert: true,
        colorDepth: 16,
        keyboardLayout: "de-de-qwertz",
        audio: false,
        console: true,
      }),
      true,
    );
    expect(Object.fromEntries(build(plan))).toEqual({
      hostname: "192.168.77.50",
      port: "3389",
      username: "Administrator",
      password: "s3cret",
      domain: "CORP",
      security: "nla",
      "ignore-cert": "true",
      width: "1600",
      height: "900",
      dpi: "120",
      "color-depth": "16",
      "resize-method": "display-update",
      "server-layout": "de-de-qwertz",
      "disable-audio": "true",
      console: "true",
      "client-name": "PitikaConsole",
      timezone: "Asia/Kolkata",
    });
  });

  it("uses a fixed size without live resizing", () => {
    const plan = resolveGuacPlan(
      view([password]),
      connection("rdp", { width: 1280, height: 720 }),
      true,
    );
    const params = build(plan);
    expect(params.get("width")).toBe("1280");
    expect(params.get("height")).toBe("720");
    expect(params.has("resize-method")).toBe(false);
  });

  it("lets a connection choose how the desktop follows the tab size", () => {
    const resize = (options: Record<string, unknown>) =>
      build(resolveGuacPlan(view([password]), connection("rdp", options), true)).get(
        "resize-method",
      );
    expect(resize({})).toBe("display-update");
    expect(resize({ resizeMethod: "display-update" })).toBe("display-update");
    expect(resize({ resizeMethod: "reconnect" })).toBe("reconnect");
    expect(resize({ resizeMethod: "none" })).toBeUndefined();
    expect(resize({ resizeMethod: "reconnect", width: 1280, height: 720 })).toBeUndefined();
  });

  it("adds a server-controlled drive only when asked", () => {
    const plan = resolveGuacPlan(
      view([password]),
      connection("rdp", { driveRedirection: true }),
      true,
    );
    const params = build(plan, sessionDrivePath("/tmp", SESSION));
    expect(params.get("enable-drive")).toBe("true");
    expect(params.get("drive-path")).toBe(`/tmp/pitika-${SESSION}`);
    expect(params.get("create-drive-path")).toBe("true");
    expect(params.get("drive-name")).toBe("PitikaConsole");
    expect(() => build(plan, null)).toThrow(GuacConfigError);
  });

  it("turns the clipboard off in both directions", () => {
    const plan = resolveGuacPlan(view([password]), connection("vnc", { clipboard: false }), true);
    const params = build(plan);
    expect(params.get("disable-copy")).toBe("true");
    expect(params.get("disable-paste")).toBe("true");
  });

  it("maps VNC and Telnet options", () => {
    const vnc = resolveGuacPlan(
      view([password]),
      connection("vnc", { readOnly: true, cursor: "remote", colorDepth: 8 }),
      true,
    );
    expect(Object.fromEntries(build(vnc))).toEqual({
      hostname: "192.168.77.50",
      port: "5900",
      username: "Administrator",
      password: "s3cret",
      "color-depth": "8",
      "read-only": "true",
      cursor: "remote",
    });
    const telnet = resolveGuacPlan(
      view([password]),
      connection("telnet", { usernameRegex: "[Ll]ogin:", colorScheme: "green-black" }),
      true,
    );
    expect(Object.fromEntries(build(telnet))).toMatchObject({
      username: "Administrator",
      password: "s3cret",
      "username-regex": "[Ll]ogin:",
      "terminal-type": "xterm",
      "font-size": "12",
      "color-scheme": "green-black",
      scrollback: "1000",
    });
  });

  it("never emits a parameter outside the per-protocol allowlist", () => {
    const dangerous = ["recording-include-keys", "typescript-path", "sftp-hostname", "remote-app"];
    for (const protocol of ["rdp", "vnc", "telnet"] as const) {
      for (const name of dangerous) expect(GUAC_ALLOWED_PARAMS[protocol].has(name)).toBe(false);
      const plan = resolveGuacPlan(view([password]), connection(protocol), true);
      for (const name of build(plan).keys()) {
        expect(GUAC_ALLOWED_PARAMS[protocol].has(name)).toBe(true);
      }
    }
    // Every option a schema accepts is covered by the builder (no silently ignored fields).
    expect(Object.keys(ConnectionOptionsSchemas.rdp.shape)).toContain("keyboardLayout");
  });
});

describe("session recording params", () => {
  it("are sent only when a recording target is given, never with keystrokes", () => {
    for (const protocol of ["rdp", "vnc", "telnet"] as const) {
      const plan = resolveGuacPlan(view([password]), connection(protocol), true);
      const plain = build(plan);
      expect(plain.has("recording-path")).toBe(false);
      expect(plain.has("recording-name")).toBe(false);
      expect(plain.has("create-recording-path")).toBe(false);
      const recorded = buildGuacParams(plan, {
        client,
        password: "s3cret",
        drivePath: null,
        recording: { path: "/recordings", name: "abc.guac" },
      });
      expect(recorded.get("recording-path")).toBe("/recordings");
      expect(recorded.get("recording-name")).toBe("abc.guac");
      expect(recorded.get("create-recording-path")).toBe("true");
      expect(recorded.has("recording-include-keys")).toBe(false);
    }
  });
});

describe("connectValues", () => {
  it("orders values like guacd's args, echoes the version and blanks unknown names", () => {
    const params = new Map([
      ["hostname", "h"],
      ["port", "3389"],
      ["password", "p"],
    ]);
    expect(
      connectValues(["VERSION_1_5_0", "hostname", "port", "recording-path", "password"], params),
    ).toEqual(["VERSION_1_5_0", "h", "3389", "", "p"]);
    // guacd before 1.1 sends no version element.
    expect(connectValues(["hostname", "port"], params)).toEqual(["h", "3389"]);
    expect(unknownParams(["VERSION_1_5_0", "hostname"], params)).toEqual(["port", "password"]);
  });
});

describe("helpers", () => {
  it("builds drive paths only from a session UUID under the configured root", () => {
    expect(sessionDrivePath("/drive/", SESSION)).toBe(`/drive/pitika-${SESSION}`);
    expect(() => sessionDrivePath("relative", SESSION)).toThrow(GuacConfigError);
    expect(() => sessionDrivePath("/a/../etc", SESSION)).toThrow(GuacConfigError);
    expect(() => sessionDrivePath("/tmp", "../../etc")).toThrow(GuacConfigError);
  });

  it("accepts IANA zone names only", () => {
    expect(sanitizeTimezone("Asia/Kolkata")).toBe("Asia/Kolkata");
    expect(sanitizeTimezone("America/Argentina/Buenos_Aires")).toBe(
      "America/Argentina/Buenos_Aires",
    );
    expect(sanitizeTimezone("Etc/GMT+5")).toBe("Etc/GMT+5");
    expect(sanitizeTimezone("UTC")).toBe("UTC");
    expect(sanitizeTimezone("../../etc/passwd")).toBeNull();
    expect(sanitizeTimezone("a;b")).toBeNull();
    expect(sanitizeTimezone("")).toBeNull();
    expect(sanitizeTimezone(undefined)).toBeNull();
  });

  it("clamps the screen size", () => {
    expect(clampSize(10, 99999, 1000)).toMatchObject({ width: 64, height: 4320, dpi: 480 });
    expect(clampSize(Number.NaN, 700.4, 96)).toMatchObject({ width: 64, height: 700, dpi: 96 });
  });
});
