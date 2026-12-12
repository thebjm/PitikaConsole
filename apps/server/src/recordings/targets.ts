// Builds storage adapters from the saved target, with the server-side pieces they need
// (vault-backed credentials, trusted SSH host keys, smbclient detection). No secret ever leaves
// the server: SFTP/SMB credentials are read from the vault just before each operation.
import type { RecordingStorage } from "@pitikaconsole/shared";
import type { AuditEvent } from "../audit/audit-log.js";
import { SshConnectError, connectPlan } from "../ssh/connector.js";
import type { HopRole, SshConnection } from "../ssh/connector.js";
import type { HostKeyStore } from "../ssh/host-keys.js";
import { SshConfigError, attachSecrets, resolveSshPlan } from "../ssh/params.js";
import type { SecretReader, SshHop, SshInventoryView } from "../ssh/params.js";
import { VaultLockedError } from "../vault/vault.js";
import { SmbStorage } from "./smb.js";
import type { SmbClientDetector, SmbLogin } from "./smb.js";
import { LocalFolderStorage, SftpStorage, StagingStorage, StorageError } from "./storage.js";
import type { StorageAdapter } from "./storage.js";
import type { RecordingFileFormat } from "./service.js";

export interface StorageDeps {
  /** SSH recordings are written here first. */
  stagingDir: string | null;
  /** engine recordings land here (shared folder, server side). */
  remoteStagingDir: string | null;
  inventory: SshInventoryView;
  readSecret: SecretReader;
  isVaultLocked: () => boolean;
  hostKeys: Pick<HostKeyStore, "check" | "trust">;
  audit: (event: AuditEvent) => void;
  connectTimeoutMs: number;
  smbDetector: SmbClientDetector;
  smbclientPath: string;
  storageTimeoutMs: number;
}

const VAULT_LOCKED =
  "The vault is locked, so the storage login can't be read. It is used as soon as an admin unlocks their vault.";

function connectionLabel(deps: StorageDeps, connectionId: string): string {
  try {
    const connection = deps.inventory.getConnection(connectionId);
    const device = deps.inventory.getDevice(connection.deviceId);
    return `${device.name} (${device.host}:${String(connection.port)})`;
  } catch {
    return "deleted connection";
  }
}

/**
 * Open an SSH connection for SFTP storage. Only host keys already trusted pass, except a key
 * whose fingerprint an admin has just approved (`approveFingerprint`), which is then trusted and
 * audited — the same trust-on-first-use rule as the SSH terminal.
 */
