import { rmSync } from "node:fs";
import { join } from "node:path";

/**
 * Remove a finished session's RDP drive folder when the server can see engine's drive root through
 * a shared volume. `drivePath` is the engine-side path the server built itself
 * (`<root>/pitika-<uuid>`); anything that does not have exactly that shape is ignored, so this can
 * never delete outside the drive folder.
 */
export function cleanupDriveFolder(engineRoot: string, localDir: string, drivePath: string): void {
  const prefix = `${engineRoot.replace(/\/+$/, "")}/`;
  if (!drivePath.startsWith(prefix)) return;
  const name = drivePath.slice(prefix.length);
  if (!/^pitika-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(name)) return;
  rmSync(join(localDir, name), { recursive: true, force: true });
}
