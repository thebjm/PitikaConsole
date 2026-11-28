import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "../../components/ui";
import { queryKeys } from "../../lib/api";
import { useSession } from "../../lib/session";
import { MfaEnroll } from "./MfaEnroll";

/** Account security: shows MFA state and lets the user move TOTP to a new authenticator. */
export function SecurityPanel() {
  const session = useSession();
  const queryClient = useQueryClient();
  const [enrolling, setEnrolling] = useState(false);
  const [done, setDone] = useState(false);
  return (
    <div className="h-full max-w-lg overflow-y-auto p-6 text-sm text-slate-800 dark:text-slate-200">
      <h1 className="mb-3 text-lg font-semibold">Account security</h1>
      <dl className="mb-4 grid grid-cols-[auto_1fr] gap-x-6 gap-y-1">
        <dt className="text-slate-500">User</dt>
        <dd>{session.user.username}</dd>
        <dt className="text-slate-500">Role</dt>
        <dd>{session.user.role}</dd>
        <dt className="text-slate-500">Two-factor</dt>
        <dd>{session.user.mfaEnabled ? "On (authenticator app)" : "Off"}</dd>
      </dl>
      {done ? (
        <p className="mb-3 text-emerald-600 dark:text-emerald-400">
          Two-factor authentication updated. Other sessions were signed out.
        </p>
      ) : null}
      {enrolling ? (
        <MfaEnroll
          onEnrolled={() => {
            setEnrolling(false);
            setDone(true);
            void queryClient.invalidateQueries({ queryKey: queryKeys.me });
          }}
        />
      ) : (
        <Button
          variant="primary"
          onClick={() => {
            setEnrolling(true);
            setDone(false);
          }}
        >
          {session.user.mfaEnabled
            ? "Move to a new authenticator"
            : "Turn on two-factor authentication"}
        </Button>
      )}
    </div>
  );
}
