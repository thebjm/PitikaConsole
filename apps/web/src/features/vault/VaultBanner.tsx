import { useState } from "react";
import type { SyntheticEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Dialog, ErrorText, TextField } from "../../components/ui";
import { apiClient, queryKeys } from "../../lib/api";
import { useHasRole } from "../../lib/session";

export function UnlockVaultDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [masterPassword, setMasterPassword] = useState("");
  const unlock = useMutation({
    mutationFn: () => apiClient.unlockVault(masterPassword),
    onSuccess: (status) => {
      setMasterPassword("");
      queryClient.setQueryData(queryKeys.vault, status);
      onClose();
    },
    onError: () => {
      setMasterPassword("");
    },
  });
  const submit = (event: SyntheticEvent) => {
    event.preventDefault();
    unlock.mutate();
  };
  return (
    <Dialog open={open} title="Unlock the vault" onClose={onClose}>
      <form onSubmit={submit} className="space-y-3">
        <p className="text-sm text-slate-600 dark:text-slate-400">
          The master password decrypts stored credentials in server memory. The vault locks again
          after a period without use, and whenever the server restarts.
        </p>
        <TextField
          label="Master password"
          type="password"
          autoComplete="current-password"
          value={masterPassword}
          onChange={(e) => {
            setMasterPassword(e.target.value);
          }}
          autoFocus
          required
        />
        <ErrorText error={unlock.error} />
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button
            type="submit"
            variant="primary"
            disabled={masterPassword === "" || unlock.isPending}
          >
            {unlock.isPending ? "Unlocking…" : "Unlock"}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

/** Shown while the vault is locked; admins can unlock it from here. */
export function VaultBanner() {
  const isAdmin = useHasRole("admin");
  const [open, setOpen] = useState(false);
  const vault = useQuery({
    queryKey: queryKeys.vault,
    queryFn: ({ signal }) => apiClient.getVaultStatus(signal),
  });
  if (!vault.data?.locked) return null;
  return (
    <div
      role="status"
      className="flex flex-wrap items-center gap-3 border-b border-amber-300 bg-amber-50 px-3 py-1.5 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200"
    >
      <span>
        <strong className="font-semibold">Vault locked.</strong>{" "}
        {isAdmin
          ? "Stored credentials cannot be used or changed until you unlock it."
          : "Ask an admin to unlock it before using stored credentials."}
      </span>
      {isAdmin ? (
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
