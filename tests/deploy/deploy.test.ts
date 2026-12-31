import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const root = new URL("../../", import.meta.url);
const read = (path: string): string => readFileSync(new URL(path, root), "utf8");
const exists = (path: string): boolean => {
  try {
    readFileSync(new URL(path, root));
    return true;
  } catch {
    return false;
  }
};

interface Service {
  image?: string;
  ports?: string[];
  environment?: Record<string, string>;
  build?: { context?: string; dockerfile?: string };
  read_only?: boolean;
  volumes?: string[];
  tmpfs?: string[];
  cap_drop?: string[];
  cap_add?: string[];
  user?: string;
  network_mode?: string;
  command?: string[];
  restart?: string;
  depends_on?: Record<string, { condition: string }>;
  extra_hosts?: string[];
  security_opt?: string[];
  pull_policy?: string;
}

const compose = parse(read("deploy/docker-compose.yml")) as {
  name: string;
  services: Record<string, Service>;
  volumes?: Record<string, unknown>;
};

const services = compose.services;
const service = (name: string): Service => {
  const found = services[name];
  if (found === undefined) throw new Error(`missing service ${name}`);
  return found;
};
const app = () => service("pitikaconsole");

describe("deploy/docker-compose.yml (single image)", () => {
  it("defines only init and the all-in-one service (no Caddy, no separate engine)", () => {
    expect(Object.keys(services).sort()).toEqual(["init", "pitikaconsole"]);
    expect(read("deploy/docker-compose.yml")).not.toMatch(/caddy:|guacd:|guacamole\//i);
  });

  it("builds the root Dockerfile and runs the same image as init", () => {
    expect(app().build?.dockerfile).toBe("Dockerfile");
    expect(app().build?.context).toBe("..");
    expect(service("init").image).toBe(app().image);
    expect(service("init").pull_policy).toBe("never");
  });

  it("publishes only the HTTPS port, on loopback by default", () => {
    expect(app().ports).toEqual([
      "${PITIKA_BIND_ADDRESS:-127.0.0.1}:${PITIKA_HTTPS_PORT:-8443}:8443",
    ]);
    expect(service("init").ports).toBeUndefined();
    expect(read("deploy/docker-compose.yml")).not.toMatch(/4822:/);
  });

  it("feeds the certificate names, falling back to the old Caddy site address", () => {
    expect(app().environment?.PITIKA_TLS_SAN).toBe("${PITIKA_TLS_SAN:-${PITIKA_SITE_ADDRESS:-}}");
  });

  it("reuses the existing pitika-data and pitika-recordings volumes", () => {
    expect(Object.keys(compose.volumes ?? {}).sort()).toEqual(["pitika-data", "pitika-recordings"]);
    expect(compose.name).toBe("pitikaconsole");
    expect(app().volumes).toContain("pitika-data:/data");
    expect(app().volumes).toContain("pitika-recordings:/recordings");
    expect(app().volumes).toContain("${PITIKA_ARCHIVE_DIR:-./archive}:/archive");
    const env = app().environment ?? {};
    expect(env.PITIKA_ENGINE_RECORDING_DIR).toBe("/recordings");
    expect(env.PITIKA_RECORDING_LOCAL_DIR).toBe("/recordings");
  });

  it("is hardened: read-only root FS, no capabilities, no privilege escalation", () => {
    expect(app().read_only).toBe(true);
    expect(app().cap_drop).toEqual(["ALL"]);
    expect(app().cap_add).toBeUndefined();
    expect(app().security_opt).toContain("no-new-privileges:true");
    const tmpfs = app().tmpfs ?? [];
    expect(tmpfs[0]).toMatch(/^\/tmp:size=/);
    for (const dir of [
      "/var/cache/samba",
      "/var/lib/samba",
      "/var/lib/samba/private",
      "/run/samba",
    ]) {
      expect(tmpfs).toContain(`${dir}:uid=1000,gid=1000,mode=0700`);
    }
  });

  it("runs a minimal one-shot init (only CHOWN/FOWNER, no network) first", () => {
    const init = service("init");
    expect(init.user).toBe("0:0");
    expect(init.network_mode).toBe("none");
    expect(init.read_only).toBe(true);
    expect(init.restart).toBe("no");
    expect(init.cap_drop).toEqual(["ALL"]);
    expect([...(init.cap_add ?? [])].sort()).toEqual(["CHOWN", "FOWNER"]);
    expect(init.command?.join("\n")).toMatch(/chown 1000:1000 \/recordings \/data/);
    expect(read("deploy/docker-compose.yml")).toContain("$$(stat -c %u /archive)");
    expect(app().depends_on?.init?.condition).toBe("service_completed_successfully");
  });

  it("lets device entries reach the Docker host as host.docker.internal", () => {
    expect(app().extra_hosts).toContain("host.docker.internal:host-gateway");
  });

  it("no longer ships the Caddy config or the old server-only Dockerfile", () => {
    expect(exists("deploy/Caddyfile")).toBe(false);
    expect(exists("apps/server/Dockerfile")).toBe(false);
  });
});

describe("Dockerfile (all-in-one image)", () => {
  const dockerfile = read("Dockerfile");
  const stage = (name: string) => {
    const start = dockerfile.indexOf(`AS ${name}`);
    const next = dockerfile.indexOf("\nFROM ", start + 1);
    return dockerfile.slice(start, next === -1 ? undefined : next);
  };

  it("pins both base images to exact versions, overridable for a mirror", () => {
    expect(dockerfile).toMatch(/^ARG NODE_IMAGE=node:\d+\.\d+\.\d+-alpine$/m);
    expect(dockerfile).toMatch(/^ARG ENGINE_IMAGE=guacamole\/guacd:1\.6\.0$/m);
    expect(dockerfile).not.toMatch(/:latest\b/);
    expect(dockerfile).toMatch(/^ARG RUST_IMAGE=rust:\d+\.\d+\.\d+-alpine\d+\.\d+$/m);
    expect(dockerfile.match(/^FROM /gm)).toHaveLength(5);
  });

  it("compiles PitikaEngine from engine/ with retried downloads and ships it", () => {
    const engine = stage("pitika-engine");
    expect(engine).toContain("cargo fetch --locked");
    expect(engine).toContain("CARGO_NET_RETRY=10");
    expect(engine).toContain("cargo build --release --locked --offline");
    // Rust's pinned toolchain must match the build image.
    const toolchain = read("engine/rust-toolchain.toml");
    const rust = /^ARG RUST_IMAGE=rust:(\d+\.\d+\.\d+)-/m.exec(dockerfile)?.[1];
    expect(toolchain).toContain(`channel = "${String(rust)}"`);
    const runtime = stage("runtime");
    expect(runtime).toContain("/opt/pitika-engine/pitika-engine");
    expect(runtime).toContain("PITIKA_PITIKAENGINE_PATH=/opt/pitika-engine/pitika-engine");
    // The Classic engine is still shipped and still the default.
    expect(runtime).toContain("PITIKA_ENGINE_PORT=4822");
  });

  it("bundles a pinned, checksum-verified Nuclei engine and checks, with their licences", () => {
    expect(dockerfile).toMatch(/^ARG NUCLEI_VERSION=\d+\.\d+\.\d+$/m);
    expect(dockerfile).toMatch(/^ARG NUCLEI_SHA256_AMD64=[0-9a-f]{64}$/m);
    expect(dockerfile).toMatch(/^ARG NUCLEI_SHA256_ARM64=[0-9a-f]{64}$/m);
    expect(dockerfile).toMatch(/^ARG NUCLEI_TEMPLATES_VERSION=\d+\.\d+\.\d+$/m);
    expect(dockerfile).toMatch(/^ARG NUCLEI_TEMPLATES_SHA256=[0-9a-f]{64}$/m);
    const nuclei = stage("nuclei");
    expect(nuclei).toContain('echo "${sum}  nuclei.zip" | sha256sum -c -');
    expect(nuclei).toContain(
      'echo "${NUCLEI_TEMPLATES_SHA256}  templates.tar.gz" | sha256sum -c -',
    );
    expect(nuclei).toContain("https://github.com/projectdiscovery/nuclei/releases/download/");
    expect(nuclei).toContain('"source":"bundled"');
    const runtime = stage("runtime");
    expect(runtime).toContain("/licenses/nuclei/LICENSE.md");
    expect(runtime).toContain("/licenses/nuclei-templates/LICENSE.md");
    expect(runtime).toContain("PITIKA_NUCLEI_PATH=/opt/nuclei/bin/nuclei");
    expect(runtime).toContain("PITIKA_NUCLEI_TEMPLATES_DIR=/opt/nuclei/templates");
  });

  it("collects the engine with its own libraries and loader, and proves they resolve", () => {
    const engine = stage("engine");
    expect(engine).toMatch(/--list/);
    expect(engine).toContain('cp -L "$LOADER" /opt/engine/sys/');
    expect(engine).toContain("not found");
    expect(engine).toContain("cp /opt/guacamole/DEPENDENCIES");
  });

  it("runs as the unprivileged node user under tini, with a health check", () => {
    const runtime = stage("runtime");
    expect(runtime).toMatch(/^USER node$/m);
    expect(runtime).toContain("apk add --no-cache tini samba-client");
    expect(runtime).toContain("smbclient --version");
    expect(runtime).toContain("apk upgrade --no-cache");
    expect(runtime).toContain("rm -rf /usr/local/lib/node_modules/npm");
    expect(runtime).toContain('ENTRYPOINT ["/sbin/tini", "--"]');
    expect(runtime).toContain('CMD ["node", "/usr/local/lib/pitikaconsole/healthcheck.mjs"]');
    expect(runtime).toContain('CMD ["node", "/usr/local/lib/pitikaconsole/supervisor.mjs"]');
    expect(runtime).toContain("guacd -v");
    expect(runtime).toContain("better-sqlite3");
  });

  it("serves built-in HTTPS on 8443 with all state on /data", () => {
    const runtime = stage("runtime");
    for (const env of [
      "PITIKA_TLS=on",
      "PITIKA_PORT=8443",
      "PITIKA_HOST=0.0.0.0",
      "PITIKA_DATA_DIR=/data",
      "PITIKA_ENGINE_HOST=127.0.0.1",
      "PITIKA_ENGINE_RECORDING_DIR=/data/remote-recordings",
      "PITIKA_RECORDING_LOCAL_DIR=/data/remote-recordings",
    ]) {
      expect(runtime).toContain(env);
    }
    expect(runtime).toMatch(/^VOLUME \["\/data"\]$/m);
    expect(runtime).toMatch(/^EXPOSE 8443$/m);
    expect(runtime).toContain("chown node:node /data /archive");
  });

  it("ships the third-party notices and the vendored client licence", () => {
    expect(dockerfile).toContain("COPY THIRD_PARTY_NOTICES.md /licenses/THIRD_PARTY_NOTICES.md");
    expect(dockerfile).toContain("packages/remote-client/LICENSE /licenses/remote-client/LICENSE");
    expect(dockerfile).toContain("packages/remote-client/NOTICE /licenses/remote-client/NOTICE");
    expect(exists("THIRD_PARTY_NOTICES.md")).toBe(true);
  });

  it("ships PitikaConsole's own Apache-2.0 LICENSE and NOTICE and labels the image", () => {
    expect(dockerfile).toContain("COPY LICENSE NOTICE /licenses/pitikaconsole/");
    expect(dockerfile).toContain('org.opencontainers.image.licenses="Apache-2.0"');
    expect(exists("LICENSE")).toBe(true);
    expect(read("LICENSE")).toContain("Version 2.0, January 2004");
    expect(read("NOTICE")).toContain("Copyright 2026–2027 Bhaskar J Mudoi");
    // Section 4(d): the bundled Apache Guacamole NOTICE travels with ours.
    expect(read("NOTICE")).toContain("Copyright 2020 The Apache Software Foundation");
    const pkg = JSON.parse(read("package.json")) as { license?: string };
    expect(pkg.license).toBe("Apache-2.0");
  });

  it("never ships runtime data from the build context", () => {
    expect(dockerfile).toContain("rm -rf /out/data /out/recordings");
    const dockerignore = read(".dockerignore").split("\n");
    for (const pattern of ["**/data", "**/.env", "**/*.key", "**/*.cast", "deploy/archive"]) {
      expect(dockerignore).toContain(pattern);
    }
    for (const pattern of [
      "deploy",
      "deploy/image",
      "THIRD_PARTY_NOTICES.md",
      "LICENSE",
      "NOTICE",
      "packages",
    ]) {
      expect(dockerignore).not.toContain(pattern);
    }
  });
});

describe("deploy/image supervisor and health check", () => {
  interface Spec {
    command: string;
    args: string[];
    env: Record<string, string>;
    cwd?: string;
  }
  const load = async () =>
    (await import(fileURLToPath(new URL("deploy/image/supervisor.mjs", root)))) as {
      backoffMs: (n: number) => number;
      engineCommand: (env: Record<string, string | undefined>, loader: string) => Spec;
      serverCommand: (env: Record<string, string | undefined>) => Spec;
    };

  it("starts the engine through its own loader, on 127.0.0.1 only, in the foreground", async () => {
    const { engineCommand } = await load();
    const spec = engineCommand({ PITIKA_ENGINE_PORT: "4822" }, "ld-musl-aarch64.so.1");
    expect(spec.command).toBe("/opt/engine/sys/ld-musl-aarch64.so.1");
    expect(spec.args.slice(0, 3)).toEqual([
      "--library-path",
      "/opt/guacamole/lib:/opt/engine/sys",
      "/opt/guacamole/sbin/guacd",
    ]);
    const args = spec.args.join(" ");
    expect(args).toContain("-b 127.0.0.1");
    expect(args).toContain("-l 4822");
    expect(args).toContain("-f");
    expect(args).toContain("-L info");
  });

  it("gives the engine none of the server's settings and rejects bad log levels", async () => {
    const { engineCommand } = await load();
    const spec = engineCommand(
      { PITIKA_ENGINE_LOG_LEVEL: "loud; rm -rf /", PITIKA_ALLOWED_ORIGINS: "x" },
      "ld-musl-x86_64.so.1",
    );
    expect(spec.args.at(-1)).toBe("info");
    expect(Object.keys(spec.env).some((key) => key.startsWith("PITIKA_"))).toBe(false);
  });

  it("gives the engine a writable home under /tmp, whatever HOME the container has", async () => {
    const { engineCommand } = await load();
    const spec = engineCommand({ HOME: "/home/node" }, "ld-musl-x86_64.so.1");
    expect(spec.env.HOME).toBe("/tmp/engine-home");
    const supervisor = read("deploy/image/supervisor.mjs");
    expect(supervisor).toMatch(/mkdirSync\(ENGINE_HOME, \{ recursive: true, mode: 0o700 \}\)/);
    expect(read("Dockerfile")).toMatch(/^\s+HOME=\/tmp \\$/m);
  });

  it("starts the server from /app and backs off restarts up to 30 s", async () => {
    const { serverCommand, backoffMs } = await load();
    const spec = serverCommand({ PITIKA_TLS: "on" });
    expect(spec.args).toEqual(["/app/dist/index.js"]);
    expect(spec.cwd).toBe("/app");
    expect(spec.env.PITIKA_TLS).toBe("on");
    expect([1, 2, 3, 4, 10].map(backoffMs)).toEqual([1000, 2000, 4000, 8000, 30000]);
  });

  it("forwards SIGTERM/SIGINT, and the health check covers both processes", () => {
    const supervisor = read("deploy/image/supervisor.mjs");
    expect(supervisor).toContain('process.on("SIGTERM"');
    expect(supervisor).toContain('process.on("SIGINT"');
    const health = read("deploy/image/healthcheck.mjs");
    expect(health).toContain("/api/v1/health");
    expect(health).toContain("PITIKA_ENGINE_PORT");
    for (const file of ["deploy/image/supervisor.mjs", "deploy/image/healthcheck.mjs"]) {
      const result = spawnSync(process.execPath, ["--check", fileURLToPath(new URL(file, root))], {
        encoding: "utf8",
      });
      expect(result.status, result.stderr).toBe(0);
    }
  });
});

describe("deploy/.env.example", () => {
  const example = read("deploy/.env.example");

  it("documents the compose settings with localhost-only defaults", () => {
    for (const key of [
      "PITIKA_BIND_ADDRESS=127.0.0.1",
      "PITIKA_HTTPS_PORT=8443",
      "PITIKA_TLS_SAN=",
      "PITIKA_ALLOWED_ORIGINS=",
      "PITIKA_ARCHIVE_DIR=./archive",
    ]) {
      expect(example.split("\n")).toContain(key);
    }
    expect(example).toMatch(/^# PITIKA_BIND_ADDRESS=0\.0\.0\.0$/m);
    expect(example).toMatch(/^# PITIKA_TLS_SAN=192\.168\.1\.129$/m);
  });

  it("covers every ${VAR} the compose file interpolates", () => {
    const vars = new Set(
      [...read("deploy/docker-compose.yml").matchAll(/\$\{([A-Z0-9_]+)/g)].map((m) => m[1]),
    );
    for (const name of vars) expect(example).toContain(`${name ?? ""}=`);
  });
});

describe("deploy/scripts", () => {
  for (const script of ["import-dev-data.sh", "backup.sh", "restore.sh"]) {
    it(`${script} is valid strict bash and targets the single service`, () => {
      const path = fileURLToPath(new URL(`deploy/scripts/${script}`, root));
      const result = spawnSync("bash", ["-n", path], { encoding: "utf8" });
      expect(result.status, result.stderr).toBe(0);
      const text = read(`deploy/scripts/${script}`);
      expect(text.startsWith("#!/usr/bin/env bash")).toBe(true);
      expect(text).toContain("set -euo pipefail");
      expect(text).toContain("_pitika-data");
      expect(text).not.toMatch(/(stop|start|build|running) server\b/);
      expect(text).not.toContain("pitikaconsole/server:");
    });
  }

  it("uses the Compose project's volume names", () => {
    expect(read("deploy/scripts/import-dev-data.sh")).toContain('PROJECT="pitikaconsole"');
  });
});

describe(".gitignore", () => {
  const gitignore = read(".gitignore");

  it("keeps secrets, databases, vault data and recordings out of Git", () => {
    for (const pattern of [
      ".env",
      "*.db",
      "*.sqlite",
      "/vault/",
      "/recordings/",
      "/data/",
      "/apps/server/data/",
      "node_modules/",
    ]) {
      expect(gitignore.split("\n")).toContain(pattern);
    }
    // Bare "vault/", "recordings/" or "data/" would also ignore source folders with those names.
    expect(gitignore.split("\n")).not.toContain("vault/");
    expect(gitignore.split("\n")).not.toContain("recordings/");
    expect(gitignore.split("\n")).not.toContain("data/");
  });
});
