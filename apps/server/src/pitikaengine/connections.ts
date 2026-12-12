import {
  ConnectionOptionsSchemas,
  ENGINE_DISPLAY_OPS,
  ENGINE_OP,
  PITIKA_ENGINE_PROTOCOLS,
  usesPitikaEngine,
} from "@pitikaconsole/shared";
import type { Connection, TunnelSession } from "@pitikaconsole/shared";
import { HttpError, badRequest } from "../lib/errors.js";
import { nowIso, uuidv7 } from "../lib/ids.js";
import type { AuditEvent } from "../audit/audit-log.js";
import type {
  PitikaRecorder,
  RecordedProtocol,
  RecordingService,
  SshRecorder,
} from "../recordings/service.js";
import { RemoteConfigError, passwordFor, resolveRemotePlan } from "../remote/params.js";
import type { RemotePlanRef } from "../remote/params.js";
import { EPHEMERAL_PREFIX } from "../signin/memory.js";
import type { SecretReader, SshInventoryView } from "../ssh/params.js";
import type { SessionActor } from "../ssh/session-manager.js";
import { runInVaultSession } from "../vault/scope.js";
import { VaultLockedError } from "../vault/vault.js";
import { EngineDrive } from "./drive.js";
import type { EngineClientInfo, EngineSessionSpec } from "./session-manager.js";

/** What opening a saved connection through PitikaEngine needs from the rest of the server. */
export interface EngineConnectionDeps {
  inventory: SshInventoryView;
  readSecret: SecretReader;
  isVaultLocked: () => boolean;
  /** Frees a one-time "ask every time" credential once its session is over. */
  releaseCredential?: (credentialId: string) => void;
  recordings?: Pick<RecordingService, "wants" | "startSsh" | "startPitika">;
  /**
   * E4: the RDP shared drive. `root` is a writable folder on this server (the engine runs here
   * too); absent = drives off, and connections asking for one are refused.
   */
  drive?: { root: string; maxUploadBytes: number; maxDownloadBytes: number };
  /** For file transfer entries (file.upload / file.download). */
  audit?: (event: AuditEvent) => void;
  connectTimeoutMs: number;
  now?: () => number;
}

const VAULT_LOCKED_MESSAGE =
  "The vault is locked. Unlock it with your own master password before sessions can use saved credentials.";

/** Whether this saved connection should be opened by PitikaEngine instead of the Classic engine. */
export function routesToPitikaEngine(connection: Connection): boolean {
  return usesPitikaEngine(connection.protocol, connection.options);
}

/**
 * Builds the session spec for a saved connection whose Engine is PitikaEngine. The credential is
 * read from the vault only when the browser attaches (inside `buildStart`), goes to the engine
 * over stdin, and is never sent to the browser.
 */
