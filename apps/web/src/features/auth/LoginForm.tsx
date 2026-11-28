import { useState } from "react";
import type { SyntheticEvent } from "react";
import { useMutation } from "@tanstack/react-query";
import type { LoginResponse } from "@pitikaconsole/shared";
import { AuthCard, Button, ErrorText, TextField } from "../../components/ui";
import { apiClient } from "../../lib/api";

interface LoginFormProps {
  /** Start at the code step when the session is already waiting for TOTP (e.g. after reload). */
  initialStep?: "password" | "code";
  /** Called once the server has moved the session past the password (and code) steps. */
  onSignedIn: (response: LoginResponse) => void;
}

/** Username + password, then a 6-digit authenticator code when MFA is enrolled. */
export function LoginForm({ initialStep = "password", onSignedIn }: LoginFormProps) {
  const [step, setStep] = useState(initialStep);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");

  const login = useMutation({
    mutationFn: () => apiClient.login({ username, password }),
    onSuccess: (response) => {
      setPassword("");
      if (response.state === "mfa_pending") setStep("code");
      else onSignedIn(response);
    },
  });
  const mfa = useMutation({
    mutationFn: () => apiClient.submitMfa(code),
    onSuccess: (response) => {
      onSignedIn(response);
    },
    onError: () => {
      setCode("");
    },
  });

  const submitPassword = (event: SyntheticEvent) => {
    event.preventDefault();
    login.mutate();
  };
  const submitCode = (event: SyntheticEvent) => {
    event.preventDefault();
    mfa.mutate();
  };

  if (step === "code") {
    return (
      <AuthCard title="Two-factor authentication">
        <form className="space-y-3" onSubmit={submitCode}>
          <p className="text-sm text-slate-600 dark:text-slate-400">
            Enter the 6-digit code from your authenticator app.
          </p>
          <TextField
            label="Authentication code"
            inputMode="numeric"
            autoComplete="one-time-code"
            pattern="[0-9]{6}"
            maxLength={6}
            value={code}
            onChange={(e) => {
              setCode(e.target.value.replace(/\D/g, ""));
            }}
            autoFocus
            required
          />
          <ErrorText error={mfa.error} />
          <Button
            type="submit"
            variant="primary"
            className="w-full"
            disabled={code.length !== 6 || mfa.isPending}
          >
            {mfa.isPending ? "Verifying…" : "Verify"}
          </Button>
        </form>
      </AuthCard>
    );
  }

  return (
    <AuthCard title="Sign in">
      <form className="space-y-3" onSubmit={submitPassword}>
        <TextField
          label="Username"
          autoComplete="username"
          value={username}
          onChange={(e) => {
            setUsername(e.target.value);
          }}
          autoFocus
          required
        />
        <TextField
          label="Password"
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => {
            setPassword(e.target.value);
          }}
          required
        />
        <ErrorText error={login.error} />
        <Button
          type="submit"
          variant="primary"
          className="w-full"
          disabled={login.isPending || username === "" || password === ""}
        >
          {login.isPending ? "Signing in…" : "Sign in"}
        </Button>
      </form>
    </AuthCard>
  );
}
