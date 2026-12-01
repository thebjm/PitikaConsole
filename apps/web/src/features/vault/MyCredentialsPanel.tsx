import { useState } from "react";
import type { SyntheticEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { PersonalSecretTypeSchema } from "@pitikaconsole/shared";
import type { PersonalCredential, PersonalSecretType } from "@pitikaconsole/shared";
import { Button, ErrorText, SelectField, TextArea, TextField } from "../../components/ui";
import { apiClient, queryKeys } from "../../lib/api";
import { ConfirmDeleteDialog } from "../../components/ConfirmDeleteDialog";
import { CreatePersonalVaultForm } from "./CreatePersonalVaultForm";
import { UnlockVaultDialog } from "./VaultBanner";

const SECRET_LABEL: Record<PersonalSecretType, string> = {
  password: "Password",
  key: "Private key",
};

function PersonalCredentialForm({
  initial,
  onDone,
}: {
  initial?: PersonalCredential;
  onDone: () => void;
}) {
  const queryClient = useQueryClient();
  const [label, setLabel] = useState(initial?.label ?? "");
  const [username, setUsername] = useState(initial?.username ?? "");
  const [secretType, setSecretType] = useState<PersonalSecretType>(
    initial?.secretType ?? "password",
  );
  const [secret, setSecret] = useState("");
  const [passphrase, setPassphrase] = useState("");
  const save = useMutation({
    mutationFn: () => {
      const user = username.trim() === "" ? null : username.trim();
      if (!initial) {
        return apiClient.createPersonalCredential({
          label,
          username: user,
          secretType,
          secret,
          ...(secretType === "key" && passphrase !== "" ? { passphrase } : {}),
        });
      }
      return apiClient.updatePersonalCredential(initial.id, {
        label,
        username: user,
        secretType,
        ...(secret !== "" ? { secret } : {}),
        ...(secretType === "key" && passphrase !== "" ? { passphrase } : {}),
        ...(secretType !== "key" && initial.hasPassphrase ? { passphrase: null } : {}),
      });
    },
    onSuccess: () => {
      setSecret("");
      setPassphrase("");
      void queryClient.invalidateQueries({ queryKey: queryKeys.personalCredentials });
      onDone();
    },
  });
  const submit = (event: SyntheticEvent) => {
    event.preventDefault();
    save.mutate();
  };
  const SecretInput = secretType === "key" ? TextArea : TextField;
  return (
    <form
      onSubmit={submit}
      aria-label={initial ? `Edit ${initial.label}` : "New personal login"}
      className="space-y-3 rounded-lg border border-slate-200 p-4 dark:border-slate-800"
    >
      <div className="grid gap-3 sm:grid-cols-3">
        <TextField
          label="Label"
          value={label}
          onChange={(e) => {
            setLabel(e.target.value);
          }}
          required
          placeholder="My domain login"
        />
        <TextField
          label="Username"
          value={username}
          onChange={(e) => {
            setUsername(e.target.value);
          }}
          autoComplete="off"
          placeholder="CORP\\me"
        />
        <SelectField
          label="Type"
          value={secretType}
          onChange={(e) => {
            setSecretType(PersonalSecretTypeSchema.parse(e.target.value));
          }}
        >
          {PersonalSecretTypeSchema.options.map((type) => (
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
        className={secretType === "key" ? "font-mono" : ""}
      />
      {secretType === "key" ? (
        <TextField
          label="Key passphrase (optional)"
          type="password"
          autoComplete="new-password"
          value={passphrase}
          onChange={(e) => {
            setPassphrase(e.target.value);
          }}
        />
      ) : null}
      <ErrorText error={save.error} />
      <div className="flex gap-2">
        <Button type="submit" variant="primary" disabled={save.isPending}>
          {save.isPending ? "Saving…" : initial ? "Save" : "Add login"}
        </Button>
        <Button onClick={onDone}>Cancel</Button>
      </div>
    </form>
  );
}

/** "My credentials": the signed-in person's own logins, in their personal vault. */
export function MyCredentialsPanel() {
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState<string | null>(null);
  const [unlockOpen, setUnlockOpen] = useState(false);
  const [deleting, setDeleting] = useState<PersonalCredential | null>(null);
  const vault = useQuery({
    queryKey: queryKeys.vault,
    queryFn: ({ signal }) => apiClient.getVaultStatus(signal),
  });
  const hasPersonal = vault.data !== undefined && (vault.data.personal ?? "none") !== "none";
  const unlocked = vault.data?.personalUnlocked === true;
  const credentials = useQuery({
    queryKey: queryKeys.personalCredentials,
    queryFn: ({ signal }) => apiClient.listPersonalCredentials(signal),
    // Locked: the server refuses the list (423), so it is not asked for and not shown.
    enabled: hasPersonal && unlocked,
  });
  const logins = useQuery({
    queryKey: queryKeys.personalConnectionLogins,
    queryFn: ({ signal }) => apiClient.listPersonalConnectionLogins(signal),
    enabled: hasPersonal,
  });
  const devices = useQuery({
    queryKey: queryKeys.devices({}),
    queryFn: ({ signal }) => apiClient.listDevices({}, signal),
    enabled: hasPersonal && (logins.data?.length ?? 0) > 0,
  });
  const remove = useMutation({
    mutationFn: (id: string) => apiClient.deletePersonalCredential(id),
    onSuccess: () => {
      setDeleting(null);
      void queryClient.invalidateQueries({ queryKey: queryKeys.personalCredentials });
      void queryClient.invalidateQueries({ queryKey: queryKeys.personalConnectionLogins });
    },
  });
  const forget = useMutation({
    mutationFn: (connectionId: string) =>
      apiClient.setPersonalConnectionLogin({ connectionId, credentialId: null }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.personalConnectionLogins });
    },
  });

  const connectionName = (connectionId: string): string => {
    for (const device of devices.data ?? []) {
      const connection = device.connections.find((c) => c.id === connectionId);
      if (connection) return `${device.name} · ${connection.protocol.toUpperCase()}`;
    }
    return "Connection";
  };
  const labelOf = (id: string) => credentials.data?.find((c) => c.id === id)?.label ?? "(deleted)";

  return (
    <div className="h-full overflow-y-auto p-6 text-slate-800 dark:text-slate-200">
      <div className="mb-4 flex items-center gap-3">
        <h1 className="text-lg font-semibold">My credentials</h1>
        {hasPersonal ? (
          <Button
            variant="primary"
            className="ml-auto"
            onClick={() => {
              setEditing("new");
            }}
            disabled={editing === "new" || !unlocked}
          >
            New login
          </Button>
        ) : null}
      </div>
      <p className="mb-4 max-w-prose text-xs text-slate-500">
        Your own logins for connections set to &quot;Sign in with: My credentials&quot;. They are
        encrypted with your own master password: nobody else can view them in PitikaConsole, the
        superuser included. Note that whoever holds the vault recovery key (kept offline by the
        superuser) could technically decrypt personal vaults; the app never shows their contents to
        anyone but you.
      </p>
      {vault.data === undefined ? null : !hasPersonal ? (
        <CreatePersonalVaultForm />
      ) : (
        <>
          {!unlocked ? (
            <div
              data-testid="personal-credentials-locked"
              className="mb-4 flex flex-wrap items-center gap-3 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200"
            >
              <span>Your vault is locked. Unlock it to see, add, change or use your logins.</span>
              <Button
                className="ml-auto py-0.5"
                onClick={() => {
                  setUnlockOpen(true);
                }}
              >
                Unlock
              </Button>
            </div>
          ) : null}
          {unlocked && editing === "new" ? (
            <div className="mb-4">
              <PersonalCredentialForm
                onDone={() => {
                  setEditing(null);
                }}
              />
            </div>
          ) : null}
          <ErrorText error={unlocked ? (credentials.error ?? forget.error) : null} />
          {unlocked && credentials.data?.length === 0 ? (
            <p className="text-sm text-slate-500">No logins saved yet.</p>
          ) : null}
          <ul className="space-y-2">
            {(unlocked ? (credentials.data ?? []) : []).map((credential) =>
              editing === credential.id ? (
                <li key={credential.id}>
                  <PersonalCredentialForm
                    initial={credential}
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
                  <span className="ml-auto flex gap-1">
                    <Button
                      variant="ghost"
                      disabled={!unlocked}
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
                </li>
              ),
            )}
          </ul>
          {unlocked && (logins.data?.length ?? 0) > 0 ? (
            <section className="mt-6">
              <h2 className="mb-2 text-sm font-semibold">Remembered for connections</h2>
              <ul className="space-y-1 text-sm">
                {logins.data?.map((entry) => (
                  <li key={entry.connectionId} className="flex flex-wrap items-center gap-3">
                    <span>{connectionName(entry.connectionId)}</span>
                    <span className="text-slate-500">→ {labelOf(entry.credentialId)}</span>
                    <Button
                      variant="ghost"
                      className="ml-auto"
                      onClick={() => {
                        forget.mutate(entry.connectionId);
                      }}
                    >
                      Forget
                    </Button>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </>
      )}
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
            This permanently deletes the login from your personal vault. Connections that used it
            will ask you to pick another one. It cannot be undone.
          </p>
        </ConfirmDeleteDialog>
      ) : null}
      <UnlockVaultDialog
        open={unlockOpen}
        onClose={() => {
          setUnlockOpen(false);
        }}
      />
    </div>
  );
}
