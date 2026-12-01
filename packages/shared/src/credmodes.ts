import { z } from "zod";
import { IdSchema, PasswordSchema, TimestampSchema } from "./domain.js";

// Personal vaults, per-connection sign-in, vault password resets and the vault recovery key.

export const PersonalSecretTypeSchema = z.enum(["password", "key"]);
export type PersonalSecretType = z.infer<typeof PersonalSecretTypeSchema>;

/** Metadata only: secrets are write-only and only ever decrypted for the owner's own sessions. */
export const PersonalCredentialSchema = z.object({
  id: IdSchema,
  label: z.string(),
  username: z.string().nullable(),
  secretType: PersonalSecretTypeSchema,
  hasPassphrase: z.boolean(),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});
export type PersonalCredential = z.infer<typeof PersonalCredentialSchema>;

export const PersonalCredentialListSchema = z.object({
  items: z.array(PersonalCredentialSchema),
});

const SecretValueSchema = z
  .string()
  .min(1)
  .max(64 * 1024);

export const CreatePersonalCredentialRequestSchema = z
  .object({
    label: z.string().trim().min(1).max(128),
    username: z.string().trim().max(256).nullable().default(null),
    secretType: PersonalSecretTypeSchema.default("password"),
    secret: SecretValueSchema,
    passphrase: SecretValueSchema.optional(),
  })
  .refine((value) => value.passphrase === undefined || value.secretType === "key", {
    error: "A passphrase only applies to private keys",
    path: ["passphrase"],
  });
export type CreatePersonalCredentialRequest = z.input<typeof CreatePersonalCredentialRequestSchema>;

export const UpdatePersonalCredentialRequestSchema = z
  .object({
    label: z.string().trim().min(1).max(128).optional(),
    username: z.string().trim().max(256).nullable().optional(),
    secretType: PersonalSecretTypeSchema.optional(),
    secret: SecretValueSchema.optional(),
    passphrase: SecretValueSchema.nullable().optional(),
  })
  .refine((value) => Object.values(value).some((field) => field !== undefined), {
    error: "Nothing to update",
  });
export type UpdatePersonalCredentialRequest = z.input<typeof UpdatePersonalCredentialRequestSchema>;

/** Create a personal vault (users who have no master password yet). */
export const CreatePersonalVaultRequestSchema = z.object({ masterPassword: PasswordSchema });
export type CreatePersonalVaultRequest = z.infer<typeof CreatePersonalVaultRequestSchema>;

/** Which personal login you use for a "personal" connection (null forgets the choice). */
export const PersonalConnectionLoginSchema = z.object({
  connectionId: IdSchema,
  credentialId: IdSchema.nullable(),
});
export type PersonalConnectionLogin = z.infer<typeof PersonalConnectionLoginSchema>;

export const PersonalConnectionLoginListSchema = z.object({
  items: z.array(z.object({ connectionId: IdSchema, credentialId: IdSchema })),
});

/**
 * 409 `login_required`: the connection needs a login typed in (or a personal one picked) before
 * it can open. `reason` says why; `username` is a hint to pre-fill (AD sign-in name).
 */
export const LoginRequiredReasonSchema = z.enum([
  "ask",
  "ad_password_missing",
  "ad_not_directory_user",
  "personal_not_chosen",
]);
export type LoginRequiredReason = z.infer<typeof LoginRequiredReasonSchema>;

export const LoginRequiredDetailSchema = z.object({
  reason: LoginRequiredReasonSchema,
  username: z.string().nullable(),
  /** The connection lets the user pick from their personal vault. */
  personal: z.boolean(),
});
export type LoginRequiredDetail = z.infer<typeof LoginRequiredDetailSchema>;

/** The service panel's sign-in for "ask"/"ad" connections: held in memory until sign-out. */
export const ConnectionSignInRequestSchema = z.object({
  username: z.string().trim().min(1).max(256),
  password: z.string().min(1).max(4096),
});
export type ConnectionSignInRequest = z.infer<typeof ConnectionSignInRequestSchema>;

// ───────────── Vault password reset and the recovery key ─────────────

export const ResetVaultPasswordRequestSchema = z.object({
  /** With the recovery key the person's personal credentials are kept. */
  recoveryKey: z.string().trim().min(10).max(200).optional(),
  /**
   * Without the recovery key (or when it does not cover this person yet) their personal vault is
   * emptied: the caller must confirm by typing the username.
   */
  confirmEmpty: z.string().max(64).optional(),
});
export type ResetVaultPasswordRequest = z.infer<typeof ResetVaultPasswordRequestSchema>;

export const ResetVaultPasswordResponseSchema = z.object({
  temporaryMasterPassword: z.string().min(16),
  personalKept: z.boolean(),
  personalRemoved: z.number().int().nonnegative(),
  shared: z.enum(["kept", "removed", "none"]),
});
export type ResetVaultPasswordResponse = z.infer<typeof ResetVaultPasswordResponseSchema>;

export const RecoveryKeyStatusSchema = z.object({
  exists: z.boolean(),
  createdAt: TimestampSchema.nullable(),
  createdBy: z.string().nullable(),
  personalCovered: z.number().int().nonnegative(),
  personalTotal: z.number().int().nonnegative(),
  sharedCovered: z.boolean(),
});
export type RecoveryKeyStatus = z.infer<typeof RecoveryKeyStatusSchema>;

export const CreateRecoveryKeyResponseSchema = z.object({
  /** Shown once. Print it or store it offline; the server keeps only its public half. */
  recoveryKey: z.string(),
  status: RecoveryKeyStatusSchema,
});
export type CreateRecoveryKeyResponse = z.infer<typeof CreateRecoveryKeyResponseSchema>;

/** The superuser forgot their own master password: unlock with the recovery key. */
export const RecoverVaultRequestSchema = z.object({
  recoveryKey: z.string().trim().min(10).max(200),
  newMasterPassword: PasswordSchema,
  /** Their personal vault is not covered by this key: go on and empty it. */
  allowEmptyPersonal: z.boolean().optional(),
});
export type RecoverVaultRequest = z.infer<typeof RecoverVaultRequestSchema>;
