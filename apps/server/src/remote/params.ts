import {
  ConnectionOptionsSchemas,
  REMOTE_SIZE_LIMITS,
  isRemoteProtocol,
} from "@pitikaconsole/shared";
import type {
  Connection,
  ConnectionOptions,
  Credential,
  RemoteProtocol,
} from "@pitikaconsole/shared";
import type { SecretReader, SshInventoryView } from "../ssh/params.js";

// Builds the engine connection parameters for RDP, VNC and Telnet. Only names on the per-protocol
// allowlist below can ever reach engine, and every value comes from validated inventory options,
// the vault, or server configuration — never straight from the browser. Parameters that would let
// a user write files where they choose (typescript-path, sftp-*, printer, remote-app, gateway,
// wol-*) are deliberately absent. drive-path and recording-path/recording-name ARE allowed, but
// their values only ever come from server configuration plus a server-chosen uuid (never from the
// browser or the inventory), and recording is only requested when an admin turned it on.

/** A problem with the saved connection itself; reported to the user as-is (no secrets in it). */
export class RemoteConfigError extends Error {
  override readonly name = "RemoteConfigError";
}

export const REMOTE_ALLOWED_PARAMS: Record<RemoteProtocol, ReadonlySet<string>> = {
  rdp: new Set([
    "hostname",
    "port",
    "username",
    "password",
    "domain",
    "security",
    "ignore-cert",
    "width",
    "height",
    "dpi",
    "color-depth",
    "resize-method",
    "disable-copy",
    "disable-paste",
    "enable-drive",
    "drive-name",
    "drive-path",
    "create-drive-path",
    "server-layout",
    "disable-audio",
    "console",
    "cert-tofu",
    "normalize-clipboard",
    "disable-gfx",
    "disable-glyph-caching",
    "disable-bitmap-caching",
    "disable-offscreen-caching",
    "enable-wallpaper",
    "enable-theming",
    "enable-font-smoothing",
    "enable-full-window-drag",
    "enable-desktop-composition",
    "enable-menu-animations",
    "client-name",
    "timezone",
    "recording-path",
    "recording-name",
    "create-recording-path",
  ]),
  vnc: new Set([
    "hostname",
    "port",
    "username",
    "password",
    "color-depth",
    "read-only",
    "cursor",
    "clipboard-encoding",
    "disable-copy",
    "disable-paste",
    "recording-path",
    "recording-name",
    "create-recording-path",
  ]),
  telnet: new Set([
    "hostname",
    "port",
    "username",
    "password",
    "username-regex",
    "password-regex",
    "terminal-type",
    "font-size",
    "color-scheme",
    "scrollback",
    "disable-copy",
    "disable-paste",
    "recording-path",
    "recording-name",
    "create-recording-path",
  ]),
};

/** What the session needs to connect, before the secret is attached. */
export interface RemotePlanRef {
  protocol: RemoteProtocol;
  host: string;
  port: number;
  deviceId: string;
  credentialId: string | null;
  username: string | null;
  /** RDP domain from the sign-in (AD down-level); overrides the connection's domain option. */
  domain: string | null;
  label: string;
  options: ConnectionOptions<RemoteProtocol>;
  clipboard: boolean;
  /** RDP drive redirection requested (needs a drive root configured on the server). */
  drive: boolean;
}

/** Browser-reported display facts, already range-checked by the tunnel route. */
export interface RemoteClientInfo {
  width: number;
  height: number;
  dpi: number;
  timezone: string | null;
}

/** IANA zone names such as "Asia/Kolkata", "America/Argentina/Buenos_Aires", "UTC", "Etc/GMT+5". */
const TIMEZONE_PATTERN = /^[A-Za-z][A-Za-z0-9_+-]{0,31}(?:\/[A-Za-z0-9_+-]{1,32}){0,2}$/;

export function sanitizeTimezone(value: string | undefined | null): string | null {
  if (value === undefined || value === null || value === "") return null;
  return TIMEZONE_PATTERN.test(value) ? value : null;
}

export function clampSize(width: number, height: number, dpi: number): RemoteClientInfo {
  const clamp = (value: number, min: number, max: number) =>
    Math.min(max, Math.max(min, Math.round(Number.isFinite(value) ? value : min)));
  return {
    width: clamp(width, REMOTE_SIZE_LIMITS.minWidth, REMOTE_SIZE_LIMITS.maxWidth),
    height: clamp(height, REMOTE_SIZE_LIMITS.minHeight, REMOTE_SIZE_LIMITS.maxHeight),
    dpi: clamp(dpi, REMOTE_SIZE_LIMITS.minDpi, REMOTE_SIZE_LIMITS.maxDpi),
    timezone: null,
  };
}

