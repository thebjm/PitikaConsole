import { useState } from "react";
import type { SyntheticEvent } from "react";
import { useMutation } from "@tanstack/react-query";
import { AuthCard, Button, ErrorText, TextField } from "../../components/ui";
import { apiClient } from "../../lib/api";
import { PasswordChecklist } from "./PasswordChecklist";
import { meetsPolicy } from "../../lib/passwordPolicy";

/**
 * First run: create the admin account and the vault master password. The master password
 * encrypts every stored secret and cannot be recovered, so it is confirmed separately.
 */
export function SetupWizard({ onDone }: { onDone: () => void }) {
  const [step, setStep] = useState<1 | 2>(1);
  const [username, setUsername] = useState("admin");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [master, setMaster] = useState("");
  const [masterConfirm, setMasterConfirm] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);

  const setup = useMutation({
    mutationFn: () =>
      apiClient.setup({
        username,
        password,
        masterPassword: master,
        ...(email.trim() === "" ? {} : { email: email.trim() }),
      }),
    onSuccess: onDone,
  });

  const nextStep = (event: SyntheticEvent) => {
    event.preventDefault();
    if (!meetsPolicy(password, undefined, username)) {
      setLocalError("Choose a stronger password.");
    } else if (password !== confirm) {
      setLocalError("The passwords do not match.");
    } else {
      setLocalError(null);
      setStep(2);
    }
  };

  const submit = (event: SyntheticEvent) => {
    event.preventDefault();
    if (!meetsPolicy(master, undefined, username)) {
      setLocalError("Choose a stronger master password.");
    } else if (master !== masterConfirm) {
      setLocalError("The master passwords do not match.");
    } else if (master === password) {
      setLocalError("Use a different master password from your login password.");
    } else {
      setLocalError(null);
      setup.mutate();
    }
  };

  if (step === 1) {
    return (
      <AuthCard title="Welcome. Create the admin account">
        <form className="space-y-3" onSubmit={nextStep} noValidate>
          <p className="text-sm text-slate-600 dark:text-slate-400">
            Step 1 of 2. This is the first account; it can add others later.
          </p>
          <TextField
            label="Username"
            autoComplete="username"
            value={username}
            onChange={(e) => {
              setUsername(e.target.value);
            }}
            required
          />
          <TextField
            label="E-mail of the organisation head (optional)"
            type="email"
            autoComplete="email"
            value={email}
            onChange={(e) => {
              setEmail(e.target.value);
            }}
            hint="Makes this account the superuser: it signs in with this e-mail and can unlock other users, reset their vault access and 2FA, and make admins. You can also set this later in Settings."
          />
          <TextField
            label="Password"
            type="password"
            autoComplete="new-password"
            value={password}
            onChange={(e) => {
              setPassword(e.target.value);
            }}
            required
          />
          <PasswordChecklist password={password} username={username} />
          <TextField
            label="Confirm password"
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
          <Button type="submit" variant="primary" className="w-full">
            Next
          </Button>
        </form>
      </AuthCard>
    );
  }

  return (
    <AuthCard title="Set the vault master password">
      <form className="space-y-3" onSubmit={submit} noValidate>
        <p className="text-sm text-slate-600 dark:text-slate-400">
          Step 2 of 2. Your own vault master password. Saved credentials are shared by the whole
          organisation, but every user unlocks them with their own master password, separate from
          the sign-in password. The vault locks when you sign out, sit idle or the server restarts.
          <strong className="font-semibold"> It cannot be recovered</strong>: store it in your
          password manager.
        </p>
        <TextField
          label="Master password"
          type="password"
          autoComplete="new-password"
          value={master}
          onChange={(e) => {
            setMaster(e.target.value);
          }}
          required
        />
        <PasswordChecklist password={master} username={username} />
        <TextField
          label="Confirm master password"
          type="password"
          autoComplete="new-password"
          value={masterConfirm}
          onChange={(e) => {
            setMasterConfirm(e.target.value);
          }}
          required
        />
        {localError ? (
          <p role="alert" className="text-sm text-rose-600 dark:text-rose-400">
            {localError}
          </p>
        ) : null}
        <ErrorText error={setup.error} />
        <div className="flex gap-2">
          <Button
            onClick={() => {
              setStep(1);
            }}
          >
            Back
          </Button>
          <Button type="submit" variant="primary" className="flex-1" disabled={setup.isPending}>
            {setup.isPending ? "Creating…" : "Create admin and vault"}
          </Button>
        </div>
      </form>
    </AuthCard>
  );
}
