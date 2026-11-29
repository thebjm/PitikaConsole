import { useState } from "react";
import type { SyntheticEvent } from "react";
import { useMutation } from "@tanstack/react-query";
import { AuthCard, Button, ErrorText, TextField } from "../../components/ui";
import { apiClient } from "../../lib/api";
import { PasswordChecklist } from "./PasswordChecklist";
import { meetsPolicy } from "../../lib/passwordPolicy";
import type { PasswordPolicyLevel } from "@pitikaconsole/shared";
import { clearMfaResetToken } from "../../lib/mfaReset";

export function MfaResetConfirm({ token, onDone }: { token: string; onDone: () => void }) {
  const confirm = useMutation({
    mutationFn: () => apiClient.confirmMfaEmailReset(token),
  });
  const finish = () => {
    clearMfaResetToken();
    onDone();
  };
  return (
    <AuthCard title="Reset the authenticator">
      {confirm.isSuccess ? (
        <div className="space-y-3">
          <p className="text-sm text-emerald-700 dark:text-emerald-400">
            The old authenticator was removed and your sessions were signed out. Sign in with your
            password and set up the new authenticator app.
          </p>
          <Button variant="primary" className="w-full" onClick={finish}>
            Go to sign-in
          </Button>
        </div>
      ) : (
        <div className="space-y-3">
          <p className="text-sm text-slate-600 dark:text-slate-400">
            This removes the authenticator app from your account. You will set up a new one at your
            next sign-in. The link works once and expires after 15 minutes.
          </p>
          <ErrorText error={confirm.error} />
          <div className="flex gap-2">
            <Button onClick={finish}>Cancel</Button>
            <Button
              variant="danger"
              className="flex-1"
              disabled={confirm.isPending}
              onClick={() => {
                confirm.mutate();
              }}
            >
              {confirm.isPending ? "Resetting…" : "Remove the old authenticator"}
            </Button>
          </div>
        </div>
      )}
    </AuthCard>
  );
}

/** Change-password form, used for the forced change and in the profile. */
export function ChangePasswordForm({
  username,
  level,
  onChanged,
}: {
  username: string;
  level: PasswordPolicyLevel | undefined;
  onChanged: () => void;
}) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);
  const change = useMutation({
    mutationFn: () => apiClient.changePassword({ currentPassword: current, newPassword: next }),
    onSuccess: () => {
      setCurrent("");
      setNext("");
      setConfirm("");
      onChanged();
    },
  });
  const submit = (event: SyntheticEvent) => {
    event.preventDefault();
    if (!meetsPolicy(next, level, username))
      setLocalError("The new password does not meet the policy.");
    else if (next !== confirm) setLocalError("The new passwords do not match.");
    else {
      setLocalError(null);
      change.mutate();
    }
  };
  return (
    <form className="space-y-3" onSubmit={submit} noValidate>
      <TextField
        label="Current password"
        type="password"
        autoComplete="current-password"
        value={current}
        onChange={(e) => {
          setCurrent(e.target.value);
        }}
        required
      />
      <TextField
        label="New password"
        type="password"
        autoComplete="new-password"
        value={next}
        onChange={(e) => {
          setNext(e.target.value);
        }}
        required
      />
      <PasswordChecklist password={next} username={username} level={level} />
      <TextField
        label="Confirm new password"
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
      <ErrorText error={change.error} />
      <Button
        type="submit"
        variant="primary"
        className="w-full"
        disabled={change.isPending || current === "" || next === ""}
      >
        {change.isPending ? "Saving…" : "Change password"}
      </Button>
    </form>
  );
}

export function ForcedPasswordChange({
  username,
  level,
  onDone,
}: {
  username: string;
  level: PasswordPolicyLevel | undefined;
  onDone: () => void;
}) {
  return (
    <AuthCard title="Choose a new password">
      <p className="mb-3 text-sm text-slate-600 dark:text-slate-400">
        Your password was set by an admin, or no longer meets the password policy. Choose a new one
        to continue.
      </p>
      <ChangePasswordForm username={username} level={level} onChanged={onDone} />
      <Button
        variant="ghost"
        className="mt-3 w-full"
        onClick={() => {
          void apiClient.logout().finally(onDone);
        }}
      >
        Sign out
      </Button>
    </AuthCard>
  );
}
