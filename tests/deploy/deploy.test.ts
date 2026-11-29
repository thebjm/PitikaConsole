import { readFileSync } from "node:fs";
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
  it("defines exactly server, guacd and caddy", () => {
    expect(Object.keys(services).sort()).toEqual(["caddy", "guacd", "server"]);
  });

  it("never publishes guacd or the server", () => {
    expect(service("guacd").ports).toBeUndefined();
    expect(service("server").ports).toBeUndefined();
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

describe("deploy/Caddyfile", () => {
  const caddyfile = read("deploy/Caddyfile");

  it("uses its internal CA and proxies to the server on the private network", () => {
    expect(caddyfile).toMatch(/^\s*tls internal$/m);
    expect(caddyfile).toContain("reverse_proxy server:8080");
    expect(caddyfile).toMatch(/admin off/);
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