export function connectionSessionSpec(
  deps: EngineConnectionDeps,
  actor: SessionActor,
  connectionId: string,
  credentialOverride: string | null,
): EngineSessionSpec {
  const now = deps.now ?? Date.now;
  const saved = deps.inventory.getConnection(connectionId);
  const connection =
    credentialOverride === null ? saved : { ...saved, credentialId: credentialOverride };
  if (!(PITIKA_ENGINE_PROTOCOLS as readonly string[]).includes(connection.protocol)) {
    throw badRequest(
      `PitikaEngine cannot open ${connection.protocol.toUpperCase()} connections yet. Set the connection's Engine to Classic.`,
      "engine_unsupported",
    );
  }
  let plan: RemotePlanRef;
  try {
    plan = resolveRemotePlan(deps.inventory, connection, deps.drive !== undefined);
  } catch (error) {
    if (error instanceof RemoteConfigError) throw badRequest(error.message, "config_invalid");
    throw error;
  }
  const credentialId = plan.credentialId;
  if (
    credentialId !== null &&
    !credentialId.startsWith(EPHEMERAL_PREFIX) &&
    runInVaultSession(actor.authSessionId, () => deps.isVaultLocked())
  ) {
    throw new HttpError(423, "vault_locked", VAULT_LOCKED_MESSAGE);
  }
  const device = deps.inventory.getDevice(connection.deviceId);
  if (plan.protocol === "vnc") {
    return vncSessionSpec(deps, actor, connection, saved.signIn, plan, device, credentialId);
  }
  if (plan.protocol === "rdp") {
    return rdpSessionSpec(deps, actor, connection, saved.signIn, plan, device, credentialId);
  }
  const options = ConnectionOptionsSchemas.telnet.parse(plan.options);
  const info: TunnelSession = {
    id: uuidv7(now()),
    protocol: plan.protocol,
    connectionId: connection.id,
    deviceId: device.id,
    deviceName: device.name,
    host: device.host,
    port: connection.port,
    userId: actor.userId,
    username: actor.username,
    state: "pending",
    createdAt: nowIso(now()),
    readyAt: null,
    jumpHost: null,
    sftpOpen: false,
    recording: deps.recordings?.wants(plan.protocol, connection.options, "asciicast") ?? false,
    engine: "pitika",
  };
  const detail: Record<string, unknown> = {
    host: plan.host,
    port: plan.port,
    remoteUser: plan.username,
    signIn: saved.signIn,
  };
  let recorder: SshRecorder | null = null;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    if (credentialId?.startsWith(EPHEMERAL_PREFIX) === true) deps.releaseCredential?.(credentialId);
  };

  return {
    protocol: plan.protocol,
    info,
    clipboard: plan.clipboard,
    audit: { deviceId: device.id, target: `connection:${connection.id}`, detail },
    buildStart: (client: EngineClientInfo) => {
      let password: string | null;
      try {
        password = runInVaultSession(actor.authSessionId, () => passwordFor(plan, deps.readSecret));
      } catch (error) {
        if (error instanceof VaultLockedError) {
          throw new HttpError(423, "vault_locked", VAULT_LOCKED_MESSAGE);
        }
        throw error;
      }
      return {
        protocol: plan.protocol,
        host: plan.host,
        port: plan.port,
        username: plan.username,
        password,
        cols: client.cols,
        rows: client.rows,
        connectTimeoutMs: deps.connectTimeoutMs,
        options: {
          terminalType: options.terminalType,
          ...(options.usernameRegex !== undefined ? { usernameRegex: options.usernameRegex } : {}),
          ...(options.passwordRegex !== undefined ? { passwordRegex: options.passwordRegex } : {}),
        },
      };
    },
    onReady: (client: EngineClientInfo) => {
      if (info.recording !== true) return;
      recorder =
        deps.recordings?.startSsh(
          {
            sessionId: info.id,
            protocol: plan.protocol,
            userId: actor.userId,
            username: actor.username,
            deviceId: device.id,
            deviceName: device.name,
            connectionId: connection.id,
            host: device.host,
          },
          { cols: client.cols, rows: client.rows, term: options.terminalType },
        ) ?? null;
      // Could not create the file: say so rather than show a REC badge.
      info.recording = recorder !== null;
      if (recorder !== null) detail.recording = recorder.id;
    },
    // Records what the terminal shows, never keystrokes (like SSH recordings).
    onOutput: (message: Buffer) => {
      if (recorder !== null && message[0] === ENGINE_OP.termOutput) {
        recorder.output(message.subarray(1));
      }
    },
    onInput: (message: Buffer) => {
      if (recorder !== null && message[0] === ENGINE_OP.termResize && message.length >= 5) {
        recorder.resize(message.readUInt16BE(1), message.readUInt16BE(3));
      }
    },
    onClose: () => {
      recorder?.close();
      recorder = null;
      release();
    },
  };
}

type InventoryDevice = ReturnType<SshInventoryView["getDevice"]>;

/**
 * Screen recording for a PitikaEngine display session (VNC/RDP, E4): every display message that
 * goes to the browser is written to a PitikaEngine recording; keyboard, mouse, clipboard and sound
 * are not. Started when the engine reports READY (the last SIZE seen before that is written first).
 */
function screenRecorder(
  deps: EngineConnectionDeps,
  actor: SessionActor,
  info: TunnelSession,
  device: InventoryDevice,
  connection: Connection,
  detail: Record<string, unknown>,
): {
  onReady: (client: EngineClientInfo) => void;
  onOutput: (message: Buffer) => void;
  close: () => void;
} {
  let recorder: PitikaRecorder | null = null;
  let lastSize: Buffer | null = null;
  return {
    onReady: (client: EngineClientInfo) => {
      if (info.recording !== true) return;
      recorder =
        deps.recordings?.startPitika(
          {
            sessionId: info.id,
            protocol: info.protocol as RecordedProtocol,
            userId: actor.userId,
            username: actor.username,
            deviceId: device.id,
            deviceName: device.name,
            connectionId: connection.id,
            host: device.host,
          },
          lastSize === null
            ? { width: client.width, height: client.height }
            : { width: lastSize.readUInt16BE(1), height: lastSize.readUInt16BE(3) },
        ) ?? null;
      // Could not create the file: say so rather than show a REC badge.
      info.recording = recorder !== null;
      if (recorder !== null) {
        detail.recording = recorder.id;
        if (lastSize !== null) recorder.message(lastSize);
      }
    },
    onOutput: (message: Buffer) => {
      const opcode = message[0] ?? 0;
      if (!ENGINE_DISPLAY_OPS.has(opcode)) return;
      if (opcode === ENGINE_OP.size && message.length === 5) lastSize = Buffer.from(message);
      recorder?.message(message);
    },
    close: () => {
      recorder?.close();
      recorder = null;
    },
  };
}

