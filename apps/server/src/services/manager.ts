// The Services panel's engine: resolves which login a connection uses, runs the fixed commands
// (systemd / PowerShell) or Docker Engine API calls, audits actions, and streams live logs over
// single-use WebSocket tickets. Secrets are decrypted here and never leave the server.
import type { Duplex } from "node:stream";
import { runInVaultSession } from "../vault/scope.js";
import { EPHEMERAL_PREFIX } from "../signin/memory.js";
import { StringDecoder } from "node:string_decoder";
import type { ClientChannel } from "ssh2";
import type { WebSocket } from "ws";
import {
  ConnectionOptionsSchemas,
  SERVICE_LOG_MAX_LINE_CHARS,
  isValidServiceName,
  sshServiceKind,
} from "@pitikaconsole/shared";
import type {
  Connection,
  Device,
  ServiceAction,
  ServiceActionResponse,
  ServiceDetails,
  ServiceErrorCode,
  ServiceItem,
  ServiceKind,
  ServiceListResponse,
  ServiceLogServerMessage,
} from "@pitikaconsole/shared";
import type { AuditEvent } from "../audit/audit-log.js";
import { HttpError } from "../lib/errors.js";
import { nowIso } from "../lib/ids.js";
import { VaultLockedError } from "../vault/vault.js";
import { SshConnectError, connectPlan } from "../ssh/connector.js";
import type { HopRole, SshConnection } from "../ssh/connector.js";
import type { HostKeyStore } from "../ssh/host-keys.js";
import { SshConfigError, attachSecrets, resolveSshPlan } from "../ssh/params.js";
import type { SecretReader, SshHop, SshInventoryView } from "../ssh/params.js";
import type { SessionActor } from "../ssh/session-manager.js";
import { TunnelTokenStore } from "../ssh/tunnel-tokens.js";
import {
  ServiceNameError,
  WINDOWS_HEARTBEAT,
  describeKind,
  dockerPaths,
  powershellCommand,
  systemdActionCommand,
  systemdDetailsCommand,
  systemdListCommand,
  systemdLogsCommand,
  windowsActionScript,
  windowsDetailsScript,
  windowsListScript,
  windowsLogsScript,
} from "./commands.js";
import { OneTimeSudoPassword, SUDO_REJECTED_RE, SudoPromptWatcher } from "./sudo.js";
import type { SudoMode } from "./sudo.js";
import {
  DockerFrameDecoder,
  ParseError,
  parseDockerInspect,
  parseDockerList,
  parseSystemdDetails,
  parseSystemdList,
  parseWindowsDetails,
  parseWindowsList,
} from "./parsers.js";
import {
  DockerHttpError,
  ExecTimeoutError,
  dockerJson,
  dockerRequest,
  execCollect,
  execStream,
  openStreamLocal,
} from "./transport.js";
import type { DockerTransport, ExecResult } from "./transport.js";
import { WinrmClient, WinrmFaultError } from "../winrm/client.js";
import type { WinrmStreamHandle } from "../winrm/client.js";
import { WinrmTransportError } from "../winrm/http.js";
import type { WinrmEndpoint } from "../winrm/http.js";
import { decodeClixml } from "../winrm/soap.js";

export const DEFAULT_DOCKER_SOCKET = "/var/run/docker.sock";
const MAX_ITEMS = 3000;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_STATUS_CHARS = 16_000;
const FLUSH_INTERVAL_MS = 250;
const SWEEP_INTERVAL_MS = 15_000;
/** Above this many bytes queued on the browser socket, new lines are dropped (slow client). */
const MAX_SOCKET_BUFFER = 1024 * 1024;

const STATUS_FOR: Record<ServiceErrorCode, number> = {
  hostkey_unknown: 409,
  hostkey_mismatch: 409,
  auth_failed: 502,
  connect_failed: 502,
  timeout: 504,
  vault_locked: 423,
  config_invalid: 400,
  // 4xx (not 401/403, which mean "signed out" / "not allowed" to the web app): the UI asks for
  // the sudo password and lets the user try again.
  sudo_password_required: 428,
  sudo_password_incorrect: 422,
  permission_denied: 502,
  not_found: 404,
  docker_unavailable: 502,
  remote_error: 502,
  limit_reached: 429,
  session_ended: 410,
  internal_error: 500,
};

/** An error from the Services engine; the message is safe to show (no secrets, no output dump). */
export class ServiceError extends HttpError {
  constructor(
    readonly serviceCode: ServiceErrorCode,
    message: string,
  ) {
    super(STATUS_FOR[serviceCode], serviceCode, message);
  }
}

export interface ServiceManagerOptions {
  inventory: SshInventoryView;
  readSecret: SecretReader;
  isVaultLocked: () => boolean;
  hostKeys: Pick<HostKeyStore, "check">;
  audit: (event: AuditEvent) => void;
  isAuthSessionActive: (authSessionId: string) => boolean;
  commandTimeoutMs: number;
  connectTimeoutMs: number;
  maxLogStreamsPerUser: number;
  logTailLines: number;
  logMaxLinesPerSecond: number;
  logMaxMs: number;
  /**
   * The connection as the person asking should use it: AD / personal / typed-in sign-in swap in
   * an in-memory credential (signin/resolver.ts). Unset = connections as saved.
   */
  signInFor?: (connection: Connection) => Connection;
  now?: () => number;
}

const isEphemeral = (credentialId: string | null): boolean =>
  credentialId?.startsWith(EPHEMERAL_PREFIX) === true;

/** A connection resolved into "how to reach the services". No secrets yet. */
/** Windows services over WinRM (WS-Management), no SSH involved. */
interface WinrmSource {
  kind: "windows";
  transport: "winrm";
  device: Device;
  connection: Connection;
  useHttps: boolean;
  ignoreCert: boolean;
  auth: "ntlm" | "basic";
  caCertPem: string | undefined;
}

type Source =
  | WinrmSource
  | {
      kind: "systemd" | "windows";
      transport?: undefined;
      device: Device;
      connection: Connection;
      sshConnection: Connection;
      sudo: boolean;
      /** Give sudo the SSH credential's password (password credentials only). */
      sudoUseCredential: boolean;
    }
  | {
      kind: "docker";
      transport?: undefined;
      device: Device;
      connection: Connection;
      mode: "ssh";
      sshConnection: Connection;
      socketPath: string;
    }
  | {
      kind: "docker";
      transport?: undefined;
      device: Device;
      connection: Connection;
      mode: "tcp-tls";
      ignoreCert: boolean;
      caCertPem: string | undefined;
    };

interface LogRequest {
  actor: SessionActor;
  connectionId: string;
  name: string;
  /** Typed sudo password for journalctl: held only until the ticket is used (≤30 s). */
  sudoPassword: OneTimeSudoPassword | null;
}

