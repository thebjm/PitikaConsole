import { useState } from "react";
import type { SyntheticEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Dialog, ErrorText, TextField } from "../../components/ui";
import { apiClient, queryKeys } from "../../lib/api";
import { isApiError } from "../../lib/errors";
import { useHasRole, useSession } from "../../lib/session";
import { PasswordChecklist } from "../auth/PasswordChecklist";
import { meetsPolicy } from "../../lib/passwordPolicy";

/**
 * Unlock with your own master password. When it is a temporary one (given by the superuser or
 * an admin) or no longer meets the master password policy, the server asks for a new one here.
 */
export function UnlockVaultDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const queryClient = useQueryClient();
  const session = useSession();
  const level = session.passwordPolicies?.master;
  const [masterPassword, setMasterPassword] = useState("");
  const [needsNew, setNeedsNew] = useState<string | null>(null);
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);
  const reset = () => {
    setMasterPassword("");
    setNext("");
    setConfirm("");
    setNeedsNew(null);
    setLocalError(null);
  };
  const unlock = useMutation({
    mutationFn: () => apiClient.unlockVault(masterPassword, needsNew !== null ? next : undefined),
    onSuccess: (status) => {
      reset();
      queryClient.setQueryData(queryKeys.vault, status);
      onClose();
    },
    onError: (error) => {
      if (isApiError(error, 409, "master_password_change_required")) {
        setNeedsNew(error.message);
        return;
      }
      if (needsNew === null) setMasterPassword("");
    },
  });
  const submit = (event: SyntheticEvent) => {
    event.preventDefault();
    if (needsNew !== null) {
      if (!meetsPolicy(next, level, session.user.username)) {
        setLocalError("The new master password does not meet the policy.");
        return;
      }
      if (next !== confirm) {
        setLocalError("The new master passwords do not match.");
        return;
      }
    }
    setLocalError(null);
    unlock.mutate();
  };
  const close = () => {
    reset();
    unlock.reset();
    onClose();
  };
  return (
    <Dialog open={open} title="Unlock the vault" onClose={close}>
      <form onSubmit={submit} className="space-y-3" noValidate>
        <p className="text-sm text-slate-600 dark:text-slate-400">
          Your own master password unlocks the saved credentials for this browser session only. It
          locks again when you sign out, after a period without use, and when the server restarts.
        </p>
        <TextField
          label={needsNew !== null ? "Current master password" : "Master password"}
          type="password"
          autoComplete="current-password"
          value={masterPassword}
          onChange={(e) => {
            setMasterPassword(e.target.value);
          }}
          autoFocus
          required
        />
        {needsNew !== null ? (
          <>
            <p className="text-sm text-amber-700 dark:text-amber-400">{needsNew}</p>
            <TextField
              label="New master password"
              type="password"
              autoComplete="new-password"
              value={next}
              onChange={(e) => {
                setNext(e.target.value);
              }}
              required
            />
            <PasswordChecklist password={next} username={session.user.username} level={level} />
            <TextField
              label="Confirm new master password"
              type="password"
              autoComplete="new-password"
              value={confirm}
              onChange={(e) => {
                setConfirm(e.target.value);
              }}
              required
            />
          </>
        ) : null}
        {localError ? (
          <p role="alert" className="text-sm text-rose-600 dark:text-rose-400">
            {localError}
          </p>
        ) : null}
        {isApiError(unlock.error, 409, "master_password_change_required") ? null : (
          <ErrorText error={unlock.error} />
        )}
        <div className="flex justify-end gap-2">
          <Button onClick={close}>Cancel</Button>
          <Button
            type="submit"
            variant="primary"
            disabled={masterPassword === "" || unlock.isPending}
          >
            {unlock.isPending ? "Unlocking…" : needsNew !== null ? "Save and unlock" : "Unlock"}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

/** Shown while the vault is locked for this session. */
export function VaultBanner() {
  const [open, setOpen] = useState(false);
  const isAdmin = useHasRole("admin");
  const vault = useQuery({
    queryKey: queryKeys.vault,
    queryFn: ({ signal }) => apiClient.getVaultStatus(signal),
  });
  if (!vault.data?.locked) return null;
  const hasAccess = vault.data.access !== "none";
  const canClaim = isAdmin && !hasAccess && vault.data.legacySharedPassword === true;
  return (
    <div
      role="status"
      className="flex flex-wrap items-center gap-3 border-b border-amber-300 bg-amber-50 px-3 py-1.5 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200"
    >
      <span>
        <strong className="font-semibold">Vault locked.</strong>{" "}
        {hasAccess
          ? vault.data.access === "must_change"
            ? "Unlock it with the temporary master password you were given, then choose your own."
            : "Unlock it with your own master password to use saved credentials."
          : canClaim
            ? "Admins: unlock once with the old shared master password to make it your own."
            : "You have no vault access yet. Ask the superuser or an admin to give you a master password."}
      </span>
      {hasAccess || canClaim ? (
        <Button
          variant="secondary"
          className="ml-auto py-0.5"
          onClick={() => {
            setOpen(true);
          }}
        >
          Unlock
        </Button>
      ) : null}
      <UnlockVaultDialog
        open={open}
        onClose={() => {
          setOpen(false);
        }}
      />
    </div>
  );
}
