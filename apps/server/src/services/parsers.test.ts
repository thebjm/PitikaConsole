import { describe, expect, it } from "vitest";
import {
  DockerFrameDecoder,
  ParseError,
  healthFromStatus,
  parseDockerInspect,
  parseDockerList,
  parseKeyValues,
  parseSystemdDetails,
  parseSystemdList,
  parseWindowsDetails,
  parseWindowsList,
} from "./parsers.js";
import { classifyRemoteFailure } from "./manager.js";
import { SYSTEMD_FILES_OUTPUT, SYSTEMD_UNITS_OUTPUT } from "../test/fake-services.js";

describe("systemd parsers", () => {
  it("merges list-units with list-unit-files and skips templates", () => {
    const items = parseSystemdList(
      `${SYSTEMD_UNITS_OUTPUT}---PITIKA-UNIT-FILES---\n${SYSTEMD_FILES_OUTPUT}`,
    );
    expect(items.map((i) => i.id)).toEqual([
      "broken.service",
      "cron.service",
      "ghost.service",
      "nginx.service",
      "ssh.service",
    ]);
    expect(items.find((i) => i.id === "nginx.service")).toEqual({
      id: "nginx.service",
      name: "nginx.service",
      description: "A high performance web server",
      status: "running",
      state: "active",
      subState: "running",
      startup: "enabled",
      health: null,
    });
    expect(items.find((i) => i.id === "cron.service")).toMatchObject({
      status: "stopped",
      state: "inactive",
    });
    expect(items.find((i) => i.id === "ghost.service")).toMatchObject({
      status: "unknown",
      startup: "not-found",
    });
  });

  it("copes with the ● marker and odd lines", () => {
    const items = parseSystemdList("● failing.service loaded failed failed Fails\ngarbage\n\n");
    expect(items).toEqual([expect.objectContaining({ id: "failing.service", status: "failed" })]);
  });

  it("parses systemctl show and keeps = in values", () => {
    expect(
      parseKeyValues("Id=a.service\nExecStart={ path=/bin/x ; argv[]=/bin/x a=b }\nbad line\n"),
    ).toEqual({
      Id: "a.service",
      ExecStart: "{ path=/bin/x ; argv[]=/bin/x a=b }",
    });
    const details = parseSystemdDetails(
      "Id=a.service\nActiveState=activating\nSubState=start\nUnitFileState=\n---PITIKA-STATUS---\n● a.service\n",
      5,
    );
    expect(details.item).toMatchObject({ status: "changing", startup: null });
    expect(details.statusText).toBe("● a.s");
  });
});

describe("Windows parsers", () => {
  it("reads ConvertTo-Json arrays, single objects and numeric enums", () => {
    const list = parseWindowsList(
      '\uFEFF[{"Name":"Spooler","DisplayName":"Print Spooler","Status":"Running","StartType":"Automatic"},' +
        '{"Name":"wuauserv","DisplayName":"Windows Update","Status":1,"StartType":3},' +
        '{"Name":"bad\'name","DisplayName":"x","Status":"Running","StartType":"Manual"}]',
    );
    expect(list).toEqual([
      expect.objectContaining({ id: "Spooler", status: "running", startup: "Automatic" }),
      expect.objectContaining({
        id: "wuauserv",
        status: "stopped",
        state: "Stopped",
        startup: "Manual",
      }),
    ]);
    expect(
      parseWindowsList(
        '{"Name":"One","DisplayName":"Only","Status":"StopPending","StartType":"Disabled"}',
      ),
    ).toEqual([expect.objectContaining({ id: "One", status: "changing" })]);
    expect(parseWindowsList("")).toEqual([]);
    expect(() => parseWindowsList("not json")).toThrow(ParseError);
  });

  it("reads the details object", () => {
    const details = parseWindowsDetails(
      '{"service":{"Name":"Spooler","DisplayName":"Print Spooler","Status":"Running","StartType":"Automatic"},' +
        '"cim":{"PathName":"C:\\\\x.exe","ProcessId":42,"Description":null}}',
    );
    expect(details.item.id).toBe("Spooler");
    expect(details.properties).toEqual({ PathName: "C:\\x.exe", ProcessId: "42" });
  });
});

