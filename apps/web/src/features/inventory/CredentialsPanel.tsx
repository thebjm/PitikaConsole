import { useState } from "react";
import type { SyntheticEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { SecretTypeSchema } from "@pitikaconsole/shared";
import type { Credential, SecretType } from "@pitikaconsole/shared";
import { Button, ErrorText, SelectField, TextArea, TextField } from "../../components/ui";
import { apiClient, queryKeys } from "../../lib/api";
import { useSharedCredentials, useSharedVaultUnlocked } from "../../lib/sharedCredentials";
import { ConfirmDeleteDialog } from "../../components/ConfirmDeleteDialog";
import { UnlockVaultDialog } from "../vault/VaultBanner";
import { useHasRole, useSharedVaultAccess } from "../../lib/session";

const SECRET_LABEL: Record<SecretType, string> = {
  password: "Password",
  key: "Private key",
  token: "Token",
};

/**
 * Credential form. Secrets are write-only: the server never sends them back, so editing shows
 * empty secret fields that replace the stored value only when filled in.
 */
function CredentialForm({
  initial,
  vaultLocked,
  onDone,
}: {
  initial?: Credential;
  vaultLocked: boolean;
  onDone: () => void;
}) {
  const queryClient = useQueryClient();
  const [label, setLabel] = useState(initial?.label ?? "");
  const [username, setUsername] = useState(initial?.username ?? "");
  const [secretType, setSecretType] = useState<SecretType>(initial?.secretType ?? "password");
  const [secret, setSecret] = useState("");
  const [passphrase, setPassphrase] = useState("");
  const [removePassphrase, setRemovePassphrase] = useState(false);

  const save = useMutation({
    mutationFn: () => {
      const user = username.trim() === "" ? null : username.trim();
      if (!initial) {
        return apiClient.createCredential({
          label,
          username: user,
          secretType,
          secret,
          ...(secretType === "key" && passphrase !== "" ? { passphrase } : {}),
        });
      }
      return apiClient.updateCredential(initial.id, {
        label,
        username: user,
        secretType,
        ...(secret !== "" ? { secret } : {}),
        ...(secretType === "key" && passphrase !== "" ? { passphrase } : {}),
        ...((removePassphrase || secretType !== "key") && initial.hasPassphrase
          ? { passphrase: null }
          : {}),
      });
    },
    onSuccess: () => {
      setSecret("");
      setPassphrase("");
      void queryClient.invalidateQueries({ queryKey: queryKeys.credentials });
      onDone();
    },
  });

  const changingSecret = !initial || secret !== "" || passphrase !== "";
  const submit = (event: SyntheticEvent) => {
    event.preventDefault();
    save.mutate();
  };
  const SecretInput = secretType === "key" ? TextArea : TextField;

  return (
    <form
      onSubmit={submit}
      className="space-y-3 rounded-lg border border-slate-200 p-4 dark:border-slate-800"
      aria-label={initial ? `Edit ${initial.label}` : "New credential"}
    >
      <div className="grid gap-3 sm:grid-cols-3">
        <TextField
          label="Label"
          value={label}
          onChange={(e) => {
            setLabel(e.target.value);
          }}
          required
          placeholder="root@pve"
        />
        <TextField
          label="Username"
          value={username}
          onChange={(e) => {
            setUsername(e.target.value);
          }}
          autoComplete="off"
        />
        <SelectField
          label="Type"
          value={secretType}
          onChange={(e) => {
            setSecretType(SecretTypeSchema.parse(e.target.value));
          }}
        >
          {SecretTypeSchema.options.map((type) => (
            <option key={type} value={type}>
              {SECRET_LABEL[type]}
            </option>
          ))}
        </SelectField>
      </div>
      <SecretInput
        label={
          initial
            ? `New ${SECRET_LABEL[secretType].toLowerCase()} (leave empty to keep the stored one)`
            : SECRET_LABEL[secretType]
        }
        type={secretType === "key" ? undefined : "password"}
        autoComplete="new-password"
        value={secret}
        onChange={(e) => {
          setSecret(e.target.value);
        }}
        required={!initial}
        disabled={vaultLocked}
        className={secretType === "key" ? "font-mono" : ""}
      />
      {secretType === "key" ? (
        <div className="space-y-2">
          <TextField
            label="Key passphrase (optional)"
            type="password"
            autoComplete="new-password"
            value={passphrase}
            onChange={(e) => {
              setPassphrase(e.target.value);
            }}
            disabled={vaultLocked}
          />
          {initial?.hasPassphrase ? (
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={removePassphrase}
                onChange={(e) => {
                  setRemovePassphrase(e.target.checked);
                }}
              />
              Remove the stored passphrase
            </label>
          ) : null}
        </div>
      ) : null}
      {vaultLocked ? (
        <p className="text-xs text-amber-700 dark:text-amber-400">
          The vault is locked: unlock it with your own master password to add or replace secrets.
        </p>
      ) : null}
      <ErrorText error={save.error} />
      <div className="flex gap-2">
        <Button
          type="submit"
          variant="primary"
          disabled={save.isPending || (vaultLocked && changingSecret)}
        >
          {save.isPending ? "Saving…" : initial ? "Save" : "Add credential"}
        </Button>
        <Button onClick={onDone}>Cancel</Button>
      </div>
    </form>
  );
}

export function CredentialsPanel() {
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState<string | null>(null); // a credential id, "new", or null;
  const [deleting, setDeleting] = useState<Credential | null>(null);
  const [unlockOpen, setUnlockOpen] = useState(false);
  const credentials = useSharedCredentials();
  const unlocked = useSharedVaultUnlocked();
  const remove = useMutation({
    mutationFn: (id: string) => apiClient.deleteCredential(id),
    onSuccess: () => {
      setDeleting(null);
      void queryClient.invalidateQueries({ queryKey: queryKeys.credentials });
      void queryClient.invalidateQueries({ queryKey: queryKeys.allDevices });
    },
  });
  // Shared credentials ("Shared password" sign-in): admins with shared vault access manage them,
  // and only while the shared vault is unlocked in this session.
  const sharedAccess = useSharedVaultAccess();
  const canManage = useHasRole("admin") && sharedAccess && unlocked;

  if (!sharedAccess) {
    return (
      <div className="h-full overflow-y-auto p-6 text-slate-800 dark:text-slate-200">
        <h1 className="mb-4 text-lg font-semibold">Shared credentials</h1>
        <p className="max-w-prose text-sm text-slate-600 dark:text-slate-400">
          You don&apos;t have shared vault access, so the shared credentials are not available to
          you. Only the superuser can give it. Your own logins are under My credentials.
        </p>
      </div>
    );
  }

  if (!unlocked) {
    // Locked (by hand, auto-lock or a restart): nothing is listed and nothing can be changed.
    return (
      <div className="h-full overflow-y-auto p-6 text-slate-800 dark:text-slate-200">
        <h1 className="mb-4 text-lg font-semibold">Shared credentials</h1>
        <div
          className="flex max-w-prose flex-wrap items-center gap-3 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200"
          data-testid="shared-credentials-locked"
        >
          <span>The vault is locked. Unlock it to see or manage shared credentials.</span>
          <Button
            className="ml-auto py-0.5"
            onClick={() => {
              setUnlockOpen(true);
            }}
          >
            Unlock
          </Button>
        </div>
        <UnlockVaultDialog
          open={unlockOpen}
          onClose={() => {
            setUnlockOpen(false);
          }}
        />
      </div>
    );
  }

  return (
    <div className="h-full overflow-y-auto p-6 text-slate-800 dark:text-slate-200">
      <div className="mb-4 flex items-center gap-3">
        <h1 className="text-lg font-semibold">Shared credentials</h1>
        {canManage ? (
          <Button
            variant="primary"
            className="ml-auto"
            onClick={() => {
              setEditing("new");
            }}
            disabled={editing === "new"}
          >
            New credential
          </Button>
        ) : null}
      </div>
      <p className="mb-4 max-w-prose text-xs text-slate-500">
        Secrets are encrypted in the shared vault and never sent back to the browser. Connections
        set to &quot;Sign in with: Shared password&quot; use them on the server side: people can
        connect with them but never see them.{" "}
        {canManage
          ? "Only admins and the superuser with shared vault access can add, change or delete them."
          : "Only admins and the superuser with shared vault access can add, change or delete them. Your own logins go under My credentials."}
      </p>
      {editing === "new" ? (
        <div className="mb-4">
          <CredentialForm
            vaultLocked={false}
            onDone={() => {
              setEditing(null);
            }}
          />
        </div>
      ) : null}
      <ErrorText error={credentials.error} />
      {credentials.data?.length === 0 ? (
        <p className="text-sm text-slate-500">No credentials yet.</p>
      ) : null}
      <ul className="space-y-2">
        {credentials.data?.map((credential) =>
          editing === credential.id ? (
            <li key={credential.id}>
              <CredentialForm
                initial={credential}
                vaultLocked={false}
                onDone={() => {
                  setEditing(null);
                }}
              />
            </li>
          ) : (
            <li
              key={credential.id}
              className="flex flex-wrap items-center gap-3 rounded-lg border border-slate-200 px-3 py-2 text-sm dark:border-slate-800"
            >
              <span className="font-medium">{credential.label}</span>
              <span className="text-slate-500">{credential.username ?? "no username"}</span>
              <span className="rounded bg-slate-100 px-1.5 text-xs dark:bg-slate-800">
                {SECRET_LABEL[credential.secretType]}
              </span>
              {credential.hasPassphrase ? (
                <span className="text-xs text-slate-500">+ passphrase</span>
              ) : null}
              {canManage ? (
                <span className="ml-auto flex gap-1">
                  <Button
                    variant="ghost"
                    onClick={() => {
                      setEditing(credential.id);
                    }}
                  >
                    Edit
                  </Button>
                  <Button
                    variant="ghost"
                    onClick={() => {
                      remove.reset();
                      setDeleting(credential);
                    }}
                  >
                    Delete
                  </Button>
                </span>
              ) : null}
            </li>
          ),
        )}
      </ul>
      {deleting !== null ? (
        <ConfirmDeleteDialog
          key={deleting.id}
          name={deleting.label}
          title={`Delete ${deleting.label}?`}
          pending={remove.isPending}
          error={remove.error}
          onConfirm={() => {
            remove.mutate(deleting.id);
          }}
          onClose={() => {
            setDeleting(null);
          }}
        >
          <p>
            This permanently deletes the shared credential. Connections using it will have no
            credential until someone picks another one. It cannot be undone.
          </p>
        </ConfirmDeleteDialog>
      ) : null}
    </div>
  );
}
