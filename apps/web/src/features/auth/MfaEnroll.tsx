import { useState } from "react";
import type { SyntheticEvent } from "react";
import { useMutation } from "@tanstack/react-query";
import type { LoginResponse } from "@pitikaconsole/shared";
import { Button, ErrorText, TextField } from "../../components/ui";
import { apiClient } from "../../lib/api";
import { RecoveryCodesView } from "./RecoveryCodes";

/** TOTP enrolment: show the QR code / secret, then confirm with a first code. */
export function MfaEnroll({ onEnrolled }: { onEnrolled: (response: LoginResponse) => void }) {
  const [code, setCode] = useState("");
  const [issued, setIssued] = useState<LoginResponse | null>(null);
  const enroll = useMutation({ mutationFn: () => apiClient.enrollMfa() });
  const verify = useMutation({
    mutationFn: () => apiClient.verifyMfa(code),
    onSuccess: (response) => {
      // Show the one-time recovery codes before moving on.
      if (response.recoveryCodes !== undefined && response.recoveryCodes.length > 0) {
        setIssued(response);
      } else {
        onEnrolled(response);
      }
    },
    onError: () => {
      setCode("");
    },
  });

  if (issued !== null) {
    return (
      <RecoveryCodesView
        codes={issued.recoveryCodes ?? []}
        onDone={() => {
          onEnrolled(issued);
        }}
      />
    );
  }

  if (!enroll.data) {
    return (
      <div className="space-y-3">
        <p className="text-sm text-slate-600 dark:text-slate-400">
          Use an authenticator app such as Aegis, 2FAS, Google Authenticator or your password
          manager. You will scan a QR code and enter the 6-digit code it shows.
        </p>
        <ErrorText error={enroll.error} />
        <Button
          variant="primary"
          onClick={() => {
            enroll.mutate();
          }}
          disabled={enroll.isPending}
        >
          {enroll.isPending ? "Preparing…" : "Show QR code"}
        </Button>
      </div>
    );
  }

  const submit = (event: SyntheticEvent) => {
    event.preventDefault();
    verify.mutate();
  };

  return (
    <form className="space-y-3" onSubmit={submit}>
      <img
        src={enroll.data.qrSvgDataUrl}
        alt="QR code for your authenticator app"
        className="mx-auto h-48 w-48 rounded bg-white p-1"
      />
      <details className="text-xs text-slate-600 dark:text-slate-400">
        <summary className="cursor-pointer">Can't scan? Enter the key manually</summary>
        <code className="mt-1 block font-mono text-sm break-all select-all">
          {enroll.data.secret}
        </code>
      </details>
      <TextField
        label="Code from the app"
        inputMode="numeric"
        autoComplete="one-time-code"
        maxLength={6}
        value={code}
        onChange={(e) => {
          setCode(e.target.value.replace(/\D/g, ""));
        }}
        required
      />
      <ErrorText error={verify.error} />
      <Button
        type="submit"
        variant="primary"
        className="w-full"
        disabled={code.length !== 6 || verify.isPending}
      >
        {verify.isPending ? "Checking…" : "Turn on two-factor authentication"}
      </Button>
    </form>
  );
}
