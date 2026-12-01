import { useState } from "react";
import type { SyntheticEvent } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import type { LoginResponse } from "@pitikaconsole/shared";
import { AuthCard, Button, ErrorText, TextField } from "../../components/ui";
import { apiClient } from "../../lib/api";
import { ForgotPasswordForm } from "./PasswordReset";

interface LoginFormProps {
  /** Start at the code step when the session is already waiting for TOTP (e.g. after reload). */
  initialStep?: "password" | "code";
  /** Called once the server has moved the session past the password (and code) steps. */
  onSignedIn: (response: LoginResponse) => void;
  /** E-mail is set up: offer "Forgot password?" (local accounts). */
  forgotPasswordAvailable?: boolean;
}

type CodeMode = "totp" | "recovery" | "email";

/**
 * Username (or the superuser's e-mail) + password, then a 6-digit authenticator code when MFA is
 * enrolled, with a recovery code or an e-mailed reset link when the authenticator is lost.
 */
export function LoginForm({
  initialStep = "password",
  onSignedIn,
  forgotPasswordAvailable = false,
}: LoginFormProps) {
  const [step, setStep] = useState<"password" | "code" | "forgot">(initialStep);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [mode, setMode] = useState<CodeMode>("totp");
  const [recoveryCode, setRecoveryCode] = useState("");
  const [resetAuthenticator, setResetAuthenticator] = useState(false);
  const [emailSent, setEmailSent] = useState(false);

  const options = useQuery({
    queryKey: ["mfa-options"],
    queryFn: ({ signal }) => apiClient.mfaOptions(signal),
    enabled: step === "code",
    retry: false,
  });

  const login = useMutation({
    mutationFn: () => apiClient.login({ username, password }),
    onSuccess: (response) => {
      setPassword("");
      if (response.state === "mfa_pending") setStep("code");
      else onSignedIn(response);
    },
  });
  const mfa = useMutation({
    mutationFn: () =>
      mode === "recovery"
        ? apiClient.submitSecondFactor({ recoveryCode, resetAuthenticator })
        : apiClient.submitMfa(code),
    onSuccess: (response) => {
      onSignedIn(response);
    },
    onError: () => {
      setCode("");
      setRecoveryCode("");
    },
  });
  const emailReset = useMutation({
    mutationFn: () => apiClient.requestMfaEmailReset(),
    onSuccess: () => {
      setEmailSent(true);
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
    const switcher = (
      <div className="flex flex-col items-start gap-1 border-t border-slate-200 pt-3 text-sm dark:border-slate-800">
        {mode !== "totp" ? (
          <button
            type="button"
            className="text-sky-700 underline dark:text-sky-400"
            onClick={() => {
              setMode("totp");
            }}
          >
            Use the authenticator app
          </button>
        ) : null}
        {mode !== "recovery" ? (
          <button
            type="button"
            className="text-sky-700 underline dark:text-sky-400"
            onClick={() => {
              setMode("recovery");
            }}
          >
            Use a recovery code
          </button>
        ) : null}
        {mode !== "email" && options.data?.emailResetAvailable === true ? (
          <button
            type="button"
            className="text-sky-700 underline dark:text-sky-400"
            onClick={() => {
              setMode("email");
            }}
          >
            Lost the authenticator? E-mail me a reset link
          </button>
        ) : null}
        {options.data !== undefined &&
        !options.data.recoveryCodesAvailable &&
        !options.data.emailResetAvailable ? (
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Lost the authenticator and have no recovery codes? Ask the superuser or an admin to
            reset your two-factor authentication.
          </p>
        ) : null}
      </div>
    );

    if (mode === "email") {
      return (
        <AuthCard title="Reset the authenticator by e-mail">
          <div className="space-y-3">
            {emailSent ? (
              <p className="text-sm text-emerald-700 dark:text-emerald-400">
                If your account has an e-mail address, a reset link is on its way. Open it within 15
                minutes, then sign in again and set up the new authenticator.
              </p>
            ) : (
              <p className="text-sm text-slate-600 dark:text-slate-400">
                We send a one-time link to the e-mail address on your account. The link only removes
                the old authenticator: you still need your password afterwards.
              </p>
            )}
            <ErrorText error={emailReset.error} />
            <Button
              variant="primary"
              className="w-full"
              disabled={emailReset.isPending || emailSent}
              onClick={() => {
                emailReset.mutate();
              }}
            >
              {emailReset.isPending ? "Sending…" : "Send reset link"}
            </Button>
            {switcher}
          </div>
        </AuthCard>
      );
    }

    if (mode === "recovery") {
      return (
        <AuthCard title="Use a recovery code">
          <form className="space-y-3" onSubmit={submitCode}>
            <TextField
              label="Recovery code"
              autoComplete="off"
              placeholder="XXXX-XXXX-XX"
              value={recoveryCode}
              onChange={(e) => {
                setRecoveryCode(e.target.value.toUpperCase());
              }}
              autoFocus
              required
            />
            <label className="flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                className="mt-1"
                checked={resetAuthenticator}
                onChange={(e) => {
                  setResetAuthenticator(e.target.checked);
                }}
              />
              <span>I lost my authenticator app: set up a new one right after signing in</span>
            </label>
            <ErrorText error={mfa.error} />
            <Button
              type="submit"
              variant="primary"
              className="w-full"
              disabled={recoveryCode.replace(/[^A-Za-z0-9]/g, "").length !== 10 || mfa.isPending}
            >
              {mfa.isPending ? "Verifying…" : "Verify"}
            </Button>
            {switcher}
          </form>
        </AuthCard>
      );
    }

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
          {switcher}
        </form>
      </AuthCard>
    );
  }

  if (step === "forgot") {
    return (
      <ForgotPasswordForm
        initialLogin={username}
        onBack={() => {
          setStep("password");
        }}
      />
    );
  }

  return (
    <AuthCard title="Sign in">
      <form className="space-y-3" onSubmit={submitPassword}>
        <TextField
          label="Username or e-mail"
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
        {forgotPasswordAvailable ? (
          <button
            type="button"
            className="text-sm text-sky-700 underline dark:text-sky-400"
            onClick={() => {
              login.reset();
              setPassword("");
              setStep("forgot");
            }}
          >
            Forgot password?
          </button>
        ) : null}
      </form>
    </AuthCard>
  );
}
