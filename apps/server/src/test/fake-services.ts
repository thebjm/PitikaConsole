// Fakes for the Services integration tests: an exec handler that answers like systemctl /
// journalctl / powershell would, and a tiny Docker Engine API on a UNIX socket (reached through
// the test SSH server's streamlocal forwarding, or directly). Test-only; not built.
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { ServerResponse } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerChannel } from "ssh2";

export const SYSTEMD_UNITS_OUTPUT = [
  "nginx.service      loaded active   running A high performance web server",
  "ssh.service        loaded active   running OpenBSD Secure Shell server",
  "broken.service     loaded failed   failed  Something that crashed",
  "ghost.service      not-found inactive dead ghost.service",
  "",
].join("\n");

export const SYSTEMD_FILES_OUTPUT = [
  "nginx.service     enabled  enabled",
  "ssh.service       enabled  enabled",
  "broken.service    disabled enabled",
  "cron.service      disabled enabled",
  "getty@.service    enabled  enabled",
  "",
].join("\n");

export interface FakeSystemState {
  units: Record<string, { active: string; sub: string; description: string }>;
  /**
   * When true, sudo needs a password: `sudo -n …` fails, and `sudo -S -p <prompt> …` prints the
   * prompt and reads a line from stdin, accepting `sudoPassword` (a wrong one gets one retry
   * prompt, like real sudo; stdin closed then fails with "incorrect password attempt").
   */
  sudoNeedsPassword: boolean;
  sudoPassword: string;
  /** Every line sudo -S read from stdin, in order (tests check what the server sent). */
  sudoStdin: string[];
  /** When false, systemctl start/stop/restart without sudo is refused like polkit does. */
  allowWithoutSudo: boolean;
  windows: { Name: string; DisplayName: string; Status: string; StartType: string }[];
  /** Log channels currently open (journalctl -f / PowerShell loop). */
  openLogChannels: Set<ServerChannel>;
}

export function fakeSystemState(): FakeSystemState {
  return {
    units: {
      "nginx.service": {
        active: "active",
        sub: "running",
        description: "A high performance web server",
      },
      "cron.service": {
        active: "inactive",
        sub: "dead",
        description: "Regular background program processing daemon",
      },
    },
    sudoNeedsPassword: false,
    sudoPassword: "sudo-pass-456",
    sudoStdin: [],
    allowWithoutSudo: true,
    windows: [
      { Name: "Spooler", DisplayName: "Print Spooler", Status: "Running", StartType: "Automatic" },
      {
        Name: "MSSQL$SQLEXPRESS",
        DisplayName: "SQL Server (SQLEXPRESS)",
        Status: "Stopped",
        StartType: "Manual",
      },
    ],
    openLogChannels: new Set(),
  };
}

function finish(channel: ServerChannel, code: number, stdout = "", stderr = ""): void {
  if (stdout !== "") channel.write(stdout);
  if (stderr !== "") channel.stderr.write(stderr);
  channel.exit(code);
  channel.end();
}

/** A "follow" command is running until the client closes the channel (or disconnects). */
function trackLog(state: FakeSystemState, channel: ServerChannel): void {
  state.openLogChannels.add(channel);
  const done = () => state.openLogChannels.delete(channel);
  channel.on("close", done);
  channel.on("end", done);
  // ssh2 servers report a client-side channel close as "finish" when the input is never read.
  channel.on("finish", done);
  channel.on("error", done);
}

const UNIT_RE = /-- '([^']+)'/;

/** Decode the script inside `powershell … -EncodedCommand <base64>`. */
export function decodePowershell(command: string): string | null {
  const match = /-EncodedCommand ([A-Za-z0-9+/=]+)$/.exec(command);
  return match?.[1] ? Buffer.from(match[1], "base64").toString("utf16le") : null;
}

/** Read one line from the channel's stdin; null when it ends first. */
function readLine(channel: ServerChannel, done: (line: string | null) => void): void {
  let buffer = "";
  let settled = false;
  const finishWith = (line: string | null) => {
    if (settled) return;
    settled = true;
    channel.removeListener("data", onData);
    channel.removeListener("end", onEnd);
    done(line);
  };
  const onData = (data: Buffer) => {
    buffer += data.toString("utf8");
    const index = buffer.indexOf("\n");
    if (index !== -1) finishWith(buffer.slice(0, index));
  };
  const onEnd = () => {
    finishWith(null);
  };
  channel.on("data", onData);
  channel.on("end", onEnd);
}

/**
 * `sudo -S -p '<prompt>'`: prompt (stderr, or the pty when there is one), read the password from
 * stdin, one retry, then give up. Calls `run` once sudo lets the command through.
 */
