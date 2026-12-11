import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ENGINE_PROTOCOL_VERSION } from "@pitikaconsole/shared";

/** Where the Docker image installs the engine. */
export const IMAGE_ENGINE_PATH = "/opt/pitika-engine/pitika-engine";

const exe = process.platform === "win32" ? ".exe" : "";

/**
 * Candidate paths, first match wins: PITIKA_PITIKAENGINE_PATH, the image location, then a
 * development build in the repository's engine/target folder (release before debug).
 */
export function engineCandidates(configured: string | undefined, here = moduleDir()): string[] {
  if (configured !== undefined && configured !== "") return [resolve(configured)];
  const repo = resolve(here, "../../../..");
  return [
    IMAGE_ENGINE_PATH,
    join(repo, "engine", "target", "release", `pitika-engine${exe}`),
    join(repo, "engine", "target", "debug", `pitika-engine${exe}`),
  ];
}

function moduleDir(): string {
  return dirname(fileURLToPath(import.meta.url));
}

export function findEngine(configured: string | undefined): string | null {
  return engineCandidates(configured).find((path) => existsSync(path)) ?? null;
}

export interface EngineCapabilities {
  version: string;
  protocolVersion: number;
  protocols: string[];
  rdpBackend: string | null;
}

/** Runs `pitika-engine --capabilities`; rejects with a readable message when that fails. */
export function probeEngine(path: string, timeoutMs = 5000): Promise<EngineCapabilities> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      path,
      ["--capabilities"],
      {
        timeout: timeoutMs,
        maxBuffer: 64 * 1024,
        windowsHide: true,
        env: { PATH: process.env.PATH ?? "" },
      },
      (error, stdout) => {
        if (error !== null) {
          reject(
            new Error(`PitikaEngine at ${path} did not start: ${error.message.slice(0, 200)}`),
          );
          return;
        }
        try {
          const parsed = JSON.parse(stdout) as Record<string, unknown>;
          const protocols = Array.isArray(parsed.protocols)
            ? parsed.protocols.filter((p): p is string => typeof p === "string")
            : [];
          const caps: EngineCapabilities = {
            version: typeof parsed.version === "string" ? parsed.version : "unknown",
            protocolVersion: typeof parsed.protocol === "number" ? parsed.protocol : 0,
            protocols,
            rdpBackend: typeof parsed.rdpBackend === "string" ? parsed.rdpBackend : null,
          };
          if (caps.protocolVersion !== ENGINE_PROTOCOL_VERSION) {
            reject(
              new Error(
                `PitikaEngine ${caps.version} speaks protocol ${String(caps.protocolVersion)}; this server needs ${String(ENGINE_PROTOCOL_VERSION)}.`,
              ),
            );
            return;
          }
          resolvePromise(caps);
        } catch {
          reject(new Error(`PitikaEngine at ${path} gave an unreadable --capabilities answer.`));
        }
      },
    );
  });
}
