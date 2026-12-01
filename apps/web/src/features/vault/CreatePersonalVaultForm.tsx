import { useState } from "react";
import type { SyntheticEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Button, ErrorText, TextField } from "../../components/ui";
import { apiClient, queryKeys } from "../../lib/api";
import { useSession } from "../../lib/session";
import { meetsPolicy } from "../../lib/passwordPolicy";
import { PasswordChecklist } from "../auth/PasswordChecklist";

/** Create a personal vault for someone who has no master password yet. */
export function CreatePersonalVaultForm({ onDone }: { onDone?: () => void }) {
  const queryClient = useQueryClient();
  const session = useSession();
  const level = session.passwordPolicies?.master;
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);
  const create = useMutation({
    mutationFn: () => apiClient.createPersonalVault(password),
    onSuccess: (status) => {
      setPassword("");
      setConfirm("");
      queryClient.setQueryData(queryKeys.vault, status);
      onDone?.();
    },
  });
  const submit = (event: SyntheticEvent) => {
    event.preventDefault();
    if (!meetsPolicy(password, level, session.user.username)) {
      setLocalError("The master password does not meet the policy.");
      return;
    }
    if (password !== confirm) {
      setLocalError("The master passwords do not match.");
      return;
    }
    setLocalError(null);
    create.mutate();
  };
  return (
    <form
      onSubmit={submit}
      noValidate
      aria-label="Create your personal vault"
      className="max-w-md space-y-3 rounded-lg border border-slate-200 p-4 dark:border-slate-800"
    >
      <p className="text-sm text-slate-600 dark:text-slate-400">
        Choose a master password for your personal vault. It encrypts your own logins; nobody else
        can open them in PitikaConsole, the superuser included. If you forget it, the superuser can
        reset it: with the vault recovery key your logins are kept, without it they are lost.
      </p>
      <TextField
        label="Master password"
        type="password"
        autoComplete="new-password"
        value={password}
        onChange={(e) => {
          setPassword(e.target.value);
        }}
        required
      />
      <PasswordChecklist password={password} username={session.user.username} level={level} />
      <TextField
        label="Confirm master password"
        type="password"
        autoComplete="new-password"
        value={confirm}
        onChange={(e) => {
          setConfirm(e.target.value);
        }}
        required
      />
      {localError ? (
        <p role="alert" className="text-sm text-rose-600 dark:text-rose-400">
          {localError}
        </p>
      ) : null}
      <ErrorText error={create.error} />
      <Button type="submit" variant="primary" disabled={password === "" || create.isPending}>
        {create.isPending ? "Creating…" : "Create personal vault"}
      </Button>
    </form>
  );
}
