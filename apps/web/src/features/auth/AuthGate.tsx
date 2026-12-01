import { useState } from "react";
import type { ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AuthCard, Button, ErrorText } from "../../components/ui";
import { apiClient, queryKeys } from "../../lib/api";
import { isApiError } from "../../lib/errors";
import { SessionContext } from "../../lib/session";
import { readMfaResetToken } from "../../lib/mfaReset";
import { readPasswordResetToken } from "../../lib/passwordReset";
import { ForcedPasswordChange, MfaResetConfirm } from "./AccountScreens";
import { LoginForm } from "./LoginForm";
import { PasswordResetConfirm } from "./PasswordReset";
import { MfaEnroll } from "./MfaEnroll";
import { SetupWizard } from "./SetupWizard";

function Loading() {
  return (
    <div
      className="flex min-h-full items-center justify-center text-sm text-slate-500"
      role="status"
    >
      Loading…
    </div>
  );
}

/** Chooses between first-run setup, sign-in, MFA enrolment and the app itself. */
export function AuthGate({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const [resetToken, setResetToken] = useState(readMfaResetToken);
  const [passwordToken, setPasswordToken] = useState(readPasswordResetToken);
  const setup = useQuery({
    queryKey: queryKeys.setupStatus,
    queryFn: ({ signal }) => apiClient.getSetupStatus(signal),
  });
  const me = useQuery({
    queryKey: queryKeys.me,
    queryFn: ({ signal }) => apiClient.me(signal),
    enabled: setup.data?.setupComplete === true,
    retry: false,
  });

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.setupStatus });
    void queryClient.invalidateQueries({ queryKey: queryKeys.me });
  };

  if (setup.isPending) return <Loading />;
  if (setup.isError) {
    return (
      <AuthCard title="Cannot reach the server">
        <ErrorText error={setup.error} />
        <Button
          className="mt-3"
          onClick={() => {
            void setup.refetch();
          }}
        >
          Try again
        </Button>
      </AuthCard>
    );
  }
  if (!setup.data.setupComplete) return <SetupWizard onDone={refresh} />;
  if (resetToken !== null) {
    return (
      <MfaResetConfirm
        token={resetToken}
        onDone={() => {
          setResetToken(null);
          refresh();
        }}
      />
    );
  }
  if (passwordToken !== null) {
    return (
      <PasswordResetConfirm
        token={passwordToken}
        onDone={() => {
          setPasswordToken(null);
          refresh();
        }}
      />
    );
  }
  if (me.isPending) return <Loading />;
  if (me.isError) {
    if (isApiError(me.error, 401)) {
      return (
        <LoginForm
          onSignedIn={refresh}
          forgotPasswordAvailable={setup.data.passwordResetAvailable === true}
        />
      );
    }
    return (
      <AuthCard title="Something went wrong">
        <ErrorText error={me.error} />
        <Button
          className="mt-3"
          onClick={() => {
            void me.refetch();
          }}
        >
          Try again
        </Button>
      </AuthCard>
    );
  }
  if (me.data.state === "mfa_pending") return <LoginForm initialStep="code" onSignedIn={refresh} />;
  if (me.data.state === "mfa_enrollment_required") {
    return (
      <AuthCard title="Set up two-factor authentication">
        <p className="mb-3 text-sm text-slate-600 dark:text-slate-400">
          Your organisation&apos;s two-factor policy requires an authenticator app for this account.
        </p>
        <MfaEnroll onEnrolled={refresh} />
        <Button
          variant="ghost"
          className="mt-3 w-full"
          onClick={() => {
            void apiClient.logout().finally(refresh);
          }}
        >
          Sign out
        </Button>
      </AuthCard>
    );
  }
  if (me.data.user.passwordChangeRequired === true) {
    return (
      <ForcedPasswordChange
        username={me.data.user.username}
        level={me.data.passwordPolicies?.login}
        onDone={refresh}
      />
    );
  }
  return <SessionContext.Provider value={me.data}>{children}</SessionContext.Provider>;
}
