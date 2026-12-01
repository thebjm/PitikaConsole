#!/usr/bin/env node
// PitikaConsole all-in-one image supervisor (runs under tini as PID 1's child).
//
// Starts the remote engine (bound to 127.0.0.1 only, never published) and the PitikaConsole
// server, restarts either one if it exits, with backoff, and on SIGTERM/SIGINT stops both
// cleanly. Plain Node, no dependencies. Exports small helpers so tests can check the commands.
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const ENGINE_PREFIX = "/opt/guacamole"; // where the upstream engine build expects to live
const ENGINE_SYS = "/opt/engine/sys"; // its private libraries and musl loader
const STOP_GRACE_MS = 10_000;
// The engine's home folder. FreeRDP writes its certificate store and settings under $HOME; the
// image's root file system is read-only, so /home/node is not writable and every RDP attempt
// failed with "Security negotiation failed". /tmp is a writable tmpfs (wiped on restart).
export const ENGINE_HOME = "/tmp/engine-home";
const STABLE_AFTER_MS = 60_000;

/** Delay before restart number `failures` (1, 2, 4 … 30 s). */
export function backoffMs(failures) {
  return Math.min(30_000, 1000 * 2 ** Math.max(0, failures - 1));
}

/** The engine command line: its own loader, its own libraries, loopback only, foreground. */
export function engineCommand(env = process.env, loaderName = readLoaderName()) {
  const level = ["error", "warning", "info", "debug", "trace"].includes(env.PITIKA_ENGINE_LOG_LEVEL)
    ? env.PITIKA_ENGINE_LOG_LEVEL
    : "info";
  return {
    command: `${ENGINE_SYS}/${loaderName}`,
    args: [
      "--library-path",
      `${ENGINE_PREFIX}/lib:${ENGINE_SYS}`,
      `${ENGINE_PREFIX}/sbin/guacd`,
      "-f",
      "-b",
      "127.0.0.1",
      "-l",
      String(env.PITIKA_ENGINE_PORT ?? "4822"),
      "-L",
      level,
    ],
    // The engine gets a minimal environment: nothing of the server's settings.
    env: {
      PATH: "/usr/local/bin:/usr/bin:/bin",
      HOME: ENGINE_HOME,
      LC_ALL: "C.UTF-8",
      XDG_CACHE_HOME: env.XDG_CACHE_HOME ?? "/tmp/.cache",
    },
  };
}

export function serverCommand(env = process.env) {
  return { command: process.execPath, args: ["/app/dist/index.js"], env: { ...env }, cwd: "/app" };
}

function readLoaderName() {
  try {
    return readFileSync("/opt/engine/LOADER", "utf8").trim();
  } catch {
    return "ld-musl-x86_64.so.1";
  }
}

function log(message) {
  process.stdout.write(`[supervisor] ${new Date().toISOString()} ${message}\n`);
}

function supervise(name, spec, state) {
  const child = { proc: null, failures: 0, timer: null };
  const start = () => {
    if (state.stopping) return;
    const startedAt = Date.now();
    log(`starting ${name}`);
    const proc = spawn(spec.command, spec.args, {
      env: spec.env,
      cwd: spec.cwd,
      stdio: ["ignore", "inherit", "inherit"],
    });
    child.proc = proc;
    proc.on("error", (error) => {
      log(`${name} could not start: ${error.message}`);
    });
    proc.on("exit", (code, signal) => {
      child.proc = null;
      if (state.stopping) {
        state.onChildStopped();
        return;
      }
      child.failures = Date.now() - startedAt > STABLE_AFTER_MS ? 1 : child.failures + 1;
      const delay = backoffMs(child.failures);
      log(`${name} exited (${signal ?? `code ${String(code)}`}); restarting in ${delay / 1000}s`);
      child.timer = setTimeout(start, delay);
    });
  };
  start();
  return child;
}

export function main() {
  const dataDir = process.env.PITIKA_DATA_DIR ?? "/data";
  const recordings = process.env.PITIKA_ENGINE_RECORDING_DIR;
  try {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    if (recordings) mkdirSync(recordings, { recursive: true, mode: 0o770 });
  } catch (error) {
    log(`cannot prepare ${dataDir}: ${error.message} (is the volume writable by uid 1000?)`);
  }
  try {
    mkdirSync(ENGINE_HOME, { recursive: true, mode: 0o700 });
  } catch (error) {
    log(`cannot prepare ${ENGINE_HOME}: ${error.message} (RDP needs a writable /tmp)`);
  }
  const state = { stopping: false, onChildStopped: () => {} };
  const children = [
    supervise("remote engine", engineCommand(), state),
    supervise("server", serverCommand(), state),
  ];
  const stop = (signal) => {
    if (state.stopping) return;
    state.stopping = true;
    log(`received ${signal}, stopping`);
    const running = children.filter((c) => c.proc !== null);
    for (const c of children) if (c.timer) clearTimeout(c.timer);
    let left = running.length;
    if (left === 0) process.exit(0);
    state.onChildStopped = () => {
      left -= 1;
      if (left <= 0) process.exit(0);
    };
    for (const c of running) c.proc.kill("SIGTERM");
    setTimeout(() => {
      for (const c of children) c.proc?.kill("SIGKILL");
      process.exit(0);
    }, STOP_GRACE_MS).unref();
  };
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
