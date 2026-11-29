import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const root = new URL("../../", import.meta.url);
const read = (path: string): string => readFileSync(new URL(path, root), "utf8");

interface Service {
  image?: string;
  ports?: string[];
  networks?: string[];
  environment?: Record<string, string>;
  build?: { dockerfile?: string };
  read_only?: boolean;
  volumes?: string[];
  tmpfs?: string[];
  cap_drop?: string[];
  cap_add?: string[];
  user?: string;
  network_mode?: string;
  entrypoint?: string[];
  command?: string[];
  restart?: string;
  depends_on?: Record<string, { condition: string }>;
  extra_hosts?: string[];
}

const compose = parse(read("deploy/docker-compose.yml")) as {
  services: Record<string, Service>;
  networks: Record<string, unknown>;
  volumes?: Record<string, unknown>;
};

const services = compose.services;
const service = (name: string): Service => {
  const found = services[name];
  if (found === undefined) throw new Error(`missing service ${name}`);
  return found;
};

describe("deploy/docker-compose.yml", () => {
  it("defines exactly init, server, guacd and caddy", () => {
    expect(Object.keys(services).sort()).toEqual(["caddy", "guacd", "init", "server"]);
  });

  it("never publishes guacd, the server or the init helper", () => {
    expect(service("guacd").ports).toBeUndefined();
    expect(service("server").ports).toBeUndefined();
    expect(service("init").ports).toBeUndefined();
  });

  it("keeps guacd on the backend network only", () => {
    expect(service("guacd").networks).toEqual(["backend"]);
    expect(service("caddy").networks).toEqual(["edge"]);
  });

  it("publishes Caddy on loopback by default", () => {
    const ports = service("caddy").ports ?? [];
    expect(ports).toHaveLength(1);
    expect(ports[0]).toMatch(/^\$\{PITIKA_BIND_ADDRESS:-127\.0\.0\.1\}:/);
  });

  it("pins every image to an explicit version tag", () => {
    for (const name of ["guacd", "caddy"]) {
      const image = service(name).image ?? "";
      expect(image).toMatch(/:\d+\.\d+\.\d+(-[a-z0-9]+)?$/);
      expect(image).not.toMatch(/:latest$/);
    }
  });

  it("builds the server from the multi-stage Dockerfile that runs as non-root", () => {
    expect(service("server").build?.dockerfile).toBe("apps/server/Dockerfile");
    const dockerfile = read("apps/server/Dockerfile");
    expect(dockerfile.match(/^FROM /gm)?.length).toBeGreaterThanOrEqual(2);
    expect(dockerfile).toMatch(/^USER node$/m);
  });

  it("keeps the SQLite data dir on a named volume next to the read-only root FS", () => {
    const server = service("server");
    expect(server.read_only).toBe(true);
    expect(server.environment?.PITIKA_DATA_DIR).toBe("/app/data");
    expect(server.volumes).toContain("pitika-data:/app/data");
    expect(Object.keys(compose.volumes ?? {})).toContain("pitika-data");
    expect(read("apps/server/Dockerfile")).toMatch(/chown node:node \/app\/data/);
  });

  it("points the server at guacd by service name and keeps RDP drives in guacd's tmpfs", () => {
    const env = service("server").environment ?? {};
    expect(env.PITIKA_GUACD_HOST).toBe("guacd");
    expect(env.PITIKA_GUACD_PORT).toBe("4822");
    expect(env.PITIKA_GUACD_DRIVE_ROOT).toBe("${PITIKA_GUACD_DRIVE_ROOT:-/tmp}");
    const guacd = service("guacd") as Service & { tmpfs?: string[] };
    expect(guacd.tmpfs?.[0]).toMatch(/^\/tmp:size=/);
  });
});