/** Session ids are UUIDs; anything else is refused before it becomes part of a path. */
const SESSION_DIR_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The per-session RDP drive folder inside engine's filesystem: `<root>/pitika-<sessionId>`. engine
 * creates only the last path component (mode 0700), so the root must already exist there. The root is
 * server configuration (an absolute, normalised POSIX path); the browser never chooses it.
 */
export function sessionDrivePath(root: string, sessionId: string): string {
  if (!root.startsWith("/") || root.split("/").some((part) => part === ".." || part === ".")) {
    throw new RemoteConfigError("The engine drive root must be an absolute path.");
  }
  if (!SESSION_DIR_PATTERN.test(sessionId)) {
    throw new RemoteConfigError("Invalid session id for a drive folder.");
  }
  const trimmed = root.replace(/\/+$/, "");
  return `${trimmed}/pitika-${sessionId}`;
}

function hopLabel(name: string, host: string, port: number): string {
  const address = host.includes(":") ? `[${host}]:${String(port)}` : `${host}:${String(port)}`;
  return `${name} (${address})`;
}

function credentialFor(
  view: SshInventoryView,
  connection: Connection,
  protocol: RemoteProtocol,
): Credential | null {
  const id = connection.credentialId;
  if (id === null) return null;
  let credential: Credential;
  try {
    credential = view.getCredential(id);
  } catch {
    throw new RemoteConfigError("This connection uses a credential that no longer exists.");
  }
  if (credential.secretType !== "password") {
    throw new RemoteConfigError(
      `This connection uses a ${credential.secretType} credential. ${protocol.toUpperCase()} ` +
        "needs a password credential (or none, to type it on the remote login screen).",
    );
  }
  return credential;
}

/**
 * Validate a saved RDP/VNC/Telnet connection without touching secrets. Called when a session is
 * requested so mistakes surface before any network traffic.
 */
export function resolveRemotePlan(
  view: SshInventoryView,
  connection: Connection,
  driveAvailable: boolean,
): RemotePlanRef {
  const protocol = connection.protocol;
  if (!isRemoteProtocol(protocol)) {
    throw new RemoteConfigError(`This is a ${protocol} connection, which engine does not carry.`);
  }
  const parsed = ConnectionOptionsSchemas[protocol].safeParse(connection.options);
  if (!parsed.success) {
    throw new RemoteConfigError(
      `The connection's ${protocol.toUpperCase()} options are invalid. Edit and save it again.`,
    );
  }
  const options = parsed.data;
  const device = view.getDevice(connection.deviceId);
  const credential = credentialFor(view, connection, protocol);
  const username = credential?.username?.trim() ?? "";
  const drive = protocol === "rdp" && (options as ConnectionOptions<"rdp">).driveRedirection;
  if (drive && !driveAvailable) {
    throw new RemoteConfigError(
      "Drive redirection is on, but the server has no drive folder configured " +
        "(PITIKA_ENGINE_DRIVE_ROOT is empty). Turn the option off or set the folder.",
    );
  }
  return {
    protocol,
    host: device.host,
    port: connection.port,
    deviceId: device.id,
    credentialId: credential?.id ?? null,
    username: username === "" ? null : username,
    domain: credential === null ? null : (view.credentialDomain?.(credential.id) ?? null),
    label: hopLabel(device.name, device.host, connection.port),
    options,
    clipboard: options.clipboard,
    drive,
  };
}

/** Decrypt the credential just before connecting. Throws VaultLockedError while locked. */
export function passwordFor(plan: RemotePlanRef, readSecret: SecretReader): string | null {
  if (plan.credentialId === null) return null;
  return readSecret(plan.credentialId).secret;
}

export interface RemoteBuildContext {
  client: RemoteClientInfo;
  password: string | null;
  /** engine-side folder for this session's drive (null when drive redirection is off). */
  drivePath: string | null;
  /**
   * Session recording: engine writes `<path>/<name>` (paths as engine sees them). Keystrokes are
   * not recorded (recording-include-keys stays unset), only what the screen shows.
   */
  recording?: { path: string; name: string } | null;
}

/**
 * The full parameter map for `connect`. Throws if a builder bug ever produced a name outside the
 * allowlist, so a mistake fails closed instead of reaching engine.
 */