export async function connectForStorage(
  deps: StorageDeps,
  connectionId: string,
  approveFingerprint?: string,
): Promise<SshConnection> {
  let connection;
  try {
    connection = deps.inventory.getConnection(connectionId);
  } catch {
    throw new StorageError(
      "config_invalid",
      "The SFTP connection no longer exists. Pick another one.",
    );
  }
  let planRef;
  try {
    planRef = resolveSshPlan(deps.inventory, connection);
  } catch (error) {
    if (error instanceof SshConfigError) throw new StorageError("config_invalid", error.message);
    throw error;
  }
  if (deps.isVaultLocked()) throw new StorageError("vault_locked", VAULT_LOCKED);
  let plan;
  try {
    plan = attachSecrets(deps.inventory, planRef, deps.readSecret);
  } catch (error) {
    if (error instanceof VaultLockedError) throw new StorageError("vault_locked", VAULT_LOCKED);
    throw error;
  }
  // Set by the verify callback; a holder object keeps TypeScript from narrowing it to null.
  const seen: {
    key: { host: string; port: number; algorithm: string; fingerprint: string } | null;
  } = { key: null };
  const verifyHostKey = (hop: SshHop, role: HopRole, key: Buffer): Promise<boolean> => {
    const check = deps.hostKeys.check(hop.host, hop.port, key);
    if (check.status === "trusted") return Promise.resolve(true);
    if (check.status === "mismatch") {
      deps.audit({
        action: "hostkey.mismatch",
        result: "failure",
        deviceId: hop.deviceId,
        protocol: "ssh",
        target: `${hop.host}:${String(hop.port)}`,
        detail: {
          role,
          expected: check.record.fingerprint,
          received: check.fingerprint,
          via: "recording-storage",
        },
      });
      return Promise.reject(
        new SshConnectError(
          "hostkey_mismatch",
          `The host key of ${hop.label} has CHANGED since it was first trusted, so the connection was refused. If the change is expected, an admin can forget the old key under Sessions → Known host keys.`,
        ),
      );
    }
    if (approveFingerprint !== undefined && check.fingerprint === approveFingerprint) {
      deps.hostKeys.trust(hop.host, hop.port, key, hop.deviceId);
      deps.audit({
        action: "hostkey.trust",
        result: "success",
        deviceId: hop.deviceId,
        protocol: "ssh",
        target: `${hop.host}:${String(hop.port)}`,
        detail: {
          role,
          fingerprint: check.fingerprint,
          algorithm: check.algorithm,
          via: "recording-storage",
        },
      });
      return Promise.resolve(true);
    }
    seen.key = {
      host: hop.host,
      port: hop.port,
      algorithm: check.algorithm,
      fingerprint: check.fingerprint,
    };
    return Promise.reject(
      new SshConnectError("hostkey_rejected", `The host key of ${hop.label} is not trusted yet.`),
    );
  };
  try {
    return await connectPlan(plan, {
      verifyHostKey,
      timeoutMs: deps.connectTimeoutMs,
      promptMs: 0,
    });
  } catch (error) {
    if (error instanceof SshConnectError) {
      if (error.code === "hostkey_rejected" && seen.key !== null) {
        const key = seen.key;
        throw new StorageError(
          "hostkey_unknown",
          `The host key of ${key.host}:${String(key.port)} is not trusted yet. Compare the fingerprint ${key.algorithm} ${key.fingerprint} with the server's, then choose “Trust this key”.`,
          key,
        );
      }
      const map: Partial<Record<string, NonNullable<StorageError["code"]>>> = {
        hostkey_mismatch: "hostkey_mismatch",
        auth_failed: "auth_failed",
        timeout: "unreachable",
        connect_failed: "unreachable",
        config_invalid: "config_invalid",
        vault_locked: "vault_locked",
      };
      throw new StorageError(map[error.code] ?? "failed", error.message);
    }
    throw error;
  }
}

function smbLogin(deps: StorageDeps, credentialId: string): SmbLogin {
  let credential;
  try {
    credential = deps.inventory.getCredential(credentialId);
  } catch {
    throw new StorageError(
      "config_invalid",
      "The SMB credential no longer exists. Pick another one.",
    );
  }
  if (credential.secretType !== "password") {
    throw new StorageError("config_invalid", "SMB needs a password credential (with a username).");
  }
  if (credential.username === null || credential.username.trim() === "") {
    throw new StorageError(
      "config_invalid",
      "The SMB credential has no username. Add one to the credential.",
    );
  }
  if (deps.isVaultLocked()) throw new StorageError("vault_locked", VAULT_LOCKED);
  try {
    return { username: credential.username, password: deps.readSecret(credentialId).secret };
  } catch (error) {
    if (error instanceof VaultLockedError) throw new StorageError("vault_locked", VAULT_LOCKED);
    throw error;
  }
}

/** The adapter for a saved target. `format` picks the staging folder for "staging" targets. */
export function storageAdapter(
  deps: StorageDeps,
  storage: RecordingStorage,
  options: { format?: RecordingFileFormat; approveFingerprint?: string } = {},
): StorageAdapter {
  switch (storage.type) {
    case "staging":
      return new StagingStorage(
        options.format === "remote" ? deps.remoteStagingDir : deps.stagingDir,
      );
    case "local":
      return new LocalFolderStorage(storage.path);
    case "sftp":
      return new SftpStorage({
        connectionId: storage.connectionId,
        path: storage.path,
        connectionLabel: connectionLabel(deps, storage.connectionId),
        connect: () => connectForStorage(deps, storage.connectionId, options.approveFingerprint),
      });
    case "smb":
      return new SmbStorage({
        host: storage.host,
        port: storage.port,
        share: storage.share,
        folder: storage.folder,
        domain: storage.domain,
        encrypt: storage.encrypt,
        binary: deps.smbclientPath,
        timeoutMs: deps.storageTimeoutMs,
        detector: deps.smbDetector,
        login: () => smbLogin(deps, storage.credentialId),
      });
  }
}

/** Label for a target, for the recordings table (no secrets). */
export function storageLabel(deps: StorageDeps, storage: RecordingStorage): string {
  return storageAdapter(deps, storage).label;
}