describe("Docker parsers", () => {
  it("maps the container list and health", () => {
    const items = parseDockerList([
      {
        Id: "b".repeat(64),
        Names: ["/web"],
        Image: "nginx",
        State: "exited",
        Status: "Exited (0) 1 hour ago",
      },
      {
        Id: "a".repeat(64),
        Names: ["/db"],
        Image: "postgres",
        State: "running",
        Status: "Up 3 hours (unhealthy)",
      },
      { Id: "nothex", Names: ["/x"] },
    ]);
    expect(items).toEqual([
      expect.objectContaining({ name: "db", status: "running", health: "unhealthy" }),
      expect.objectContaining({ name: "web", status: "stopped", health: null }),
    ]);
    expect(healthFromStatus("Up 1 second (health: starting)")).toBe("starting");
    expect(() => parseDockerList({})).toThrow(ParseError);
  });

  it("keeps inspect output to safe fields", () => {
    const result = parseDockerInspect({
      Id: "a".repeat(64),
      Name: "/db",
      State: { Status: "running", Health: { Status: "healthy" } },
      Config: {
        Image: "postgres",
        Env: ["POSTGRES_PASSWORD=secret"],
        Tty: true,
        Cmd: ["--password=x"],
      },
      HostConfig: { RestartPolicy: { Name: "always" } },
      NetworkSettings: { Ports: { "5432/tcp": null } },
    });
    expect(JSON.stringify(result)).not.toContain("secret");
    expect(JSON.stringify(result)).not.toContain("--password");
    expect(result.tty).toBe(true);
    expect(result.item).toMatchObject({ name: "db", startup: "always", health: "healthy" });
    expect(result.properties.Ports).toBe("5432/tcp");
  });

  it("demultiplexes stdout/stderr frames across chunk boundaries", () => {
    const frame = (n: number, text: string) => {
      const payload = Buffer.from(text);
      const header = Buffer.alloc(8);
      header.writeUInt8(n, 0);
      header.writeUInt32BE(payload.length, 4);
      return Buffer.concat([header, payload]);
    };
    const all = Buffer.concat([frame(1, "hello\n"), frame(2, "oops\n")]);
    const decoder = new DockerFrameDecoder();
    const out = [
      ...decoder.push(all.subarray(0, 5)),
      ...decoder.push(all.subarray(5, 17)),
      ...decoder.push(all.subarray(17)),
    ];
    expect(out.map((b) => b.toString())).toEqual(["hello\n", "oops\n"]);
  });
});

describe("remote failure classification", () => {
  it("maps stderr onto stable codes", () => {
    const code = (stderr: string, exit = 1) =>
      classifyRemoteFailure({ code: exit, stderr, stdout: "" }).serviceCode;
    expect(code("sudo: a password is required")).toBe("sudo_password_required");
    expect(code("sudo: a terminal is required to read the password")).toBe(
      "sudo_password_required",
    );
    expect(code("nmsadmin is not in the sudoers file.")).toBe("permission_denied");
    expect(code("Failed to start x.service: Interactive authentication required.")).toBe(
      "permission_denied",
    );
    expect(
      code(
        "Start-Service : Service 'Spooler' cannot be started… Cannot open Spooler service on computer '.'",
      ),
    ).toBe("permission_denied");
    expect(code("Failed to start nope.service: Unit nope.service not found.")).toBe("not_found");
    expect(code("bash: systemctl: command not found", 127)).toBe("remote_error");
    expect(code("weird failure")).toBe("remote_error");
    expect(
      classifyRemoteFailure({ code: 1, stderr: "weird failure\nmore", stdout: "" }).message,
    ).toBe("weird failure");
  });
});
