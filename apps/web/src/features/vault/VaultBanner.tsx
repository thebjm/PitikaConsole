import { useState } from "react";
import type { SyntheticEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Dialog, ErrorText, TextField } from "../../components/ui";
import { apiClient, queryKeys } from "../../lib/api";
import { isApiError } from "../../lib/errors";
import { useHasRole, useSession } from "../../lib/session";
import { PasswordChecklist } from "../auth/PasswordChecklist";
import { meetsPolicy } from "../../lib/passwordPolicy";
import { CreatePersonalVaultForm } from "./CreatePersonalVaultForm";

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

/**
 * The superuser forgot their own master password: unlock with the vault recovery key and
 * choose a new one. If their personal vault is not covered by the key, it can only be emptied.
 */
export function RecoverVaultDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const queryClient = useQueryClient();
  const session = useSession();
  const level = session.passwordPolicies?.master;
  const [recoveryKey, setRecoveryKey] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [allowEmpty, setAllowEmpty] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const recover = useMutation({
    mutationFn: () =>
      apiClient.recoverVault({
        recoveryKey,
        newMasterPassword: next,
        ...(allowEmpty ? { allowEmptyPersonal: true } : {}),
      }),
    onSuccess: (status) => {
      setRecoveryKey("");
      setNext("");
      setConfirm("");
      setAllowEmpty(false);
      queryClient.setQueryData(queryKeys.vault, status);
      void queryClient.invalidateQueries({ queryKey: queryKeys.personalCredentials });
      onClose();
    },
  });
  const notCovered = isApiError(recover.error, 409, "personal_not_covered");
  const submit = (event: SyntheticEvent) => {
    event.preventDefault();
    if (!meetsPolicy(next, level, session.user.username)) {
      setLocalError("The new master password does not meet the policy.");
      return;
    }
    if (next !== confirm) {
      setLocalError("The new master passwords do not match.");
      return;
    }
    setLocalError(null);
    recover.mutate();
  };
  return (
    <Dialog open={open} title="Unlock with the recovery key" onClose={onClose}>
      <form onSubmit={submit} className="space-y-3" noValidate>
        <p className="text-sm text-slate-600 dark:text-slate-400">
          Forgot your master password? Enter the vault recovery key you printed or stored offline
          (it starts with RK1-) and choose a new master password. Your shared vault access and your
          personal logins are kept.
        </p>
        <TextField
          label="Recovery key"
          value={recoveryKey}
          onChange={(e) => {
            setRecoveryKey(e.target.value);
          }}
          autoComplete="off"
          spellCheck={false}
          className="font-mono"
          required
        />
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
        {notCovered ? (
          <label className="flex items-start gap-2 text-sm text-amber-800 dark:text-amber-300">
            <input
              type="checkbox"
              className="mt-1"
              checked={allowEmpty}
              onChange={(e) => {
                setAllowEmpty(e.target.checked);
              }}
            />
            Your personal vault was not covered by this recovery key, so its logins cannot be
            recovered. Tick to continue and start with an empty personal vault.
          </label>
        ) : null}
        {localError ? (
          <p role="alert" className="text-sm text-rose-600 dark:text-rose-400">
            {localError}
          </p>
        ) : null}
        {notCovered ? null : <ErrorText error={recover.error} />}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button
            type="submit"
            variant="primary"
            disabled={
              recoveryKey.trim() === "" ||
              next === "" ||
              recover.isPending ||
              (notCovered && !allowEmpty)
            }
          >
            {recover.isPending ? "Unlocking…" : "Recover and unlock"}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

/** Shown while the vault is locked for this session. */
export function VaultBanner() {
  const [open, setOpen] = useState(false);
  const [recoverOpen, setRecoverOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const isAdmin = useHasRole("admin");
  const session = useSession();
  const vault = useQuery({
    queryKey: queryKeys.vault,
    queryFn: ({ signal }) => apiClient.getVaultStatus(signal),
  });
  if (!vault.data?.locked) return null;
  const access = vault.data.access ?? "none";
  const personal = vault.data.personal ?? "none";
  const hasShared = access !== "none";
  const hasPersonal = personal !== "none";
  const canClaim = isAdmin && !hasShared && vault.data.legacySharedPassword === true;
  const canUnlock = hasShared || hasPersonal || canClaim;
  const mustChange = access === "must_change" || personal === "must_change";
  const canRecover =
    session.user.isSuperuser === true &&
    vault.data.recoveryKey === true &&
    (hasShared || hasPersonal);
  let message: string;
  if (mustChange) {
    message = "Unlock it with the temporary master password you were given, then choose your own.";
  } else if (access === "pending") {
    message =
      "You were given shared vault access: unlock with your own master password to take it up.";
  } else if (hasShared) {
    message = "Unlock it with your own master password to use saved credentials.";
  } else if (canClaim) {
    message = "Admins: unlock once with the old shared master password to make it your own.";
  } else if (hasPersonal) {
    message =
      "Unlock it with your own master password to use your personal logins. For shared credentials, ask the superuser or an admin for access.";
  } else {
    message =
      "You have no vault yet. Create a personal vault for your own logins, or ask the superuser or an admin for shared access.";
  }
  return (
    <div
      role="status"
      className="flex flex-wrap items-center gap-3 border-b border-amber-300 bg-amber-50 px-3 py-1.5 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200"
    >
      <span>
        <strong className="font-semibold">Vault locked.</strong> {message}
      </span>
      <span className="ml-auto flex gap-2">
        {canRecover ? (
          <Button
            variant="ghost"
            className="py-0.5"
            onClick={() => {
              setRecoverOpen(true);
            }}
          >
            Use recovery key
          </Button>
        ) : null}
        {canUnlock ? (
          <Button
            variant="secondary"
            className="py-0.5"
            onClick={() => {
              setOpen(true);
            }}
          >
            Unlock
          </Button>
        ) : (
          <Button
            variant="secondary"
            className="py-0.5"
            onClick={() => {
              setCreateOpen(true);
            }}
          >
            Create personal vault
          </Button>
        )}
      </span>
      <UnlockVaultDialog
        open={open}
        onClose={() => {
          setOpen(false);
        }}
      />
      {recoverOpen ? (
        <RecoverVaultDialog
          open
          onClose={() => {
            setRecoverOpen(false);
          }}
        />
      ) : null}
      {createOpen ? (
        <Dialog
          open
          title="Create your personal vault"
          onClose={() => {
            setCreateOpen(false);
          }}
        >
          <CreatePersonalVaultForm
            onDone={() => {
              setCreateOpen(false);
            }}
          />
        </Dialog>
      ) : null}
    </div>
  );
}