/** The sudo plan for one command: the mode, and the password to answer the prompt with. */
interface SudoPlan {
  mode: SudoMode;
  password: OneTimeSudoPassword | null;
}

export const SUDO_REQUIRED_MESSAGE =
  'sudo needs a password on this device. Type it to continue (used once, never saved), or tick "Use the SSH credential\'s password for sudo" on the SSH connection.';
export const SUDO_INCORRECT_MESSAGE = "sudo did not accept that password. Try again.";
export const SUDO_CREDENTIAL_REJECTED_MESSAGE =
  "sudo did not accept the SSH credential's password. Type the sudo password to continue.";

/** Map a rejected sudo password onto the right error for where it came from. */
function sudoRejected(plan: SudoPlan): ServiceError {
  return plan.password?.source === "credential"
    ? new ServiceError("sudo_password_required", SUDO_CREDENTIAL_REJECTED_MESSAGE)
    : new ServiceError("sudo_password_incorrect", SUDO_INCORRECT_MESSAGE);
}

interface LogStream {
  actor: SessionActor;
  socket: WebSocket;
  closed: boolean;
  startedAt: number;
  cleanup: (() => void)[];
}

const firstLine = (text: string): string =>
  (
    text
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line !== "" && !line.startsWith("#< CLIXML")) ?? ""
  )
    .replace(/<[^>]+>/g, "")
    .slice(0, 300);

/** Map a failed remote command onto a stable code. Only the first stderr line is shown. */
export function classifyRemoteFailure(
  result: Pick<ExecResult, "code" | "stderr" | "stdout">,
): ServiceError {
  const text = `${result.stderr}\n${result.stdout}`;
  if (/you must have a tty to run sudo/i.test(text)) {
    return new ServiceError(
      "permission_denied",
      "sudoers requires a terminal (requiretty) for this login. Remove requiretty for it (Defaults:<user> !requiretty) to use sudo from the Services panel.",
    );
  }
  if (/sudo: (a password is required|a terminal is required|no tty present)/i.test(text)) {
    return new ServiceError("sudo_password_required", SUDO_REQUIRED_MESSAGE);
  }
  if (/is not in the sudoers file|is not allowed to (run|execute)|may not run sudo/i.test(text)) {
    return new ServiceError("permission_denied", "This login may not run that command with sudo.");
  }
  if (
    /Interactive authentication required|Access denied|permission denied|PermissionDenied|Cannot open .* service on computer|insufficient permissions|not seeing messages from other users/i.test(
      text,
    )
  ) {
    return new ServiceError(
      "permission_denied",
      `The remote system refused: ${firstLine(result.stderr || result.stdout) || "permission denied"}. Use an admin login, or turn on "Use sudo" for systemd.`,
    );
  }
  if (
    /not (be )?found|could not be found|Cannot find any service|NoServiceFoundForGivenName|No such unit/i.test(
      text,
    )
  ) {
    if (
      /(systemctl|journalctl|powershell)(: | )?(command )?not found|is not recognized as/i.test(
        text,
      )
    ) {
      return new ServiceError(
        "remote_error",
        "The device does not have the needed tool (systemctl / journalctl / powershell). Check the Services type on the SSH connection.",
      );
    }
    return new ServiceError("not_found", firstLine(result.stderr) || "Not found on the device.");
  }
  if (result.code === 127) {
    return new ServiceError("remote_error", "The command is not available on this device.");
  }
  return new ServiceError(
    "remote_error",
    firstLine(result.stderr || result.stdout) ||
      `The command failed (exit ${String(result.code ?? "unknown")}).`,
  );
}

function pemBlocks(text: string, type: RegExp): string[] {
  const blocks: string[] = [];
  const re = /-----BEGIN ([A-Z0-9 ]+)-----[\s\S]*?-----END \1-----/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    if (type.test(match[1] ?? "")) blocks.push(match[0]);
  }
  return blocks;
}

const stripAnsi = (line: string) =>
  // eslint-disable-next-line no-control-regex
  line.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\u001b\][^\u0007]*\u0007/g, "");

export class ServiceManager {
  private readonly tokens: TunnelTokenStore<LogRequest>;
  private readonly streams = new Set<LogStream>();
  private readonly now: () => number;
  private sweepTimer: NodeJS.Timeout | null = null;

  constructor(private readonly options: ServiceManagerOptions) {
    this.now = options.now ?? Date.now;
    this.tokens = new TunnelTokenStore<LogRequest>(30_000, this.now);
  }

  start(): void {
    if (this.sweepTimer !== null) return;
    this.sweepTimer = setInterval(() => {
      this.sweep();
    }, SWEEP_INTERVAL_MS);
    this.sweepTimer.unref();
  }

  stop(): void {
    if (this.sweepTimer !== null) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
    for (const stream of [...this.streams]) this.endStream(stream, "server shutting down");
  }

  /** Close log streams whose browser session ended, or that ran past the time limit. */
  sweep(): void {
    const now = this.now();
    for (const stream of [...this.streams]) {
      if (!this.options.isAuthSessionActive(stream.actor.authSessionId)) {
        this.endStream(stream, "session ended");
      } else if (now - stream.startedAt > this.options.logMaxMs) {
        this.endStream(stream, "time limit reached; reopen the logs to continue");
      }
    }
  }

  closeWhere(predicate: (client: { sessionId: string; userId: string }) => boolean): void {
    this.tokens.revokeWhere((request) =>
      predicate({ sessionId: request.actor.authSessionId, userId: request.actor.userId }),
    );
    for (const stream of [...this.streams]) {
      if (predicate({ sessionId: stream.actor.authSessionId, userId: stream.actor.userId })) {
        this.endStream(stream, "session ended");
      }
    }
  }

  get streamCount(): number {
    return [...this.streams].filter((s) => !s.closed).length;
  }

  // ───────────── Resolving connections ─────────────

