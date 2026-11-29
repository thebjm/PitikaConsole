import { describe, expect, it } from "vitest";
import { OneTimeSudoPassword, SUDO_PROMPT, SudoPromptWatcher } from "./sudo.js";
import {
  ServiceNameError,
  dockerPaths,
  powershellCommand,
  psQuote,
  shellQuote,
  systemdActionCommand,
  systemdDetailsCommand,
  systemdListCommand,
  systemdLogsCommand,
  windowsActionScript,
  windowsLogsScript,
} from "./commands.js";
import { decodePowershell } from "../test/fake-services.js";

describe("quoting", () => {
  it("single-quotes for POSIX shells and PowerShell", () => {
    expect(shellQuote("nginx.service")).toBe("'nginx.service'");
    expect(shellQuote("a'b")).toBe(`'a'"'"'b'`);
    expect(psQuote("it's")).toBe("'it''s'");
  });
});

describe("systemd commands", () => {
  it("uses fixed templates with the unit quoted after --", () => {
    expect(systemdActionCommand("nginx.service", "restart", "off")).toBe(
      "LC_ALL=C SYSTEMD_COLORS=0 SYSTEMD_PAGER= systemctl --no-ask-password restart -- 'nginx.service'",
    );
    expect(systemdActionCommand("nginx.service", "stop", "nopass")).toContain(
      "sudo -n systemctl --no-ask-password stop -- 'nginx.service'",
    );
    expect(systemdDetailsCommand("getty@tty1.service")).toContain("-- 'getty@tty1.service'");
    expect(systemdLogsCommand("ssh.service", "off", 200)).toMatch(
      /journalctl .* -n 200 -f -u 'ssh.service'$/,
    );
    expect(systemdLogsCommand("ssh.service", "nopass", 50)).toContain("sudo -n journalctl");
    expect(systemdListCommand()).toContain("list-unit-files --type=service");
  });

  it("asks sudo to read the password from stdin with our marker prompt (never on the command line)", () => {
    const action = systemdActionCommand("nginx.service", "start", "stdin");
    expect(action).toContain(
      `sudo -S -p '${SUDO_PROMPT}' systemctl --no-ask-password start -- 'nginx.service'`,
    );
    expect(action.startsWith("LC_ALL=C ")).toBe(true);
    expect(systemdLogsCommand("ssh.service", "stdin", 10)).toContain(
      `sudo -S -p '${SUDO_PROMPT}' journalctl`,
    );
  });

  it("refuses names outside the allowlist", () => {
    for (const bad of [
      "x; reboot.service",
      "$(id).service",
      "-x.service",
      "nginx",
      "a'b.service",
      "foo@.service",
      "",
    ]) {
      expect(() => systemdActionCommand(bad, "start", "off"), bad).toThrow(ServiceNameError);
      expect(() => systemdLogsCommand(bad, "off", 10), bad).toThrow(ServiceNameError);
    }
    expect(() =>
      systemdActionCommand("dev-disk-by\\x2duuid.service", "start", "off"),
    ).not.toThrow();
  });
});

describe("Windows commands", () => {
  it("wraps scripts in -EncodedCommand (UTF-16LE base64)", () => {
    const command = powershellCommand(windowsActionScript("MSSQL$SQLEXPRESS", "start"));
    expect(command).toMatch(
      /^powershell -NoLogo -NoProfile -NonInteractive .* -EncodedCommand [A-Za-z0-9+/=]+$/,
    );
    const script = decodePowershell(command);
    expect(script).toContain("Start-Service -Name 'MSSQL$SQLEXPRESS' -Confirm:$false");
    expect(script).toContain("$ErrorActionPreference='Stop'");
    expect(script).not.toContain("-Force");
  });

  it("refuses quotes and other metacharacters in names", () => {
    for (const bad of ["Spooler'; Stop-Computer; '", 'a"b', "a`b", "a;b", "a|b", " lead", "-x"]) {
      expect(() => windowsActionScript(bad, "stop"), bad).toThrow(ServiceNameError);
    }
    expect(windowsLogsScript("Spooler", 50)).toContain("Select-Object -First 50");
  });
});

describe("Docker paths", () => {
  it("encodes ids and names into fixed API paths", () => {
    expect(dockerPaths.list()).toBe("/containers/json?all=1");
    expect(dockerPaths.action("pitika-nginx", "start")).toBe("/containers/pitika-nginx/start");
    expect(dockerPaths.action("pitika-nginx", "stop")).toBe("/containers/pitika-nginx/stop?t=10");
    expect(dockerPaths.logs("a".repeat(64), 200)).toContain(
      "follow=1&stdout=1&stderr=1&timestamps=1&tail=200",
    );
    for (const bad of ["../images", "a/b", "x?y", "-x", ""]) {
      expect(() => dockerPaths.inspect(bad), bad).toThrow(ServiceNameError);
    }
  });
});

describe("sudo prompt watcher", () => {
  it("strips prompts, counts them, and handles a marker split across chunks", () => {
    const seen: number[] = [];
    const watcher = new SudoPromptWatcher((n) => seen.push(n));
    const half = SUDO_PROMPT.length >> 1;
    let out = watcher.feed(`lecture\n${SUDO_PROMPT.slice(0, half)}`);
    expect(seen).toEqual([]);
    out += watcher.feed(`${SUDO_PROMPT.slice(half)}\nSorry, try again.\n${SUDO_PROMPT}`);
    out += watcher.flush();
    expect(seen).toEqual([1, 2]);
    expect(out).toBe("lecture\n\nSorry, try again.\n");
    expect(out).not.toContain("pitika");
  });

  it("passes ordinary output through, including a lone '#'", () => {
    const watcher = new SudoPromptWatcher(() => undefined);
    expect(watcher.feed("line one\n#") + watcher.feed(" comment\n") + watcher.flush()).toBe(
      "line one\n# comment\n",
    );
    expect(watcher.prompts).toBe(0);
  });

  it("hands the password out once and wipes it", () => {
    const password = new OneTimeSudoPassword("s3cret", "typed");
    const bytes = password.take();
    expect(bytes?.toString("utf8")).toBe("s3cret\n");
    expect(password.take()).toBeNull();
    const other = new OneTimeSudoPassword("x", "credential");
    other.wipe();
    expect(other.take()).toBeNull();
  });
});
