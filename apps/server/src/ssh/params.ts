import { ConnectionOptionsSchemas, JumpHostSchema } from "@pitikaconsole/shared";
import type { Connection, Credential, Device, JumpHost } from "@pitikaconsole/shared";

/** A problem with the saved connection itself; reported to the user as-is (no secrets in it). */
export class SshConfigError extends Error {
  override readonly name = "SshConfigError";
}

/** One SSH hop before secrets are attached: what to connect to and which credential to use. */
export interface SshHopRef {
  host: string;
  port: number;
  username: string;
  credentialId: string;
  /** Inventory device this hop belongs to (null for an inline jump host). */
  deviceId: string | null;
  /** For messages and the audit log, e.g. "pitika-host (192.168.1.129:22)". */
  label: string;
}

export interface SshPlanRef {
  target: SshHopRef;
  jump: SshHopRef | null;
  term: string;
  keepaliveMs: number;
}

export type SshAuth =
  | { type: "password"; password: string }
  | { type: "key"; privateKey: string; passphrase: string | undefined };

export interface SshHop extends Omit<SshHopRef, "credentialId"> {
  auth: SshAuth;
}

export interface SshPlan {
  target: SshHop;
  jump: SshHop | null;
  term: string;
  keepaliveMs: number;
}

/** Read access to the inventory the builder needs (kept narrow so it is easy to fake in tests). */
export interface SshInventoryView {
  getConnection(id: string): Connection;
  getDevice(id: string): Device;
  getCredential(id: string): Credential;
  /** RDP domain carried by an in-memory sign-in login (signin/memory.ts). */
  credentialDomain?(id: string): string | null;
}

export type SecretReader = (credentialId: string) => {
  secret: string;
  passphrase: string | null;
};

function hopLabel(name: string | null, host: string, port: number): string {
  const address = host.includes(":") ? `[${host}]:${String(port)}` : `${host}:${String(port)}`;
  return name === null ? address : `${name} (${address})`;
}

function credentialFor(
  view: SshInventoryView,
  credentialId: string | null | undefined,
  what: string,
): Credential {
  if (credentialId === null || credentialId === undefined) {
    throw new SshConfigError(`${what} has no saved credential. Pick one on the connection first.`);
  }
  let credential: Credential;
  try {
    credential = view.getCredential(credentialId);
  } catch {
    throw new SshConfigError(`${what} uses a credential that no longer exists.`);
  }
  if (credential.secretType === "token") {
    throw new SshConfigError(
      `${what} uses a token credential. SSH needs a password or a private key.`,
    );
  }
  return credential;
}

function usernameFor(credential: Credential, override: string | undefined, what: string): string {
  const username = override ?? credential.username ?? "";
  if (username.trim() === "") {
    throw new SshConfigError(`${what}: the credential "${credential.label}" has no username.`);
  }
  return username.trim();
}

function resolveJump(
  view: SshInventoryView,
  jump: JumpHost,
  targetConnectionId: string,
): SshHopRef {
  if ("connectionId" in jump) {
    if (jump.connectionId === targetConnectionId) {
      throw new SshConfigError("A connection cannot be its own jump host.");
    }
    let connection: Connection;
    try {
      connection = view.getConnection(jump.connectionId);
    } catch {
      throw new SshConfigError("The jump host connection no longer exists.");
    }
    if (connection.protocol !== "ssh") {
      throw new SshConfigError("The jump host must be an SSH connection.");
    }
    const options = ConnectionOptionsSchemas.ssh.safeParse(connection.options);
    if (options.success && options.data.jumpHost !== undefined) {
      throw new SshConfigError(
        "The jump host has its own jump host. Only one hop is supported; chain them in order instead.",
      );
    }
    const device = view.getDevice(connection.deviceId);
    const credential = credentialFor(view, connection.credentialId, "The jump host");
    return {
      host: device.host,
      port: connection.port,
      username: usernameFor(credential, undefined, "The jump host"),
      credentialId: credential.id,
      deviceId: device.id,
      label: hopLabel(device.name, device.host, connection.port),
    };
  }
  const credential = credentialFor(view, jump.credentialId, "The jump host");
  return {
    host: jump.host,
    port: jump.port,
    username: usernameFor(credential, jump.username, "The jump host"),
    credentialId: credential.id,
    deviceId: null,
    label: hopLabel(null, jump.host, jump.port),
  };
}

/**
 * Validate a saved SSH connection and work out every hop, without touching secrets. Called when
 * a session is requested, so configuration mistakes surface before any network traffic.
 */
export function resolveSshPlan(view: SshInventoryView, connection: Connection): SshPlanRef {
  if (connection.protocol !== "ssh") {
    throw new SshConfigError(`This is a ${connection.protocol} connection, not SSH.`);
  }
  const options = ConnectionOptionsSchemas.ssh.safeParse(connection.options);
  if (!options.success) {
    throw new SshConfigError("The connection's SSH options are invalid. Edit and save it again.");
  }
  const device = view.getDevice(connection.deviceId);
  const credential = credentialFor(view, connection.credentialId, "This connection");
  let jump: SshHopRef | null = null;
  if (options.data.jumpHost !== undefined) {
    const parsedJump = JumpHostSchema.safeParse(options.data.jumpHost);
    if (!parsedJump.success) throw new SshConfigError("The jump host settings are invalid.");
    jump = resolveJump(view, parsedJump.data, connection.id);
  }
  return {
    target: {
      host: device.host,
      port: connection.port,
      username: usernameFor(credential, undefined, "This connection"),
      credentialId: credential.id,
      deviceId: device.id,
      label: hopLabel(device.name, device.host, connection.port),
    },
    jump,
    term: options.data.term,
    keepaliveMs: options.data.keepaliveSeconds * 1000,
  };
}

function hopWithSecret(view: SshInventoryView, hop: SshHopRef, readSecret: SecretReader): SshHop {
  const credential = view.getCredential(hop.credentialId);
  const { secret, passphrase } = readSecret(hop.credentialId);
  const rest: Omit<SshHopRef, "credentialId"> & { credentialId?: string } = { ...hop };
  delete rest.credentialId;
  const auth: SshAuth =
    credential.secretType === "key"
      ? { type: "key", privateKey: secret, passphrase: passphrase ?? undefined }
      : { type: "password", password: secret };
  return { ...rest, auth };
}

/** Attach decrypted secrets just before connecting. The result must stay on the server. */
export function attachSecrets(
  view: SshInventoryView,
  plan: SshPlanRef,
  readSecret: SecretReader,
): SshPlan {
  return {
    target: hopWithSecret(view, plan.target, readSecret),
    jump: plan.jump === null ? null : hopWithSecret(view, plan.jump, readSecret),
    term: plan.term,
    keepaliveMs: plan.keepaliveMs,
  };
}