  /** Which services a connection gives access to. Throws ServiceError / HttpError 404. */
  resolve(connectionId: string): Source {
    const saved = this.options.inventory.getConnection(connectionId);
    const connection = this.options.signInFor?.(saved) ?? saved;
    const device = this.options.inventory.getDevice(connection.deviceId);
    if (connection.protocol === "ssh") {
      const kind = sshServiceKind(device, connection.options);
      if (kind === null || kind === "docker") {
        throw new ServiceError(
          "config_invalid",
          `Services are off for this SSH connection. Pick systemd or Windows under "Services" on the connection (device OS type: ${device.osType}).`,
        );
      }
      const options = ConnectionOptionsSchemas.ssh.safeParse(connection.options);
      return {
        kind,
        device,
        connection,
        sshConnection: connection,
        sudo: kind === "systemd" && options.success && options.data.sudo === true,
        sudoUseCredential:
          kind === "systemd" && options.success && options.data.sudoUseCredential === true,
      };
    }
    if (connection.protocol === "docker") {
      const parsed = ConnectionOptionsSchemas.docker.safeParse(connection.options);
      if (!parsed.success) {
        throw new ServiceError(
          "config_invalid",
          "The Docker connection's options are invalid. Edit and save it again.",
        );
      }
      const options = parsed.data;
      if (options.mode === "tcp-tls") {
        return {
          kind: "docker",
          device,
          connection,
          mode: "tcp-tls",
          ignoreCert: options.ignoreCert,
          caCertPem: options.caCertPem,
        };
      }
      const sshConnections = device.connections.filter((c) => c.protocol === "ssh");
      const chosen =
        options.sshConnectionId === undefined
          ? (sshConnections.find((c) => c.credentialId !== null) ?? sshConnections[0])
          : sshConnections.find((c) => c.id === options.sshConnectionId);
      if (chosen === undefined) {
        throw new ServiceError(
          "config_invalid",
          options.sshConnectionId === undefined
            ? "Docker over SSH needs an SSH connection with a credential on this device. Add one, or switch the Docker connection to TCP+TLS."
            : "The SSH connection picked for Docker no longer exists on this device.",
        );
      }
      return {
        kind: "docker",
        device,
        connection,
        mode: "ssh",
        sshConnection: this.options.signInFor?.(chosen) ?? { ...chosen, options: chosen.options },
        socketPath: options.socketPath ?? DEFAULT_DOCKER_SOCKET,
      };
    }
    if (connection.protocol === "winrm") {
      const parsed = ConnectionOptionsSchemas.winrm.safeParse(connection.options);
      if (!parsed.success) {
        throw new ServiceError(
          "config_invalid",
          parsed.error.issues[0]?.message ??
            "The WinRM connection's options are invalid. Edit and save it again.",
        );
      }
      if (connection.credentialId === null) {
        throw new ServiceError(
          "config_invalid",
          'WinRM needs a credential (user name + password). Pick one on the connection in Edit device, or choose another "Sign in with".',
        );
      }
      return {
        kind: "windows",
        transport: "winrm",
        device,
        connection,
        useHttps: parsed.data.useHttps,
        ignoreCert: parsed.data.ignoreCert,
        auth: parsed.data.auth,
        caCertPem: parsed.data.caCertPem,
      };
    }
    throw new ServiceError(
      "config_invalid",
      `A ${connection.protocol} connection has no Services panel.`,
    );
  }

  private targetLabel(source: Source): string {
    if (source.transport === "winrm") {
      return `${source.device.name} (${source.device.host}:${String(source.connection.port)}, WinRM ${source.useHttps ? "HTTPS" : "HTTP, encrypted"})`;
    }
    if (source.kind === "docker" && source.mode === "tcp-tls") {
      return `${source.device.name} (${source.device.host}:${String(source.connection.port)}, TLS)`;
    }
    const ssh = source.sshConnection;
    const base = `${source.device.name} (${source.device.host}:${String(ssh.port)})`;
    return source.kind === "docker" ? `${base} · Docker over SSH` : base;
  }

  // ───────────── SSH plumbing ─────────────

  private async connectSsh(source: Source & { sshConnection: Connection }): Promise<SshConnection> {
    let planRef;
    try {
      planRef = resolveSshPlan(this.options.inventory, source.sshConnection);
    } catch (error) {
      if (error instanceof SshConfigError) throw new ServiceError("config_invalid", error.message);
      throw error;
    }
    const needsVault = [planRef.target, planRef.jump].some(
      (hop) => hop !== null && !isEphemeral(hop.credentialId),
    );
    if (needsVault && this.options.isVaultLocked())
      throw new ServiceError(
        "vault_locked",
        "The vault is locked. Unlock it with your own master password first.",
      );
    let plan;
    try {
      plan = attachSecrets(this.options.inventory, planRef, this.options.readSecret);
    } catch (error) {
      if (error instanceof VaultLockedError) {
        throw new ServiceError(
          "vault_locked",
          "The vault is locked. Unlock it with your own master password first.",
        );
      }
      throw error;
    }
    // No one is watching a prompt here, so only keys already trusted (from an SSH terminal) pass.
    const verifyHostKey = (hop: SshHop, role: HopRole, key: Buffer): Promise<boolean> => {
      const check = this.options.hostKeys.check(hop.host, hop.port, key);
      if (check.status === "trusted") return Promise.resolve(true);
      if (check.status === "mismatch") {
        this.options.audit({
          action: "hostkey.mismatch",
          result: "failure",
          deviceId: hop.deviceId,
          protocol: "ssh",
          target: `${hop.host}:${String(hop.port)}`,
          detail: {
            role,
            expected: check.record.fingerprint,
            received: check.fingerprint,
            via: "services",
          },
        });
        return Promise.reject(
          new SshConnectError(
            "hostkey_mismatch",
            `The host key of ${hop.label} has CHANGED since it was first trusted, so the connection was refused. If the change is expected, an admin can forget the old key under Sessions → Known host keys.`,
          ),
        );
      }
      return Promise.reject(
        new SshConnectError(
          "hostkey_rejected",
          `The host key of ${hop.label} (${role === "jump" ? "jump host" : "device"}) is not trusted yet (${check.algorithm} ${check.fingerprint}). Open an SSH terminal to it once and accept the key, then try again.`,
        ),
      );
    };
    try {
      return await connectPlan(plan, {
        verifyHostKey,
        timeoutMs: this.options.connectTimeoutMs,
        promptMs: 0,
      });
    } catch (error) {
      throw this.fromConnectError(error);
    }
  }

  private fromConnectError(error: unknown): Error {
    if (error instanceof ServiceError) return error;
    if (error instanceof SshConnectError) {
      const map: Partial<Record<string, ServiceErrorCode>> = {
        hostkey_rejected: "hostkey_unknown",
        hostkey_mismatch: "hostkey_mismatch",
        auth_failed: "auth_failed",
        timeout: "timeout",
        config_invalid: "config_invalid",
        vault_locked: "vault_locked",
      };
      return new ServiceError(map[error.code] ?? "connect_failed", error.message);
    }
    return error instanceof Error ? error : new Error(String(error));
  }

  private async withSsh<T>(
    source: Source & { sshConnection: Connection },
    run: (connection: SshConnection) => Promise<T>,
  ): Promise<T> {
    const connection = await this.connectSsh(source);
    try {
      return await run(connection);
    } finally {
      connection.close();
    }
  }

  private async exec(
    connection: SshConnection,
    command: string,
    sudoPassword: OneTimeSudoPassword | null = null,
  ): Promise<ExecResult> {
    try {
      return await execCollect(connection.client, command, {
        timeoutMs: this.options.commandTimeoutMs,
        maxBytes: MAX_OUTPUT_BYTES,
        sudoPassword,
      });
    } catch (error) {
      if (error instanceof ExecTimeoutError)
        throw new ServiceError("timeout", "The device did not finish the command in time.");
      throw new ServiceError(
        "remote_error",
        `Could not run the command: ${(error as Error).message}`,
      );
    }
  }