/**
 * VNC (E2): a display session. START carries the browser's viewport and the VNC options; the
 * password stays server-side like Telnet's. Since E4 the session can be recorded (PitikaEngine
 * screen recording).
 */
function vncSessionSpec(
  deps: EngineConnectionDeps,
  actor: SessionActor,
  connection: Connection,
  signIn: Connection["signIn"],
  plan: RemotePlanRef,
  device: InventoryDevice,
  credentialId: string | null,
): EngineSessionSpec {
  const now = deps.now ?? Date.now;
  const options = ConnectionOptionsSchemas.vnc.parse(plan.options);
  const info: TunnelSession = {
    id: uuidv7(now()),
    protocol: plan.protocol,
    connectionId: connection.id,
    deviceId: device.id,
    deviceName: device.name,
    host: device.host,
    port: connection.port,
    userId: actor.userId,
    username: actor.username,
    state: "pending",
    createdAt: nowIso(now()),
    readyAt: null,
    jumpHost: null,
    sftpOpen: false,
    recording: deps.recordings?.wants("vnc", connection.options, "pitika") ?? false,
    engine: "pitika",
  };
  const detail: Record<string, unknown> = {
    host: plan.host,
    port: plan.port,
    remoteUser: plan.username,
    signIn,
    ...(options.readOnly ? { viewOnly: true } : {}),
  };
  const screen = screenRecorder(deps, actor, info, device, connection, detail);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    if (credentialId?.startsWith(EPHEMERAL_PREFIX) === true) deps.releaseCredential?.(credentialId);
  };
  return {
    protocol: plan.protocol,
    info,
    clipboard: plan.clipboard && options.clipboard,
    viewOnly: options.readOnly,
    audit: { deviceId: device.id, target: `connection:${connection.id}`, detail },
    buildStart: (client: EngineClientInfo) => {
      let password: string | null;
      try {
        password = runInVaultSession(actor.authSessionId, () => passwordFor(plan, deps.readSecret));
      } catch (error) {
        if (error instanceof VaultLockedError) {
          throw new HttpError(423, "vault_locked", VAULT_LOCKED_MESSAGE);
        }
        throw error;
      }
      return {
        protocol: plan.protocol,
        host: plan.host,
        port: plan.port,
        username: plan.username,
        password,
        width: client.width,
        height: client.height,
        dpi: client.dpi,
        connectTimeoutMs: deps.connectTimeoutMs,
        options: {
          colorDepth: options.colorDepth,
          readOnly: options.readOnly,
          cursor: options.cursor,
          ...(options.clipboardEncoding !== undefined
            ? { clipboardEncoding: options.clipboardEncoding }
            : {}),
          ...(options.jpegQuality !== undefined ? { jpegQuality: options.jpegQuality } : {}),
          ...(options.remoteResize === true ? { remoteResize: true } : {}),
        },
      };
    },
    onReady: screen.onReady,
    onOutput: screen.onOutput,
    onClose: () => {
      screen.close();
      release();
    },
  };
}

/**
 * What an RDP connection asks for that PitikaEngine leaves out for now (the session still opens);
 * shown to the user as a notice on the tab. Exported for tests.
 */
export function rdpNotice(): string | undefined {
  // Nothing an RDP connection can ask for is left out any more: the console (admin) session came
  // last (2026-12-12). Kept so a future option PitikaEngine can't do yet shows up here again.
  const missing: string[] = [];
  if (missing.length === 0) return undefined;
  return `Not yet on PitikaEngine: ${missing.join(", ")}. Set the connection's Engine to Classic if you need it.`;
}

/**
 * RDP (E3): a display session through the IronRDP backend. Sign-in modes are resolved before this
 * (Shared, AD pass-through, My credentials, typed), so the credential here is the one the Classic
 * engine would get; it goes to the engine over stdin and never to the browser. Since E4 the
 * session can be recorded (PitikaEngine screen recording), share a drive and play sound.
 */
