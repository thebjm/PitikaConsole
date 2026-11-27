import { readFileSync } from "node:fs";

function readVersion(): string {
  // package.json sits one level above both src/ (dev, tsx) and dist/ (build).
  const raw: unknown = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  );
  if (
    typeof raw === "object" &&
    raw !== null &&
    "version" in raw &&
    typeof raw.version === "string"
  ) {
    return raw.version;
  }
  return "0.0.0";
}

export const SERVER_VERSION = readVersion();