  // ───────────── sudo ─────────────

  /**
   * How one systemd command uses sudo: a typed password wins; otherwise the SSH credential's
   * password when the connection allows it; otherwise `sudo -n` (passwordless sudoers rules).
   */
  private sudoPlan(source: Source, typed: OneTimeSudoPassword | null): SudoPlan {
    if (source.kind !== "systemd" || !source.sudo) {
      typed?.wipe();
      return { mode: "off", password: null };
    }
    if (typed !== null) return { mode: "stdin", password: typed };
    if (source.sudoUseCredential) {
      const password = this.credentialSudoPassword(source.sshConnection);
      if (password !== null) return { mode: "stdin", password };
    }
    return { mode: "nopass", password: null };
  }

  /** The SSH credential's password for sudo; null for key credentials (the UI then prompts). */
  private credentialSudoPassword(connection: Connection): OneTimeSudoPassword | null {
    if (connection.credentialId === null) return null;
    let secretType: string;
    try {
      secretType = this.options.inventory.getCredential(connection.credentialId).secretType;
    } catch {
      return null;
    }
    if (secretType !== "password") return null;
    if (!isEphemeral(connection.credentialId) && this.options.isVaultLocked())
      throw new ServiceError(
        "vault_locked",
        "The vault is locked. Unlock it with your own master password first.",
      );
    let secret: string;
    try {
      secret = this.options.readSecret(connection.credentialId).secret;
    } catch (error) {
      if (error instanceof VaultLockedError) {
        throw new ServiceError(
          "vault_locked",
          "The vault is locked. Unlock it with your own master password first.",
        );
      }
      throw error;
    }
    // A multi-line secret cannot be typed into a prompt; fall back to asking.
    if (secret === "" || /[\r\n\0]/.test(secret)) return null;
    return new OneTimeSudoPassword(secret, "credential");
  }

  // ───────────── Docker plumbing ─────────────

  private async withDocker<T>(
    source: Extract<Source, { kind: "docker" }>,
    run: (transport: DockerTransport) => Promise<T>,
  ): Promise<T> {
    if (source.mode === "tcp-tls") {
      let cert: string | undefined;
      let key: string | undefined;
      if (source.connection.credentialId !== null) {
        if (this.options.isVaultLocked())
          throw new ServiceError(
            "vault_locked",
            "The vault is locked. Unlock it with your own master password first.",
          );
        let secret: string;
        try {
          secret = this.options.readSecret(source.connection.credentialId).secret;
        } catch (error) {
          if (error instanceof VaultLockedError)
            throw new ServiceError(
              "vault_locked",
              "The vault is locked. Unlock it with your own master password first.",
            );
          throw new ServiceError(
            "config_invalid",
            "The Docker connection's credential no longer exists.",
          );
        }
        const certs = pemBlocks(secret, /CERTIFICATE$/);
        const keys = pemBlocks(secret, /PRIVATE KEY$/);
        if (certs.length === 0 || keys.length === 0) {
          throw new ServiceError(
            "config_invalid",
            "For Docker TCP+TLS the credential's secret must hold the client certificate and its private key (PEM, both pasted together).",
          );
        }
        cert = certs.join("\n");
        key = keys[0];
      }
      return await run({
        type: "tls",
        tls: {
          host: source.device.host,
          port: source.connection.port,
          ca: source.caCertPem,
          cert,
          key,
          rejectUnauthorized: !source.ignoreCert,
        },
      });
    }
    return this.withSsh(source, (connection) =>
      run({
        type: "stream",
        open: async (): Promise<Duplex> => {
          try {
            return await openStreamLocal(connection.client, source.socketPath);
          } catch {
            throw new ServiceError(
              "docker_unavailable",
              `Could not open ${source.socketPath} over SSH. Check that Docker is running, that the SSH user may use it (sudo usermod -aG docker <user>, then sign in again), and that sshd allows socket forwarding (AllowStreamLocalForwarding, on by default).`,
            );
          }
        },
      }),
    );
  }

  private fromDockerError(error: unknown): Error {
    if (error instanceof ServiceError) return error;
    if (error instanceof DockerHttpError) {
      if (error.status === 404) return new ServiceError("not_found", error.message);
      if (error.status === 504) return new ServiceError("timeout", error.message);
      if (error.status === 401 || error.status === 403)
        return new ServiceError("permission_denied", error.message);
      return new ServiceError("remote_error", `Docker: ${error.message}`);
    }
    const code = (error as NodeJS.ErrnoException).code ?? "";
    const message = (error as Error).message || code || "unknown error";
    if (/ECONNREFUSED|EHOSTUNREACH|ENOTFOUND|ETIMEDOUT|ECONNRESET/.test(code)) {
      return new ServiceError("connect_failed", `Could not reach the Docker daemon (${code}).`);
    }
    if (/ECONNREFUSED|EHOSTUNREACH|ENOTFOUND|ETIMEDOUT|ECONNRESET/.test(message)) {
      return new ServiceError(
        "connect_failed",
        `Could not reach the Docker daemon (${message.slice(0, 160)}).`,
      );
    }
    if (/certificate|self[- ]signed|SSL|TLS|unable to verify/i.test(message)) {
      return new ServiceError(
        "connect_failed",
        `TLS check failed (${message.slice(0, 160)}). Paste the daemon's CA certificate, or tick "Ignore certificate errors".`,
      );
    }
    return new ServiceError("docker_unavailable", `Docker: ${message.slice(0, 200)}`);
  }