function rdpSessionSpec(
  deps: EngineConnectionDeps,
  actor: SessionActor,
  connection: Connection,
  signIn: Connection["signIn"],
  plan: RemotePlanRef,
  device: InventoryDevice,
  credentialId: string | null,
): EngineSessionSpec {
  const now = deps.now ?? Date.now;
  const options = ConnectionOptionsSchemas.rdp.parse(plan.options);
  if (options.security === "rdp") {
    throw badRequest(
      "Security mode “RDP” (old Standard RDP Security) is not available on PitikaEngine. Choose Any, NLA or TLS on the connection, or set its Engine to Classic.",
      "security_unsupported",
    );
  }
  const fixed = options.width !== undefined && options.height !== undefined;
  const resize = !fixed && (options.resizeMethod ?? "display-update") !== "none";
  const info: TunnelSession = {
    id: uuidv7(now()),
    protocol: plan.protocol,
    connectionId: connection.id,
    deviceId: device.id,
    deviceName: device.name,
    host: device.host,
    port: connection.port,
    userId: actor.userId,
    username: actor.username,
    state: "pending",
    createdAt: nowIso(now()),
    readyAt: null,
    jumpHost: null,
    sftpOpen: false,
    recording: deps.recordings?.wants("rdp", connection.options, "pitika") ?? false,
    engine: "pitika",
  };
  const detail: Record<string, unknown> = {
    host: plan.host,
    port: plan.port,
    remoteUser: plan.username,
    signIn,
  };
  const screen = screenRecorder(deps, actor, info, device, connection, detail);
  // The shared drive (same behaviour as the Classic engine): a fresh folder for this session.
  let drive: EngineDrive | null = null;
  const driveConfig = deps.drive;
  if (plan.drive && driveConfig !== undefined) {
    drive = new EngineDrive({
      root: driveConfig.root,
      sessionId: info.id,
      maxUploadBytes: driveConfig.maxUploadBytes,
      maxDownloadBytes: driveConfig.maxDownloadBytes,
      audit: (action, file, result, reason) => {
        deps.audit?.({
          action,
          result,
          userId: actor.userId,
          username: actor.username,
          clientIp: actor.clientIp,
          deviceId: device.id,
          protocol: "rdp",
          target: `session:${info.id}`,
          detail: {
            name: file.name,
            bytes: file.bytes,
            engine: "pitika",
            ...(reason !== undefined ? { reason } : {}),
          },
        });
      },
    });
    detail.drive = true;
  }
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    if (credentialId?.startsWith(EPHEMERAL_PREFIX) === true) deps.releaseCredential?.(credentialId);
  };
  const domain = plan.domain ?? options.domain?.trim();
  const notice = rdpNotice();
  return {
    protocol: plan.protocol,
    info,
    clipboard: plan.clipboard && options.clipboard,
    ...(notice !== undefined ? { notice } : {}),
    ...(drive !== null
      ? { readyStatus: { drive: true, maxUploadBytes: driveConfig?.maxUploadBytes ?? 0 } }
      : {}),
    audit: { deviceId: device.id, target: `connection:${connection.id}`, detail },
    buildStart: (client: EngineClientInfo) => {
      if (drive !== null) {
        try {
          drive.create();
        } catch {
          throw new HttpError(
            500,
            "drive_failed",
            "The server could not create the folder for the shared drive. Check PITIKA_ENGINE_DRIVE_ROOT (it must be writable).",
          );
        }
      }
      let password: string | null;
      try {
        password = runInVaultSession(actor.authSessionId, () => passwordFor(plan, deps.readSecret));
      } catch (error) {
        if (error instanceof VaultLockedError) {
          throw new HttpError(423, "vault_locked", VAULT_LOCKED_MESSAGE);
        }
        throw error;
      }
      return {
        protocol: plan.protocol,
        host: plan.host,
        port: plan.port,
        username: plan.username,
        password,
        width: client.width,
        height: client.height,
        dpi: client.dpi,
        connectTimeoutMs: deps.connectTimeoutMs,
        options: {
          security: options.security,
          ignoreCert: options.ignoreCert,
          certTofu: options.certTofu === true,
          ...(domain !== undefined && domain !== "" ? { domain } : {}),
          ...(fixed ? { width: options.width, height: options.height } : {}),
          resize,
          colorDepth: options.colorDepth,
          clipboard: plan.clipboard && options.clipboard,
          enableWallpaper: options.enableWallpaper === true,
          enableTheming: options.enableTheming === true,
          enableFontSmoothing: options.enableFontSmoothing === true,
          enableFullWindowDrag: options.enableFullWindowDrag === true,
          enableDesktopComposition: options.enableDesktopComposition === true,
          enableMenuAnimations: options.enableMenuAnimations === true,
          audio: options.audio,
          // Administrative console session, like mstsc /admin (Client Cluster Data, session 0).
          console: options.console,
          ...(drive !== null ? { drive: { path: drive.dir, name: "PitikaConsole" } } : {}),
        },
      };
    },
    onReady: screen.onReady,
    onOutput: screen.onOutput,
    ...(drive !== null
      ? {
          onAttach: (io) => {
            drive.attach(io);
          },
          onBrowserFile: (message) => {
            drive.fromBrowser(message);
          },
        }
      : {}),
    onClose: () => {
      screen.close();
      drive?.close();
      release();
    },
  };
}
