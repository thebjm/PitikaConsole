import { useState } from "react";
import type { SyntheticEvent } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { AuthCard, Button, ErrorText, TextField } from "../../components/ui";
import { apiClient } from "../../lib/api";
import { meetsPolicy } from "../../lib/passwordPolicy";
import { clearPasswordResetToken } from "../../lib/passwordReset";
import { PasswordChecklist } from "./PasswordChecklist";

/** "Forgot password?": ask for a reset link by username or e-mail. */
export function ForgotPasswordForm({
  initialLogin = "",
  onBack,
}: {
  initialLogin?: string;
  onBack: () => void;
}) {
  const [login, setLogin] = useState(initialLogin);
  const request = useMutation({ mutationFn: () => apiClient.requestPasswordReset(login.trim()) });
  const submit = (event: SyntheticEvent) => {
    event.preventDefault();
    request.mutate();
  };
  return (
    <AuthCard title="Forgot your password?">
      {request.isSuccess ? (
        <div className="space-y-3">
          <p role="status" className="text-sm text-emerald-700 dark:text-emerald-400">
            If that account exists and has an e-mail address, we&apos;ve sent a link to reset the
            password. Open it within 30 minutes.
          </p>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Nothing arrived? Check the spam folder, or ask an admin to set a new password for you.
          </p>
          <Button variant="primary" className="w-full" onClick={onBack}>
            Back to sign-in
          </Button>
        </div>
      ) : (
        <form className="space-y-3" onSubmit={submit} noValidate>
          <p className="text-sm text-slate-600 dark:text-slate-400">
            Enter your username or e-mail address. We e-mail a one-time link to the address on your
            account.
          </p>
          <TextField
            label="Username or e-mail"
            autoComplete="username"
            value={login}
            onChange={(e) => {
              setLogin(e.target.value);
            }}
            autoFocus
            required
          />
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Signing in with an AD/LDAP account? Reset that password the way your organisation
            normally does; PitikaConsole does not store it.
          </p>
          <ErrorText error={request.error} />
          <Button
            type="submit"
            variant="primary"
            className="w-full"
            disabled={request.isPending || login.trim() === ""}
          >
            {request.isPending ? "Sending…" : "Send reset link"}
          </Button>
          <Button variant="ghost" className="w-full" onClick={onBack}>
            Back to sign-in
          </Button>
        </form>
      )}
    </AuthCard>
  );
}

/** The page the e-mailed `?password-reset=` link opens: choose a new sign-in password. */
export function PasswordResetConfirm({ token, onDone }: { token: string; onDone: () => void }) {
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);
  const check = useQuery({
    queryKey: ["password-reset-check", token],
    queryFn: () => apiClient.checkPasswordReset(token),
    retry: false,
    staleTime: Infinity,
  });
  const complete = useMutation({
    mutationFn: () => apiClient.completePasswordReset(token, next),
    onSuccess: () => {
      setNext("");
      setConfirm("");
    },
  });
  const finish = () => {
    clearPasswordResetToken();
    onDone();
  };

  if (check.isPending) {
    return (
      <AuthCard title="Reset your password">
        <p role="status" className="text-sm text-slate-500">
          Checking the link…
        </p>
      </AuthCard>
    );
  }
  if (check.isError) {
    return (
      <AuthCard title="Reset your password">
        <div className="space-y-3">
          <ErrorText error={check.error} />
          <p className="text-sm text-slate-600 dark:text-slate-400">
            Ask for a new link from the sign-in screen (&quot;Forgot password?&quot;).
          </p>
          <Button variant="primary" className="w-full" onClick={finish}>
            Go to sign-in
          </Button>
        </div>
      </AuthCard>
    );
  }
  const { username, passwordPolicy } = check.data;
  if (complete.isSuccess) {
    return (
      <AuthCard title="Password changed">
        <div className="space-y-3">
          <p role="status" className="text-sm text-emerald-700 dark:text-emerald-400">
            Your new password is set and you were signed out everywhere. Sign in with it now.
          </p>
          <Button variant="primary" className="w-full" onClick={finish}>
            Go to sign-in
          </Button>
        </div>
      </AuthCard>
    );
  }
  const submit = (event: SyntheticEvent) => {
    event.preventDefault();
    if (!meetsPolicy(next, passwordPolicy, username))
      setLocalError("The new password does not meet the policy.");
    else if (next !== confirm) setLocalError("The new passwords do not match.");
    else {
      setLocalError(null);
      complete.mutate();
    }
  };
  return (
    <AuthCard title="Set a new password">
      <form className="space-y-3" onSubmit={submit} noValidate>
        <p className="text-sm text-slate-600 dark:text-slate-400">
          Choose a new sign-in password for <strong>{username}</strong>. This does not change your
          vault master password; if you forgot that too, ask the superuser to reset it.
        </p>
        <TextField
          label="New password"
          type="password"
          autoComplete="new-password"
          value={next}
          onChange={(e) => {
            setNext(e.target.value);
          }}
          autoFocus
          required
        />
        <PasswordChecklist password={next} username={username} level={passwordPolicy} />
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
        <ErrorText error={complete.error} />
        <Button
          type="submit"
          variant="primary"
          className="w-full"
          disabled={complete.isPending || next === "" || confirm === ""}
        >
          {complete.isPending ? "Saving…" : "Set new password"}
        </Button>
        <Button variant="ghost" className="w-full" onClick={finish}>
          Cancel
        </Button>
      </form>
    </AuthCard>
  );
}
