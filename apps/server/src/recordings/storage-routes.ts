import type { FastifyPluginCallback } from "fastify";
import {
  API_ROUTES,
  StorageBrowseRequestSchema,
  StorageTargetRequestSchema,
  StorageTrustHostKeyRequestSchema,
} from "@pitikaconsole/shared";
import type { RecordingStorage, StorageCheckResult } from "@pitikaconsole/shared";
import type { AppContext } from "../context.js";
import { assertSharedVaultAccess, auditFor, parse, requireRole } from "../context.js";
import { HttpError } from "../lib/errors.js";
import { StorageError, browseLocal, failedCheck } from "./storage.js";
import { connectForStorage, storageAdapter } from "./targets.js";

const STATUS: Record<NonNullable<StorageCheckResult["code"]>, number> = {
  not_found: 404,
  not_a_folder: 400,
  permission: 403,
  unreachable: 502,
  auth_failed: 502,
  hostkey_unknown: 409,
  hostkey_mismatch: 409,
  vault_locked: 423,
  smb_missing: 501,
  encryption: 502,
  config_invalid: 400,
  failed: 502,
};

export function storageHttpError(error: unknown): unknown {
  if (error instanceof StorageError) {
    return new HttpError(STATUS[error.code], `storage_${error.code}`, error.message);
  }
  return error;
}

/** Save-time sanity check of a target's references (the full check is the "Test" button). */
export function validateStorageRefs(ctx: AppContext, storage: RecordingStorage): void {
  if (storage.type === "sftp") {
    let protocol: string;
    try {
      protocol = ctx.inventory.getConnection(storage.connectionId).protocol;
    } catch {
      throw new HttpError(400, "storage_config_invalid", "That SFTP connection does not exist.");
    }
    if (protocol !== "ssh") {
      throw new HttpError(400, "storage_config_invalid", "SFTP storage needs an SSH connection.");
    }
  }
  if (storage.type === "smb") {
    let credential;
    try {
      credential = ctx.inventory.getCredential(storage.credentialId);
    } catch {
      throw new HttpError(400, "storage_config_invalid", "That SMB credential does not exist.");
    }
    if (credential.secretType !== "password" || credential.username === null) {
      throw new HttpError(
        400,
        "storage_config_invalid",
        "SMB storage needs a password credential with a username.",
      );
    }
  }
}

/**
 * Recording storage tools for the Recordings panel (admins only): test a target, create its
 * folder, browse folders on this server, and trust an SFTP server's host key after the admin has
 * compared the fingerprint. No route returns or accepts a secret; credentials are vault ids.
 */
export const recordingStorageRoutes: FastifyPluginCallback<{ ctx: AppContext }> = (
  app,
  { ctx },
  done,
) => {
  const admin = { preHandler: requireRole(ctx, "admin") };
  const base = API_ROUTES.recordingStorage;

  app.post(`${base}/check`, admin, async (request) => {
    const { target } = parse(StorageTargetRequestSchema, request.body);
    // SMB storage logs in with a shared credential: shared vault access needed.
    if (target.type === "smb") assertSharedVaultAccess(ctx, request);
    if (target.type !== "staging" && target.type !== "local") validateStorageRefs(ctx, target);
    const adapter = storageAdapter(ctx.storageDeps, target);
    try {
      return await adapter.check();
    } catch (error) {
      return failedCheck(adapter.label, error);
    }
  });

  app.post(`${base}/mkdir`, admin, async (request) => {
    const { target } = parse(StorageTargetRequestSchema, request.body);
    // SMB storage logs in with a shared credential: shared vault access needed.
    if (target.type === "smb") assertSharedVaultAccess(ctx, request);
    if (target.type !== "staging" && target.type !== "local") validateStorageRefs(ctx, target);
    const adapter = storageAdapter(ctx.storageDeps, target);
    let result: StorageCheckResult;
    try {
      await adapter.mkdir();
      result = await adapter.check();
    } catch (error) {
      result = failedCheck(adapter.label, error);
    }
    auditFor(
      ctx,
      request,
    )({
      action: "recording.storage.mkdir",
      result: result.ok ? "success" : "failure",
      target: adapter.label,
      detail: { type: target.type, ...(result.ok ? {} : { error: result.message }) },
    });
    return result;
  });

  app.post(`${base}/browse`, admin, async (request) => {
    const { path } = parse(StorageBrowseRequestSchema, request.body ?? {});
    try {
      return await browseLocal(path, ctx.config.recordingDir ?? "/");
    } catch (error) {
      throw storageHttpError(error);
    }
  });

  app.post(`${base}/trust-host-key`, admin, async (request) => {
    const { connectionId, fingerprint } = parse(StorageTrustHostKeyRequestSchema, request.body);
    try {
      const connection = await connectForStorage(ctx.storageDeps, connectionId, fingerprint);
      connection.close();
    } catch (error) {
      if (error instanceof StorageError && error.code === "hostkey_unknown") {
        // The server presented a different key than the one the admin approved.
        throw new HttpError(
          409,
          "storage_hostkey_changed",
          `The server's key is ${error.hostKey?.fingerprint ?? "different"}, not the one you approved. Check again before trusting it.`,
        );
      }
      throw storageHttpError(error);
    }
    auditFor(
      ctx,
      request,
    )({
      action: "recording.storage.trust",
      result: "success",
      target: `connection:${connectionId}`,
      detail: { fingerprint },
    });
    return { ok: true as const };
  });

  done();
};