function fakeSudoStdin(
  state: FakeSystemState,
  command: string,
  channel: ServerChannel,
  pty: boolean,
  run: () => void,
): void {
  if (!state.sudoNeedsPassword) {
    run();
    return;
  }
  const prompt = /sudo -S -p '([^']*)'/.exec(command)?.[1] ?? "Password:";
  const say = (text: string) => {
    if (pty) channel.write(text);
    else channel.stderr.write(text);
  };
  const attempt = (tries: number) => {
    say(prompt);
    readLine(channel, (line) => {
      // The client closed the channel while sudo waited (it gave up after a rejected try).
      if (line === null && (channel.writableEnded || channel.destroyed)) return;
      if (line !== null) state.sudoStdin.push(line);
      say("\n");
      if (line === state.sudoPassword) {
        run();
        return;
      }
      if (line !== null && tries < 2) {
        say("Sorry, try again.\n");
        attempt(tries + 1);
        return;
      }
      const count = line === null ? tries - 1 : tries;
      finish(
        channel,
        1,
        "",
        count > 0
          ? `sudo: ${String(count)} incorrect password attempt${count > 1 ? "s" : ""}\n`
          : "sudo: no password was provided\n",
      );
    });
  };
  attempt(1);
}

export function fakeExec(state: FakeSystemState) {
  return (command: string, channel: ServerChannel, info?: { pty: boolean }): void => {
    if (command.includes("sudo -S ")) {
      fakeSudoStdin(state, command, channel, info?.pty ?? false, () => {
        fakeCommand(state, command, channel);
      });
      return;
    }
    fakeCommand(state, command, channel);
  };
}

function fakeCommand(state: FakeSystemState, command: string, channel: ServerChannel): void {
  {
    const usesSudo = command.includes("sudo -n ") || command.includes("sudo -S ");
    if (command.includes("sudo -n ") && state.sudoNeedsPassword) {
      finish(channel, 1, "", "sudo: a password is required\n");
      return;
    }
    if (command.includes("systemctl list-units")) {
      finish(channel, 0, `${SYSTEMD_UNITS_OUTPUT}---PITIKA-UNIT-FILES---\n${SYSTEMD_FILES_OUTPUT}`);
      return;
    }
    if (command.includes("systemctl show")) {
      const unit = UNIT_RE.exec(command)?.[1] ?? "";
      const known = state.units[unit];
      if (!known) {
        finish(
          channel,
          0,
          `Id=${unit}\nLoadState=not-found\nActiveState=inactive\n---PITIKA-STATUS---\n`,
          `Unit ${unit} could not be found.\n`,
        );
        return;
      }
      finish(
        channel,
        0,
        `Id=${unit}\nDescription=${known.description}\nLoadState=loaded\nActiveState=${known.active}\n` +
          `SubState=${known.sub}\nUnitFileState=enabled\nMainPID=1234\nExecMainStartTimestamp=Sat 2026-11-28 10:00:00 UTC\n` +
          `---PITIKA-STATUS---\n● ${unit} - ${known.description}\n     Active: ${known.active} (${known.sub})\n`,
      );
      return;
    }
    const action = /systemctl --no-ask-password (start|stop|restart) /.exec(command)?.[1];
    if (action) {
      if (!usesSudo && !state.allowWithoutSudo) {
        finish(
          channel,
          1,
          "",
          "Failed to start nginx.service: Interactive authentication required.\n",
        );
        return;
      }
      const unit = UNIT_RE.exec(command)?.[1] ?? "";
      const known = state.units[unit];
      if (!known) {
        finish(channel, 5, "", `Failed to ${action} ${unit}: Unit ${unit} not found.\n`);
        return;
      }
      known.active = action === "stop" ? "inactive" : "active";
      known.sub = action === "stop" ? "dead" : "running";
      finish(channel, 0);
      return;
    }
    if (command.includes("journalctl")) {
      trackLog(state, channel);
      channel.write("2026-11-28T10:00:00+0000 nginx[1]: started\r\n");
      channel.write("2026-11-28T10:00:01+0000 nginx[1]: listening on :80\r\n");
      return; // follow: stays open until the client closes the channel
    }
    const script = decodePowershell(command);
    if (script !== null) {
      if (script.includes("Get-Service | Select-Object")) {
        finish(channel, 0, JSON.stringify(state.windows));
        return;
      }
      const ps = /(Start|Stop|Restart)-Service -Name '([^']+)'/.exec(script);
      if (ps) {
        const svc = state.windows.find((s) => s.Name === ps[2]);
        if (!svc) {
          finish(
            channel,
            1,
            "",
            `Start-Service : Cannot find any service with service name '${ps[2] ?? ""}'.\n`,
          );
          return;
        }
        svc.Status = ps[1] === "Stop" ? "Stopped" : "Running";
        finish(channel, 0);
        return;
      }
      const details = /\$g=Get-Service -Name '([^']+)'/.exec(script);
      if (details) {
        const svc = state.windows.find((s) => s.Name === details[1]);
        if (!svc) {
          finish(channel, 1, "", "Get-Service : Cannot find any service with service name.\n");
          return;
        }
        finish(
          channel,
          0,
          JSON.stringify({
            service: svc,
            cim: { PathName: "C:\\svc.exe", StartName: "LocalSystem", ProcessId: 42 },
          }),
        );
        return;
      }
      if (script.includes("Get-WinEvent")) {
        trackLog(state, channel);
        channel.write(
          "2026-11-28T10:00:00+00:00 [Information] The Print Spooler service entered the running state.\r\n",
        );
        channel.write("#pitika-heartbeat\r\n");
        return;
      }
    }
    finish(channel, 127, "", "sh: 1: unknown: not found\n");
  }
}

