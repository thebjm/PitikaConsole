import { Client } from "ssh2";
import type { ClientChannel, ConnectConfig, SFTPWrapper } from "ssh2";
import type { Duplex } from "node:stream";
import type { SshErrorCode } from "@pitikaconsole/shared";
import type { SshHop, SshPlan } from "./params.js";

export class SshConnectError extends Error {
  override readonly name = "SshConnectError";
  constructor(
    readonly code: SshErrorCode,
    message: string,
    readonly extra: { expected?: string; received?: string } = {},
  ) {
    super(message);
  }
}

export type HopRole = "target" | "jump";

/**
 * Decides whether to trust a host key. Resolves true to continue. To refuse with a specific
 * reason, throw an SshConnectError (it is reported instead of the generic handshake error).
 */
export type HostKeyVerifier = (hop: SshHop, role: HopRole, key: Buffer) => Promise<boolean>;

export interface ConnectOptions {
  verifyHostKey: HostKeyVerifier;
  /** TCP connect + handshake + authentication, per hop, excluding time spent in the prompt. */
  timeoutMs: number;
  /** Extra time allowed for a person to answer the host key prompt. */
  promptMs: number;
  onStatus?: (state: "connecting" | "authenticating", message: string) => void;
}

export interface SshConnection {
  client: Client;
  jump: Client | null;
  close(): void;
}

function authConfig(hop: SshHop): Partial<ConnectConfig> {
  if (hop.auth.type === "password") {
    return { password: hop.auth.password, tryKeyboard: true };
  }
  return {
    privateKey: hop.auth.privateKey,
    ...(hop.auth.passphrase === undefined ? {} : { passphrase: hop.auth.passphrase }),
  };
}

function describe(error: Error & { level?: string }, hop: SshHop): SshConnectError {
  if (error instanceof SshConnectError) return error;
  const level = error.level ?? "";
  if (level === "client-authentication") {
    return new SshConnectError(
      "auth_failed",
      `${hop.label}: authentication failed for user "${hop.username}". Check the credential.`,
    );
  }
  if (level === "client-timeout") {
    return new SshConnectError("timeout", `${hop.label}: timed out while connecting.`);
  }
  if (/parse privateKey|Unsupported key format|encrypted private key/i.test(error.message)) {
    return new SshConnectError(
      "config_invalid",
      `${hop.label}: the private key could not be read. Check the key and its passphrase.`,
    );
  }
  if (
    level === "client-socket" ||
    /ECONNREFUSED|EHOSTUNREACH|ENOTFOUND|ETIMEDOUT/.test(error.message)
  ) {
    return new SshConnectError(
      "connect_failed",
      `${hop.label}: could not connect (${error.message.replace(/\s+/g, " ").slice(0, 160)}).`,
    );
  }
  return new SshConnectError(
    "connect_failed",
    `${hop.label}: ${error.message.replace(/\s+/g, " ").slice(0, 200)}`,
  );
}

/** Connect and authenticate one hop. `sock` is the forwarded stream when going through a jump host. */
export function connectHop(
  hop: SshHop,
  role: HopRole,
  options: ConnectOptions,
  keepaliveMs: number,
  sock?: Duplex,
): Promise<Client> {
  return new Promise((resolve, reject) => {
    const client = new Client();
    let settled = false;
    let verifierError: SshConnectError | null = null;
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      client.end();
      reject(verifierError ?? describe(error, hop));
    };

    client.on("ready", () => {
      if (settled) return;
      settled = true;
      resolve(client);
    });
    client.on("error", fail);
    client.on("close", () => {
      fail(new Error("Connection closed during the handshake"));
    });
    client.on("handshake", () => {
      options.onStatus?.("authenticating", `Authenticating to ${hop.label} as ${hop.username}…`);
    });
    client.on("keyboard-interactive", (_name, _instructions, _lang, prompts, finish) => {
      // Servers that only offer keyboard-interactive still ask for the password this way.
      const password = hop.auth.type === "password" ? hop.auth.password : "";
      finish(prompts.map(() => password));
    });

    const config: ConnectConfig = {
      host: hop.host,
      port: hop.port,
      username: hop.username,
      readyTimeout: options.timeoutMs + options.promptMs,
      keepaliveInterval: keepaliveMs,
      keepaliveCountMax: 3,
      ...authConfig(hop),
      hostVerifier: (key: Buffer, verify: (valid: boolean) => void) => {
        options.verifyHostKey(hop, role, key).then(verify, (error: unknown) => {
          verifierError =
            error instanceof SshConnectError
              ? error
              : new SshConnectError("internal_error", "Host key check failed");
          verify(false);
        });
      },
      ...(sock === undefined ? {} : { sock }),
    };

    options.onStatus?.("connecting", `Connecting to ${hop.label}…`);
    try {
      client.connect(config);
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

function forwardOut(jump: Client, host: string, port: number): Promise<ClientChannel> {
  return new Promise((resolve, reject) => {
    jump.forwardOut("127.0.0.1", 0, host, port, (error, stream) => {
      if (error) reject(error);
      else resolve(stream);
    });
  });
}

/** Connect the whole plan: the jump host first (if any), then the target through it. */
export async function connectPlan(plan: SshPlan, options: ConnectOptions): Promise<SshConnection> {
  let jump: Client | null = null;
  try {
    let sock: Duplex | undefined;
    if (plan.jump !== null) {
      jump = await connectHop(plan.jump, "jump", options, plan.keepaliveMs);
      try {
        sock = await forwardOut(jump, plan.target.host, plan.target.port);
      } catch (error) {
        throw new SshConnectError(
          "connect_failed",
          `${plan.jump.label} could not reach ${plan.target.label}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
    const client = await connectHop(plan.target, "target", options, plan.keepaliveMs, sock);
    const jumpClient = jump;
    return {
      client,
      jump: jumpClient,
      close: () => {
        client.end();
        jumpClient?.end();
      },
    };
  } catch (error) {
    jump?.end();
    throw error;
  }
}

export function openShell(
  client: Client,
  term: string,
  cols: number,
  rows: number,
): Promise<ClientChannel> {
  return new Promise((resolve, reject) => {
    client.shell({ term, cols, rows }, (error, stream) => {
      if (error) reject(error);
      else resolve(stream);
    });
  });
}

export function openSftp(client: Client): Promise<SFTPWrapper> {
  return new Promise((resolve, reject) => {
    client.sftp((error, sftp) => {
      if (error) reject(error);
      else resolve(sftp);
    });
  });
}