export function buildRemoteParams(
  plan: RemotePlanRef,
  context: RemoteBuildContext,
): Map<string, string> {
  const params = new Map<string, string>();
  const set = (name: string, value: string | number | boolean | null | undefined): void => {
    if (value === null || value === undefined || value === "" || value === false) return;
    params.set(name, value === true ? "true" : String(value));
  };
  set("hostname", plan.host);
  set("port", plan.port);
  set("username", plan.username);
  set("password", context.password);
  set("disable-copy", !plan.clipboard);
  set("disable-paste", !plan.clipboard);

  switch (plan.protocol) {
    case "rdp": {
      const options = plan.options as ConnectionOptions<"rdp">;
      const fixed = options.width !== undefined && options.height !== undefined;
      set("domain", plan.domain ?? options.domain?.trim());
      set("security", options.security);
      set("ignore-cert", options.ignoreCert);
      set("width", fixed ? options.width : context.client.width);
      set("height", fixed ? options.height : context.client.height);
      set("dpi", context.client.dpi);
      set("color-depth", options.colorDepth);
      // Follow the tab size (live by default), unless a fixed size or "none" was chosen.
      const resize = options.resizeMethod ?? "display-update";
      set("resize-method", fixed || resize === "none" ? null : resize);
      set("server-layout", options.keyboardLayout);
      set("disable-audio", !options.audio);
      set("console", options.console);
      // Extra switches; each is only sent when turned on, so older connections send nothing new.
      set("cert-tofu", options.certTofu);
      set("normalize-clipboard", options.normalizeClipboard);
      set("disable-gfx", options.disableGfx);
      set("disable-glyph-caching", options.disableGlyphCaching);
      set("disable-bitmap-caching", options.disableBitmapCaching);
      set("disable-offscreen-caching", options.disableOffscreenCaching);
      set("enable-wallpaper", options.enableWallpaper);
      set("enable-theming", options.enableTheming);
      set("enable-font-smoothing", options.enableFontSmoothing);
      set("enable-full-window-drag", options.enableFullWindowDrag);
      set("enable-desktop-composition", options.enableDesktopComposition);
      set("enable-menu-animations", options.enableMenuAnimations);
      set("client-name", "PitikaConsole");
      set("timezone", context.client.timezone);
      if (plan.drive) {
        if (context.drivePath === null) {
          throw new RemoteConfigError("Drive redirection needs a server drive folder.");
        }
        set("enable-drive", true);
        set("drive-name", "PitikaConsole");
        set("drive-path", context.drivePath);
        set("create-drive-path", true);
      }
      break;
    }
    case "vnc": {
      const options = plan.options as ConnectionOptions<"vnc">;
      set("color-depth", options.colorDepth);
      set("read-only", options.readOnly);
      set("cursor", options.cursor === "remote" ? "remote" : null);
      set("clipboard-encoding", options.clipboardEncoding);
      break;
    }
    case "telnet": {
      const options = plan.options as ConnectionOptions<"telnet">;
      set("username-regex", options.usernameRegex);
      set("password-regex", options.passwordRegex);
      set("terminal-type", options.terminalType);
      set("font-size", options.fontSize);
      set("color-scheme", options.colorScheme);
      set("scrollback", options.scrollback);
      break;
    }
  }

  if (context.recording) {
    set("recording-path", context.recording.path);
    set("recording-name", context.recording.name);
    set("create-recording-path", true);
  }

  const allowed = REMOTE_ALLOWED_PARAMS[plan.protocol];
  for (const name of params.keys()) {
    if (!allowed.has(name)) throw new RemoteConfigError(`Parameter not allowed: ${name}`);
  }
  return params;
}

/**
 * Values for `connect`, in the order engine listed them in `args`. The first `args` element is the
 * protocol version (echoed back); names engine asks for that we do not set are sent empty, so engine
 * applies its own defaults.
 */
export function connectValues(argNames: readonly string[], params: Map<string, string>): string[] {
  return argNames.map((name, index) => {
    if (index === 0 && name.startsWith("VERSION_")) return name;
    return params.get(name) ?? "";
  });
}

/** Parameters engine did not ask for (version mismatch); reported in logs, never secrets. */
export function unknownParams(argNames: readonly string[], params: Map<string, string>): string[] {
  const asked = new Set(argNames);
  return [...params.keys()].filter((name) => !asked.has(name));
}