// ───────────────────────────── Docker ─────────────────────────────

export interface FakeContainer {
  Id: string;
  Name: string;
  Image: string;
  State: string;
  Status: string;
  Tty: boolean;
}

export interface FakeDocker {
  socketPath: string;
  containers: FakeContainer[];
  requests: string[];
  openLogs: Set<ServerResponse>;
  close(): Promise<void>;
}

function frame(stream: 1 | 2, text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  const header = Buffer.alloc(8);
  header.writeUInt8(stream, 0);
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

export async function startFakeDocker(): Promise<FakeDocker> {
  const dir = mkdtempSync(join(tmpdir(), "pitika-docker-"));
  const socketPath = join(dir, "docker.sock");
  const containers: FakeContainer[] = [
    {
      Id: "a".repeat(64),
      Name: "pitika-guacd",
      Image: "guacamole/guacd:1.6.0",
      State: "running",
      Status: "Up 2 hours (healthy)",
      Tty: false,
    },
    {
      Id: "b".repeat(64),
      Name: "pitika-nginx",
      Image: "nginx:alpine",
      State: "exited",
      Status: "Exited (0) 5 minutes ago",
      Tty: true,
    },
  ];
  const requests: string[] = [];
  const openLogs = new Set<ServerResponse>();
  const find = (ref: string) =>
    containers.find((c) => c.Id === ref || c.Name === ref || c.Id.startsWith(ref));
  const json = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://docker");
    requests.push(`${req.method ?? ""} ${url.pathname}${url.search}`);
    if (url.pathname === "/containers/json") {
      json(
        res,
        200,
        containers.map((c) => ({
          Id: c.Id,
          Names: [`/${c.Name}`],
          Image: c.Image,
          State: c.State,
          Status: c.Status,
        })),
      );
      return;
    }
    const match = /^\/containers\/([^/]+)\/(json|start|stop|restart|logs)$/.exec(url.pathname);
    const container = match?.[1] ? find(decodeURIComponent(match[1])) : undefined;
    if (!match || !container) {
      json(res, 404, { message: `No such container: ${match?.[1] ?? "?"}` });
      return;
    }
    const op = match[2];
    if (op === "json") {
      json(res, 200, {
        Id: container.Id,
        Name: `/${container.Name}`,
        Created: "2026-11-28T09:00:00Z",
        RestartCount: 0,
        State: {
          Status: container.State,
          StartedAt: "2026-11-28T10:00:00Z",
          ExitCode: 0,
          ...(container.Status.includes("healthy") ? { Health: { Status: "healthy" } } : {}),
        },
        Config: { Image: container.Image, Tty: container.Tty, Env: ["DB_PASSWORD=supersecret"] },
        HostConfig: { RestartPolicy: { Name: "unless-stopped" } },
        NetworkSettings: { Ports: { "4822/tcp": [{ HostIp: "127.0.0.1", HostPort: "4822" }] } },
      });
      return;
    }
    if (op === "start" || op === "stop" || op === "restart") {
      if (req.method !== "POST") {
        json(res, 405, { message: "method not allowed" });
        return;
      }
      const target = op === "stop" ? "exited" : "running";
      if (container.State === target && op !== "restart") {
        res.writeHead(304);
        res.end();
        return;
      }
      container.State = target;
      container.Status = target === "running" ? "Up 1 second" : "Exited (0) 1 second ago";
      res.writeHead(204);
      res.end();
      return;
    }
    // logs
    res.writeHead(200, {
      "content-type": container.Tty
        ? "application/vnd.docker.raw-stream"
        : "application/vnd.docker.multiplexed-stream",
    });
    openLogs.add(res);
    res.on("close", () => openLogs.delete(res));
    const lines = [
      "2026-11-28T10:00:00Z guacd[1]: Guacamole proxy daemon (guacd) version 1.6.0 started\n",
      "2026-11-28T10:00:01Z guacd[1]: Listening on host 0.0.0.0, port 4822\n",
    ];
    for (const [index, line] of lines.entries()) {
      res.write(container.Tty ? Buffer.from(line) : frame(index === 0 ? 1 : 2, line));
    }
  });
  await new Promise<void>((resolve) => {
    server.listen(socketPath, resolve);
  });
  return {
    socketPath,
    containers,
    requests,
    openLogs,
    close: () =>
      new Promise<void>((resolve) => {
        for (const res of openLogs) res.destroy();
        server.closeAllConnections();
        server.close(() => {
          rmSync(dir, { recursive: true, force: true });
          resolve();
        });
      }),
  };
}

/** For startTestSshServer's streamlocal option: connect to the fake daemon for one path only. */
export function dockerStreamlocal(docker: FakeDocker, allowedPath = "/var/run/docker.sock") {
  return (socketPath: string) => (socketPath === allowedPath ? connect(docker.socketPath) : null);
}