describe("deploy/docker-compose.yml: recordings, storage and hardening", () => {
  it("shares one recordings volume between guacd and the server, with matching env", () => {
    expect(Object.keys(compose.volumes ?? {})).toContain("pitika-recordings");
    expect(service("guacd").volumes).toContain("pitika-recordings:/recordings");
    expect(service("server").volumes).toContain("pitika-recordings:/app/recordings");
    const env = service("server").environment ?? {};
    expect(env.PITIKA_GUACD_RECORDING_DIR).toBe("/recordings");
    expect(env.PITIKA_RECORDING_LOCAL_DIR).toBe("/app/recordings");
  });

  it("mounts the optional archive folder for 'Folder on this server' storage", () => {
    expect(service("server").volumes).toContain("${PITIKA_ARCHIVE_DIR:-./archive}:/archive");
  });

  it("gives smbclient writable tmpfs folders owned by uid 1000 on the read-only root FS", () => {
    const tmpfs = service("server").tmpfs ?? [];
    expect(tmpfs).toContain("/tmp");
    for (const dir of [
      "/var/cache/samba",
      "/var/lib/samba",
      "/var/lib/samba/private",
      "/run/samba",
    ]) {
      expect(tmpfs).toContain(`${dir}:uid=1000,gid=1000,mode=0700`);
    }
  });

  it("drops all capabilities on the server and guacd and forbids privilege escalation", () => {
    for (const name of ["server", "guacd"]) {
      const s = service(name) as Service & { security_opt?: string[] };
      expect(s.cap_drop).toEqual(["ALL"]);
      expect(s.security_opt).toContain("no-new-privileges:true");
    }
    expect(service("server").cap_add).toBeUndefined();
  });

  it("runs a minimal one-shot init (only CHOWN/FOWNER, no network) before guacd and the server", () => {
    const init = service("init");
    expect(init.user).toBe("0:0");
    expect(init.network_mode).toBe("none");
    expect(init.read_only).toBe(true);
    expect(init.restart).toBe("no");
    expect(init.cap_drop).toEqual(["ALL"]);
    expect([...(init.cap_add ?? [])].sort()).toEqual(["CHOWN", "FOWNER"]);
    expect(init.image).toBe(service("server").image);
    expect((init as Service & { pull_policy?: string }).pull_policy).toBe("never");
    expect(init.command?.join("\n")).toMatch(/chown 1000:1000 \/recordings \/data/);
    // Compose interpolation: shell "$" must be escaped as "$$" in the YAML.
    expect(read("deploy/docker-compose.yml")).toContain("$$(stat -c %u /archive)");
    for (const name of ["server", "guacd"]) {
      expect(service(name).depends_on?.init?.condition).toBe("service_completed_successfully");
    }
  });

  it("lets device entries reach the Docker host as host.docker.internal", () => {
    expect(service("server").extra_hosts).toContain("host.docker.internal:host-gateway");
  });

  it("passes the site address and default SNI to Caddy", () => {
    const env = service("caddy").environment ?? {};
    expect(env.PITIKA_SITE_ADDRESS).toBe("${PITIKA_SITE_ADDRESS:-localhost}");
    expect(env.PITIKA_DEFAULT_SNI).toBe("${PITIKA_DEFAULT_SNI:-localhost}");
  });
});

describe("apps/server/Dockerfile", () => {
  const dockerfile = read("apps/server/Dockerfile");

  it("installs smbclient in the runtime stage and checks it at build time", () => {
    const runtime = dockerfile.slice(dockerfile.indexOf("AS runtime"));
    expect(runtime).toMatch(/apk add --no-cache samba-client/);
    expect(runtime).toMatch(/smbclient --version/);
  });

  it("prepares data, recordings and archive folders for the node user", () => {
    expect(dockerfile).toMatch(/mkdir -p \/app\/data \/app\/recordings \/archive/);
    expect(dockerfile).toMatch(/chmod 770 \/app\/recordings/);
  });

  it("never ships runtime data from the build context", () => {
    expect(dockerfile).toMatch(/rm -rf \/out\/data \/out\/recordings/);
    const dockerignore = read(".dockerignore").split("\n");
    for (const pattern of ["**/data", "**/.env", "**/*.key", "**/*.cast", "deploy/archive"]) {
      expect(dockerignore).toContain(pattern);
    }
  });
});

describe("deploy/.env.example", () => {
  const example = read("deploy/.env.example");

  it("documents every variable the compose file reads, with localhost-only defaults", () => {
    for (const key of [
      "PITIKA_BIND_ADDRESS=127.0.0.1",
      "PITIKA_HTTPS_PORT=8443",
      "PITIKA_SITE_ADDRESS=localhost",
      "PITIKA_DEFAULT_SNI=localhost",
      "PITIKA_ALLOWED_ORIGINS=",
      "PITIKA_ARCHIVE_DIR=./archive",
    ]) {
      expect(example.split("\n")).toContain(key);
    }
    expect(example).toMatch(/^# PITIKA_BIND_ADDRESS=0\.0\.0\.0$/m);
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
    it(`${script} is valid bash with strict mode`, () => {
      const path = fileURLToPath(new URL(`deploy/scripts/${script}`, root));
      const result = spawnSync("bash", ["-n", path], { encoding: "utf8" });
      expect(result.status, result.stderr).toBe(0);
      const text = read(`deploy/scripts/${script}`);
      expect(text.startsWith("#!/usr/bin/env bash")).toBe(true);
      expect(text).toContain("set -euo pipefail");
      expect(text).toContain("_pitika-data");
    });
  }

  it("uses the Compose project's volume names", () => {
    expect(compose).toHaveProperty("name");
    const name = (compose as unknown as { name: string }).name;
    expect(name).toBe("pitikaconsole");
    expect(read("deploy/scripts/import-dev-data.sh")).toContain('PROJECT="pitikaconsole"');
  });
});

describe("deploy/Caddyfile", () => {
  const caddyfile = read("deploy/Caddyfile");

  it("uses its internal CA and proxies to the server on the private network", () => {
    expect(caddyfile).toMatch(/^\s*tls internal$/m);
    expect(caddyfile).toContain("reverse_proxy server:8080");
    expect(caddyfile).toMatch(/admin off/);
  });

  it("chooses the certificate for IP-address visitors via default_sni", () => {
    expect(caddyfile).toContain("default_sni {$PITIKA_DEFAULT_SNI:localhost}");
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
      "node_modules/",
    ]) {
      expect(gitignore.split("\n")).toContain(pattern);
    }
    // Bare "vault/" or "recordings/" would also ignore the source folders with those names.
    expect(gitignore.split("\n")).not.toContain("vault/");
    expect(gitignore.split("\n")).not.toContain("recordings/");
  });
});