  private async docker<T>(
    source: Extract<Source, { kind: "docker" }>,
    run: (t: DockerTransport) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.withDocker(source, run);
    } catch (error) {
      throw this.fromDockerError(error);
    }
  }

  private dockerOptions() {
    return { timeoutMs: this.options.commandTimeoutMs, maxBytes: MAX_OUTPUT_BYTES };
  }

  // ───────────── WinRM plumbing ─────────────

  /** A signed-in-on-demand WinRM client for this connection. The password stays server-side. */
  private winrmClient(source: WinrmSource): WinrmClient {
    const credentialId = source.connection.credentialId;
    if (credentialId === null) {
      throw new ServiceError("config_invalid", "WinRM needs a credential on the connection.");
    }
    const vaultLocked = () =>
      new ServiceError(
        "vault_locked",
        "The vault is locked. Unlock it with your own master password first.",
      );
    if (!isEphemeral(credentialId) && this.options.isVaultLocked()) throw vaultLocked();
    let credential;
    try {
      credential = this.options.inventory.getCredential(credentialId);
    } catch {
      throw new ServiceError(
        "config_invalid",
        "The WinRM connection's credential no longer exists.",
      );
    }
    if (credential.secretType !== "password") {
      throw new ServiceError(
        "config_invalid",
        "WinRM signs in with a user name and password: pick a password credential.",
      );
    }
    const username = credential.username?.trim() ?? "";
    if (username === "") {
      throw new ServiceError(
        "config_invalid",
        "The credential needs a user name, e.g. COMPUTER\\user, DOMAIN\\user or user@domain.",
      );
    }
    let password: string;
    try {
      password = this.options.readSecret(credentialId).secret;
    } catch (error) {
      if (error instanceof VaultLockedError) throw vaultLocked();
      throw error;
    }
    const endpoint: WinrmEndpoint = {
      host: source.device.host,
      port: source.connection.port,
      https: source.useHttps,
      auth: source.auth,
      username,
      password,
      ca: source.caCertPem,
      rejectUnauthorized: !source.ignoreCert,
      requestTimeoutMs: this.options.connectTimeoutMs + this.options.commandTimeoutMs,
    };
    try {
      return new WinrmClient(endpoint);
    } catch (error) {
      throw this.fromWinrmError(error);
    }
  }

  private fromWinrmError(error: unknown): Error {
    if (error instanceof ServiceError) return error;
    if (error instanceof WinrmTransportError) {
      const map: Record<WinrmTransportError["code"], ServiceErrorCode> = {
        auth_failed: "auth_failed",
        connect_failed: "connect_failed",
        timeout: "timeout",
        tls_failed: "connect_failed",
        protocol_error: "remote_error",
        config_invalid: "config_invalid",
      };
      return new ServiceError(map[error.code], error.message);
    }
    if (error instanceof WinrmFaultError) {
      if (error.wsmanCode === "5" || /access is denied/i.test(error.message)) {
        return new ServiceError(
          "permission_denied",
          "Windows refused: access is denied. The account must be an administrator (or in Remote Management Users) on that machine.",
        );
      }
      return new ServiceError("remote_error", `WinRM: ${error.message}`);
    }
    return error instanceof Error ? error : new Error(String(error));
  }

  /** Run one PowerShell script over WinRM and fail with the usual codes on a non-zero exit. */
  private async winrmRun(source: WinrmSource, script: string): Promise<ExecResult> {
    const client = this.winrmClient(source);
    try {
      const result = await client.run(powershellCommand(script), {
        timeoutMs: this.options.commandTimeoutMs,
        maxBytes: MAX_OUTPUT_BYTES,
      });
      return { ...result, signal: null, sudoPrompts: 0 };
    } catch (error) {
      throw this.fromWinrmError(error);
    } finally {
      client.close();
    }
  }

  /** Sign in and run a tiny read-only script: the connection's Test button. */
  async test(
    actor: SessionActor,
    connectionId: string,
  ): Promise<{ ok: true; target: string; message: string }> {
    const source = this.resolve(connectionId);
    if (source.transport !== "winrm") {
      throw new ServiceError("config_invalid", "Test is available for WinRM connections.");
    }
    const audit = (result: "success" | "failure", detail: Record<string, unknown> = {}) => {
      this.options.audit({
        action: "service.test",
        result,
        userId: actor.userId,
        username: actor.username,
        deviceId: source.device.id,
        protocol: source.connection.protocol,
        target: `${source.device.host}:${String(source.connection.port)}`,
        detail: { connectionId, https: source.useHttps, auth: source.auth, ...detail },
        clientIp: actor.clientIp,
      });
    };
    try {
      const outcome = await this.runTest(source);
      audit("success");
      return outcome;
    } catch (error) {
      audit("failure", {
        error: error instanceof ServiceError ? error.serviceCode : "internal",
      });
      throw error;
    }
  }

  private async runTest(
    source: WinrmSource,
  ): Promise<{ ok: true; target: string; message: string }> {
    const result = await this.winrmRun(
      source,
      "[Console]::OutputEncoding=[Text.Encoding]::UTF8;" +
        "$o=Get-CimInstance -ClassName Win32_OperatingSystem;" +
        "$n=@(Get-Service).Count;" +
        "[Console]::Out.WriteLine(('{0} · {1} · PowerShell {2} · {3} services' -f $env:COMPUTERNAME,$o.Caption,$PSVersionTable.PSVersion,$n))",
    );
    if (result.code !== 0) throw classifyRemoteFailure(result);
    const line = result.stdout.trim().split(/\r?\n/)[0] ?? "";
    return { ok: true, target: this.targetLabel(source), message: line.slice(0, 300) };
  }

  // ───────────── Reads ─────────────

  async list(connectionId: string): Promise<ServiceListResponse> {
    const source = this.resolve(connectionId);
    let items: ServiceItem[];
    if (source.kind === "docker") {
      items = await this.docker(source, async (transport) => {
        const { data } = await dockerJson(
          transport,
          "GET",
          dockerPaths.list(),
          this.dockerOptions(),
        );
        return parseDockerList(data);
      });
    } else if (source.transport === "winrm") {
      const result = await this.winrmRun(source, windowsListScript());
      if (result.code !== 0) throw classifyRemoteFailure(result);
      items = this.parsed(() => parseWindowsList(result.stdout));
    } else {
      items = await this.withSsh(source, async (connection) => {
        const command =
          source.kind === "systemd" ? systemdListCommand() : powershellCommand(windowsListScript());
        const result = await this.exec(connection, command);
        if (source.kind === "systemd") {
          const parsed = parseSystemdList(result.stdout);
          if (parsed.length === 0 && result.code !== 0) throw classifyRemoteFailure(result);
          return parsed;
        }
        if (result.code !== 0) throw classifyRemoteFailure(result);
        return this.parsed(() => parseWindowsList(result.stdout));
      });
    }
    return {
      kind: source.kind,
      connectionId,
      deviceId: source.device.id,
      target: this.targetLabel(source),
      items: items.slice(0, MAX_ITEMS),
      truncated: items.length > MAX_ITEMS,
      fetchedAt: nowIso(this.now()),
    };
  }

  private parsed<T>(fn: () => T): T {
    try {
      return fn();
    } catch (error) {
      if (error instanceof ParseError) throw new ServiceError("remote_error", error.message);
      throw error;
    }
  }

  private assertName(kind: ServiceKind, name: string): void {
    if (!isValidServiceName(kind, name)) {
      throw new ServiceError("config_invalid", `That is not a valid ${describeKind(kind)} name.`);
    }
  }

  async details(connectionId: string, name: string): Promise<ServiceDetails> {
    const source = this.resolve(connectionId);
    this.assertName(source.kind, name);
    if (source.kind === "docker") {
      return this.docker(source, async (transport) => {
        const { data } = await dockerJson(
          transport,
          "GET",
          dockerPaths.inspect(name),
          this.dockerOptions(),
        );
        const parsed = this.parsed(() => parseDockerInspect(data));
        return {
          kind: "docker" as const,
          item: parsed.item,
          properties: parsed.properties,
          statusText: null,
        };
      });
    }
    if (source.transport === "winrm") {
      const result = await this.winrmRun(source, windowsDetailsScript(name));
      if (result.code !== 0) throw classifyRemoteFailure(result);
      const parsed = this.parsed(() => parseWindowsDetails(result.stdout));
      return { kind: "windows" as const, ...parsed, statusText: null };
    }
    return this.withSsh(source, async (connection) => {
      if (source.kind === "systemd") {
        const result = await this.exec(connection, systemdDetailsCommand(name));
        const parsed = parseSystemdDetails(result.stdout, MAX_STATUS_CHARS);
        if (parsed.item.id === "") throw classifyRemoteFailure(result);
        if (parsed.properties.LoadState === "not-found") {
          throw new ServiceError("not_found", `${name} is not installed on this device.`);
        }
        return { kind: "systemd" as const, ...parsed };
      }
      const result = await this.exec(connection, powershellCommand(windowsDetailsScript(name)));
      if (result.code !== 0) throw classifyRemoteFailure(result);
      const parsed = this.parsed(() => parseWindowsDetails(result.stdout));
      return { kind: "windows" as const, ...parsed, statusText: null };
    });
  }

  // ───────────── Actions ─────────────

  async action(
    actor: SessionActor,
    connectionId: string,
    name: string,
    action: ServiceAction,
    sudoPassword?: string,
  ): Promise<ServiceActionResponse> {
    // Wrapped at once so the plain string is not passed further; wiped in every outcome.
    let typed: OneTimeSudoPassword | null =
      sudoPassword === undefined ? null : new OneTimeSudoPassword(sudoPassword, "typed");
    let source: Source;
    try {
      source = this.resolve(connectionId);
    } catch (error) {
      typed?.wipe();
      throw error;
    }
    const audit = (result: "success" | "failure", detail: Record<string, unknown> = {}) => {
      this.options.audit({
        action: `service.${action}`,
        result,
        userId: actor.userId,
        username: actor.username,
        deviceId: source.device.id,
        protocol: source.connection.protocol,
        target: `${source.kind}:${name.slice(0, 200)}`,
        detail: { kind: source.kind, connectionId, ...detail },
        clientIp: actor.clientIp,
      });
    };
    if (!isValidServiceName(source.kind, name)) {
      typed?.wipe();
      audit("failure", { error: "invalid_name" });
      throw new ServiceError(
        "config_invalid",
        `That is not a valid ${describeKind(source.kind)} name.`,
      );
    }
    try {
      let item: ServiceItem | null = null;
      if (source.kind === "docker") {
        item = await this.docker(source, async (transport) => {
          // 204 = done, 304 = already in that state; both are fine.
          await dockerJson(transport, "POST", dockerPaths.action(name, action), {
            ...this.dockerOptions(),
            timeoutMs: this.options.commandTimeoutMs + 15_000,
          });
          const { data } = await dockerJson(
            transport,
            "GET",
            dockerPaths.inspect(name),
            this.dockerOptions(),
          ).catch(() => ({ data: null }));
          return data === null ? null : parseDockerInspect(data).item;
        });
      } else if (source.transport === "winrm") {
        typed?.wipe();
        typed = null;
        const result = await this.winrmRun(source, windowsActionScript(name, action));
        if (result.code !== 0) throw classifyRemoteFailure(result);
        try {
          const after = await this.winrmRun(source, windowsDetailsScript(name));
          item = parseWindowsDetails(after.stdout).item;
        } catch {
          item = null;
        }
      } else {
        const plan = this.sudoPlan(source, typed);
        typed = null;
        item = await this.withSsh(source, async (connection) => {
          const command =
            source.kind === "systemd"
              ? systemdActionCommand(name, action, plan.mode)
              : powershellCommand(windowsActionScript(name, action));
          let result: ExecResult;
          try {
            result = await this.exec(connection, command, plan.password);
          } finally {
            plan.password?.wipe();
          }
          if (result.code !== 0) {
            if (
              plan.password !== null &&
              (result.sudoPrompts > 1 || SUDO_REJECTED_RE.test(result.stderr))
            ) {
              throw sudoRejected(plan);
            }
            throw classifyRemoteFailure(result);
          }
          try {
            const after = await this.exec(
              connection,
              source.kind === "systemd"
                ? systemdDetailsCommand(name)
                : powershellCommand(windowsDetailsScript(name)),
            );
            return source.kind === "systemd"
              ? parseSystemdDetails(after.stdout, 0).item
              : parseWindowsDetails(after.stdout).item;
          } catch {
            return null;
          }
        });
      }
      typed?.wipe();
      audit("success", item === null ? {} : { state: item.state });
      return { ok: true, action, item: item?.id ? item : null };
    } catch (error) {
      typed?.wipe();
      const code =
        error instanceof ServiceError
          ? error.serviceCode
          : error instanceof ServiceNameError
            ? "config_invalid"
            : "internal_error";
      audit("failure", { error: code });
      throw error;
    }
  }

  // ───────────── Live logs ─────────────

  /** Check everything that can be checked up front, then hand out a single-use WS token. */
  createLogTicket(
    actor: SessionActor,
    connectionId: string,
    name: string,
    sudoPassword?: string,
  ): { token: string; expiresAt: number } {
    const source = this.resolve(connectionId);
    this.assertName(source.kind, name);
    // Only journalctl through sudo can use it; anything else drops it right here.
    const usesSudo = source.kind === "systemd" && source.sudo;
    const usedCredential =
      "sshConnection" in source
        ? source.sshConnection.credentialId
        : source.connection.credentialId;
    if (
      this.options.isVaultLocked() &&
      !isEphemeral(usedCredential) &&
      (source.kind !== "docker" || source.mode === "ssh" || source.connection.credentialId !== null)
    ) {
      throw new ServiceError(
        "vault_locked",
        "The vault is locked. Unlock it with your own master password first.",
      );
    }
    const open = [...this.streams].filter(
      (s) => !s.closed && s.actor.userId === actor.userId,
    ).length;
    if (open >= this.options.maxLogStreamsPerUser) {
      throw new ServiceError(
        "limit_reached",
        `You already follow ${String(open)} logs (limit ${String(this.options.maxLogStreamsPerUser)}). Close a log view first.`,
      );
    }
    this.options.audit({
      action: "service.logs",
      result: "success",
      userId: actor.userId,
      username: actor.username,
      deviceId: source.device.id,
      protocol: source.connection.protocol,
      target: `${source.kind}:${name}`,
      detail: { kind: source.kind, connectionId },
      clientIp: actor.clientIp,
    });
    return this.tokens.issue({
      actor,
      connectionId,
      name,
      sudoPassword:
        usesSudo && sudoPassword !== undefined
          ? new OneTimeSudoPassword(sudoPassword, "typed")
          : null,
    });
  }

  consumeToken(token: string): LogRequest | null {
    return this.tokens.consume(token);
  }

  /** Run the log stream for a consumed ticket until the socket or the remote side closes. */
  attach(request: LogRequest, socket: WebSocket): void {
    const stream: LogStream = {
      actor: request.actor,
      socket,
      closed: false,
      startedAt: this.now(),
      cleanup: [],
    };
    this.streams.add(stream);
    socket.on("close", () => {
      this.finish(stream);
    });
    socket.on("error", () => {
      this.finish(stream);
    });
    // Client messages are not needed (follow/pause/filter happen in the browser); ignore them.
    socket.on("message", () => undefined);
    void runInVaultSession(request.actor.authSessionId, () => this.runLogs(request, stream)).catch(
      (error: unknown) => {
        const mapped = this.fromConnectError(error);
        const failure =
          mapped instanceof ServiceError
            ? mapped
            : new ServiceError("internal_error", "The log stream failed.");
        this.send(stream, { type: "error", code: failure.serviceCode, message: failure.message });
        this.endStream(stream, "error");
      },
    );
  }

  private send(stream: LogStream, message: ServiceLogServerMessage): void {
    if (stream.closed || stream.socket.readyState !== stream.socket.OPEN) return;
    stream.socket.send(JSON.stringify(message));
  }

  private finish(stream: LogStream): void {
    if (stream.closed) return;
    stream.closed = true;
    this.streams.delete(stream);
    // Last in, first out: the log channel closes before the SSH connection under it.
    for (const fn of stream.cleanup.splice(0).reverse()) {
      try {
        fn();
      } catch {
        // already gone
      }
    }
  }

  private endStream(stream: LogStream, reason: string): void {
    if (stream.closed) return;
    this.send(stream, { type: "end", reason });
    const socket = stream.socket;
    this.finish(stream);
    if (socket.readyState === socket.OPEN || socket.readyState === socket.CONNECTING) {
      socket.close(1000, reason.slice(0, 100));
    }
  }

  /** Line splitting, rate limiting and batching shared by every log source. */
  private lineSink(stream: LogStream, filter: (line: string) => boolean = () => true) {
    let pending = "";
    let batch: string[] = [];
    let dropped = 0;
    let windowStart = this.now();
    let inWindow = 0;
    const max = this.options.logMaxLinesPerSecond;
    const push = (line: string) => {
      const clean = stripAnsi(line.replace(/\r/g, ""));
      if (!filter(clean)) return;
      const now = this.now();
      if (now - windowStart >= 1000) {
        windowStart = now;
        inWindow = 0;
      }
      if (inWindow >= max || stream.socket.bufferedAmount > MAX_SOCKET_BUFFER) {
        dropped += 1;
        return;
      }
      inWindow += 1;
      batch.push(
        clean.length > SERVICE_LOG_MAX_LINE_CHARS
          ? `${clean.slice(0, SERVICE_LOG_MAX_LINE_CHARS)} …`
          : clean,
      );
    };
    const flush = () => {
      if (dropped > 0) {
        this.send(stream, { type: "dropped", count: dropped });
        dropped = 0;
      }
      if (batch.length > 0) {
        this.send(stream, { type: "lines", lines: batch });
        batch = [];
      }
    };
    const timer = setInterval(flush, FLUSH_INTERVAL_MS);
    timer.unref();
    stream.cleanup.push(() => {
      clearInterval(timer);
    });
    return {
      write: (text: string) => {
        pending += text;
        let index: number;
        while ((index = pending.indexOf("\n")) !== -1) {
          push(pending.slice(0, index));
          pending = pending.slice(index + 1);
        }
        if (pending.length > SERVICE_LOG_MAX_LINE_CHARS * 2) {
          push(pending);
          pending = "";
        }
      },
      end: () => {
        if (pending !== "") push(pending);
        pending = "";
        flush();
      },
    };
  }

  private async runLogs(request: LogRequest, stream: LogStream): Promise<void> {
    const typed = request.sudoPassword;
    request.sudoPassword = null;
    stream.cleanup.push(() => {
      typed?.wipe();
    });
    const source = this.resolve(request.connectionId);
    this.assertName(source.kind, request.name);
    const lines = this.options.logTailLines;
    this.send(stream, {
      type: "status",
      state: "connecting",
      message: `Connecting to ${this.targetLabel(source)}…`,
    });

    if (source.kind === "docker") {
      await this.runDockerLogs(source, request.name, stream);
      return;
    }
    if (source.transport === "winrm") {
      typed?.wipe();
      await this.runWinrmLogs(source, request.name, stream);
      return;
    }

    const plan = this.sudoPlan(source, typed);
    stream.cleanup.push(() => {
      plan.password?.wipe();
    });
    const connection = await this.connectSsh(source);
    if (stream.closed) {
      connection.close();
      return;
    }
    let channel: ClientChannel | null = null;
    stream.cleanup.push(() => {
      // Close the log channel first (sshd then hangs up the pty, ending journalctl -f / the
      // PowerShell loop), and drop the connection once that is acknowledged.
      const open = channel;
      if (open === null) {
        connection.close();
        return;
      }
      const timer = setTimeout(() => {
        connection.close();
      }, 1000);
      timer.unref();
      open.once("close", () => {
        clearTimeout(timer);
        connection.close();
      });
      open.close();
    });
    let sudoProblem = false;
    let sudoFailed = false;
    /** Right after the prompt is answered, sudo prints a bare newline: skip that one line. */
    let answered = false;
    const sink = this.lineSink(stream, (line) => {
      if (line.trim() === WINDOWS_HEARTBEAT) return false;
      if (/^sudo: (a password is required|a terminal is required)/.test(line)) sudoProblem = true;
      if (answered) {
        answered = false;
        if (line.trim() === "") return false;
      }
      if (plan.mode === "stdin" && /^Sorry, try again\.?$/.test(line.trim())) return false;
      return true;
    });
    let channelRef: ClientChannel | null = null;
    // journalctl runs in a pty, so sudo's prompt arrives in the output. It is answered once,
    // after sudo has switched echo off; a second prompt means the password was not accepted.
    const prompts = new SudoPromptWatcher((count) => {
      const live = channelRef;
      if (count === 1 && live !== null) {
        const line = plan.password?.take() ?? null;
        if (line !== null) {
          answered = true;
          live.write(line, () => {
            line.fill(0);
          });
          return;
        }
      }
      sudoFailed = true;
      const failure =
        plan.password === null
          ? new ServiceError("sudo_password_required", SUDO_REQUIRED_MESSAGE)
          : sudoRejected(plan);
      this.send(stream, { type: "error", code: failure.serviceCode, message: failure.message });
      this.endStream(stream, "sudo did not accept the password");
    });
    const decoder = new StringDecoder("utf8");
    let started: ClientChannel;
    try {
      started =
        source.kind === "systemd"
          ? await execStream(
              connection.client,
              systemdLogsCommand(request.name, plan.mode, lines),
              true,
            )
          : await execStream(
              connection.client,
              powershellCommand(windowsLogsScript(request.name, lines)),
              false,
            );
    } catch (error) {
      throw new ServiceError(
        "remote_error",
        `Could not start the log command: ${(error as Error).message}`,
      );
    }
    // The browser may have gone while the command was starting (re-read after the await).
    if (isClosed(stream)) {
      started.close();
      connection.close();
      return;
    }
    channel = started;
    channelRef = started;
    this.send(stream, { type: "status", state: "streaming" });
    let stderr = "";
    started.on("data", (data: Buffer) => {
      const text = prompts.feed(decoder.write(data));
      if (!sudoFailed) sink.write(text);
    });
    started.stderr.on("data", (data: Buffer) => {
      if (stderr.length < 4000) stderr += data.toString("utf8");
    });
    // A command that fails at once (e.g. `sudo -n` wanting a password) can exit before these
    // listeners exist, so the "exit" event may be missed: report from "close" as well, once.
    let exitCode: number | null = null;
    let reported = false;
    const report = () => {
      if (reported || sudoFailed) return;
      reported = true;
      sink.write(prompts.flush());
      sink.end();
      if (sudoProblem || /^sudo: (a password is required|a terminal is required)/m.test(stderr)) {
        const failure = new ServiceError("sudo_password_required", SUDO_REQUIRED_MESSAGE);
        this.send(stream, { type: "error", code: failure.serviceCode, message: failure.message });
        return;
      }
      if (plan.password !== null && SUDO_REJECTED_RE.test(stderr)) {
        const failure = sudoRejected(plan);
        this.send(stream, { type: "error", code: failure.serviceCode, message: failure.message });
        return;
      }
      if (exitCode !== 0 && exitCode !== null && stderr !== "") {
        const failure = classifyRemoteFailure({ code: exitCode, stderr, stdout: "" });
        this.send(stream, { type: "error", code: failure.serviceCode, message: failure.message });
      }
    };
    started.on("exit", (code: number | null) => {
      exitCode = code;
      report();
    });
    started.on("close", () => {
      report();
      this.endStream(stream, "the log command ended");
    });
  }

  private async runWinrmLogs(source: WinrmSource, name: string, stream: LogStream): Promise<void> {
    const client = this.winrmClient(source);
    let handle: WinrmStreamHandle | null = null;
    stream.cleanup.push(() => {
      const open = handle;
      if (open === null) client.close();
      else void open.close().catch(() => undefined);
    });
    const sink = this.lineSink(stream, (line) => line.trim() !== WINDOWS_HEARTBEAT);
    let stderr = "";
    try {
      handle = await client.stream(
        powershellCommand(windowsLogsScript(name, this.options.logTailLines)),
        {
          onStdout: (text) => {
            sink.write(text);
          },
          onStderr: (text) => {
            if (stderr.length < 8000) stderr += text;
          },
          onExit: (code) => {
            sink.end();
            const message = decodeClixml(stderr);
            if (code !== 0 && code !== null && message !== "") {
              const failure = classifyRemoteFailure({ code, stderr: message, stdout: "" });
              this.send(stream, {
                type: "error",
                code: failure.serviceCode,
                message: failure.message,
              });
            }
            this.endStream(stream, "the log command ended");
          },
          onError: (error) => {
            sink.end();
            const failure = this.fromWinrmError(error);
            const mapped =
              failure instanceof ServiceError
                ? failure
                : new ServiceError("remote_error", "The WinRM log stream failed.");
            this.send(stream, { type: "error", code: mapped.serviceCode, message: mapped.message });
            this.endStream(stream, "error");
          },
        },
      );
    } catch (error) {
      client.close();
      throw this.fromWinrmError(error);
    }
    if (isClosed(stream)) {
      void handle.close().catch(() => undefined);
      return;
    }
    this.send(stream, { type: "status", state: "streaming" });
  }

  private async runDockerLogs(
    source: Extract<Source, { kind: "docker" }>,
    name: string,
    stream: LogStream,
  ): Promise<void> {
    // The SSH connection (if any) must stay open for the whole stream, so do not use withSsh.
    let connection: SshConnection | null = null;
    let transport: DockerTransport;
    try {
      if (source.mode === "ssh") {
        connection = await this.connectSsh(source);
        const client = connection.client;
        stream.cleanup.push(() => {
          connection?.close();
        });
        if (stream.closed) return;
        transport = {
          type: "stream",
          open: async () => {
            try {
              return await openStreamLocal(client, source.socketPath);
            } catch {
              throw new ServiceError(
                "docker_unavailable",
                `Could not open ${source.socketPath} over SSH. Check that the SSH user may use Docker (docker group).`,
              );
            }
          },
        };
      } else {
        // Reuse the TLS setup by running inside withDocker and capturing the transport.
        transport = await this.withDocker(source, (t) => Promise.resolve(t));
      }
      const { data } = await dockerJson(
        transport,
        "GET",
        dockerPaths.inspect(name),
        this.dockerOptions(),
      );
      const { tty } = parseDockerInspect(data);
      const response = await dockerRequest(
        transport,
        "GET",
        dockerPaths.logs(name, this.options.logTailLines),
        this.options.commandTimeoutMs,
      );
      if ((response.statusCode ?? 0) >= 400) {
        response.resume();
        throw new DockerHttpError(
          response.statusCode ?? 502,
          `Docker answered HTTP ${String(response.statusCode)}`,
        );
      }
      stream.cleanup.push(() => {
        response.destroy();
      });
      if (stream.closed) return;
      this.send(stream, { type: "status", state: "streaming" });
      const sink = this.lineSink(stream);
      const decoder = tty ? null : new DockerFrameDecoder();
      response.on("data", (chunk: Buffer) => {
        if (decoder === null) sink.write(chunk.toString("utf8"));
        else for (const payload of decoder.push(chunk)) sink.write(payload.toString("utf8"));
      });
      response.on("end", () => {
        sink.end();
        this.endStream(stream, "the container's log stream ended (stopped?)");
      });
      response.on("error", () => {
        sink.end();
        this.endStream(stream, "the log stream was interrupted");
      });
    } catch (error) {
      throw this.fromDockerError(error);
    }
  }
}

/** Reads the flag through a call so the check after an await is not narrowed away. */
function isClosed(stream: { closed: boolean }): boolean {
  return stream.closed;
}
