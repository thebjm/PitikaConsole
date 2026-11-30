import { useState } from "react";
import type { ReactNode, SyntheticEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, ErrorText, TextField } from "../../components/ui";
import { apiClient, queryKeys } from "../../lib/api";
import { useSession } from "../../lib/session";
import { PasswordChecklist } from "./PasswordChecklist";
import { meetsPolicy } from "../../lib/passwordPolicy";
import { ChangePasswordForm } from "./AccountScreens";
import { RecoveryCodesView } from "./RecoveryCodes";
import { MfaEnroll } from "./MfaEnroll";

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="mb-6 border-t border-slate-200 pt-4 dark:border-slate-800">
      <h2 className="mb-2 text-base font-semibold">{title}</h2>
      {children}
    </section>
  );
}

/** Password + current code (or a recovery code): proves it is really you. */
function ReauthFields({
  local,
  password,
  setPassword,
  factor,
  setFactor,
}: {
  local: boolean;
  password: string;
  setPassword: (v: string) => void;
  factor: string;
  setFactor: (v: string) => void;
}) {
  return (
    <>
      {local ? (
        <TextField
          label="Your sign-in password"
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => {
            setPassword(e.target.value);
          }}
        />
      ) : null}
      <TextField
        label="Code from the authenticator, or a recovery code"
        autoComplete="one-time-code"
        value={factor}
        onChange={(e) => {
          setFactor(e.target.value.toUpperCase());
        }}
      />
    </>
  );
}

function secondFactor(value: string): { code: string } | { recoveryCode: string } {
  const compact = value.replace(/[\s-]/g, "");
  return /^\d{6}$/.test(compact) ? { code: compact } : { recoveryCode: value };
}

function MasterPasswordSection() {
  const session = useSession();
  const queryClient = useQueryClient();
  const level = session.passwordPolicies?.master;
  const vault = useQuery({
    queryKey: queryKeys.vault,
    queryFn: ({ signal }) => apiClient.getVaultStatus(signal),
  });
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const change = useMutation({
    mutationFn: () =>
      apiClient.changeMasterPassword({ currentMasterPassword: current, newMasterPassword: next }),
    onSuccess: (status) => {
      queryClient.setQueryData(queryKeys.vault, status);
      setCurrent("");
      setNext("");
      setConfirm("");
      setDone(true);
    },
  });
  if (vault.data === undefined) return null;
  if (vault.data.access === "none") {
    return (
      <p className="text-slate-600 dark:text-slate-400">
        You have no vault master password yet. The superuser or an admin gives you one; you then
        choose your own at the first unlock.
      </p>
    );
  }
  const submit = (event: SyntheticEvent) => {
    event.preventDefault();
    setDone(false);
    if (!meetsPolicy(next, level, session.user.username)) {
      setLocalError("The new master password does not meet the policy.");
    } else if (next !== confirm) {
      setLocalError("The new master passwords do not match.");
    } else {
      setLocalError(null);
      change.mutate();
    }
  };
  return (
    <form className="max-w-sm space-y-3" onSubmit={submit} noValidate>
      <p className="text-slate-600 dark:text-slate-400">
        Your master password is only yours: changing it does not affect anyone else, and saved
        credentials stay as they are.
      </p>
      <TextField
        label="Current master password"
        type="password"
        autoComplete="current-password"
        value={current}
        onChange={(e) => {
          setCurrent(e.target.value);
        }}
      />
      <TextField
        label="New master password"
        type="password"
        autoComplete="new-password"
        value={next}
        onChange={(e) => {
          setNext(e.target.value);
        }}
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
      />
      {localError ? (
        <p role="alert" className="text-rose-600 dark:text-rose-400">
          {localError}
        </p>
      ) : null}
      <ErrorText error={change.error} />
      {done ? (
        <p className="text-emerald-600 dark:text-emerald-400">Master password changed.</p>
      ) : null}
      <Button type="submit" variant="primary" disabled={change.isPending || current === ""}>
        {change.isPending ? "Saving…" : "Change master password"}
      </Button>
    </form>
  );
}

function EmailSection() {
  const session = useSession();
  const queryClient = useQueryClient();
  const [email, setEmail] = useState(session.user.email ?? "");
  const [password, setPassword] = useState("");
  const local = session.user.source !== "ldap";
  const save = useMutation({
    mutationFn: () =>
      apiClient.updateOwnEmail({
        email: email.trim() === "" ? null : email.trim(),
        ...(local ? { password } : {}),
      }),
    onSuccess: () => {
      setPassword("");
      void queryClient.invalidateQueries({ queryKey: queryKeys.me });
    },
  });
  return (
    <form
      className="max-w-sm space-y-3"
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate();
      }}
    >
      <p className="text-slate-600 dark:text-slate-400">
        Used for "Lost authenticator?" reset links when the server has mail set up
        {session.user.isSuperuser === true ? ", and to sign in as the superuser" : ""}.
      </p>
      <TextField
        label="E-mail"
        type="email"
        autoComplete="email"
        value={email}
        onChange={(e) => {
          setEmail(e.target.value);
        }}
      />
      {local ? (
        <TextField
          label="Your sign-in password"
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => {
            setPassword(e.target.value);
          }}
        />
      ) : null}
      <ErrorText error={save.error} />
      {save.isSuccess ? <p className="text-emerald-600 dark:text-emerald-400">Saved.</p> : null}
      <Button type="submit" disabled={save.isPending || (local && password === "")}>
        Save e-mail
      </Button>
    </form>
  );
}

function TwoFactorSection() {
  const session = useSession();
  const queryClient = useQueryClient();
  const local = session.user.source !== "ldap";
  const status = useQuery({
    queryKey: queryKeys.recoveryCodes,
    queryFn: ({ signal }) => apiClient.recoveryCodesStatus(signal),
    enabled: session.user.mfaEnabled,
  });
  const [password, setPassword] = useState("");
  const [factor, setFactor] = useState("");
  const [codes, setCodes] = useState<string[] | null>(null);
  const regenerate = useMutation({
    mutationFn: () =>
      apiClient.regenerateRecoveryCodes({
        ...(local ? { password } : {}),
        ...secondFactor(factor),
      }),
    onSuccess: (response) => {
      setPassword("");
      setFactor("");
      setCodes(response.codes);
      void status.refetch();
    },
  });
  const replace = useMutation({
    mutationFn: () =>
      apiClient.replaceAuthenticator({
        ...(local ? { password } : {}),
        ...secondFactor(factor),
      }),
    onSuccess: () => {
      // The session now waits for the new authenticator; the sign-in screen takes over.
      void queryClient.invalidateQueries({ queryKey: queryKeys.me });
    },
  });
  const [enrolling, setEnrolling] = useState(false);
  const [confirmOff, setConfirmOff] = useState(false);
  const required = session.user.mfaRequired !== false;
  const disable = useMutation({
    mutationFn: () => apiClient.disableOwnMfa({ password, ...secondFactor(factor) }),
    onSuccess: () => {
      setPassword("");
      setFactor("");
      setConfirmOff(false);
      void queryClient.invalidateQueries({ queryKey: queryKeys.me });
    },
  });
  if (session.user.mfaRequirement === "off") {
    return (
      <div className="max-w-sm space-y-2" data-testid="mfa-off-by-admin">
        <p>Two-factor authentication is turned off by your administrator.</p>
        <p className="text-xs text-slate-500 dark:text-slate-400">
          {session.user.mfaEnabled
            ? "You are not asked for a code at sign-in. Your authenticator app and recovery codes are kept and work again if 2FA is turned back on."
            : "You are not asked for a code at sign-in."}
        </p>
      </div>
    );
  }
  if (!session.user.mfaEnabled) {
    if (enrolling) {
      return (
        <div className="max-w-sm" data-testid="mfa-turn-on">
          <MfaEnroll
            onEnrolled={() => {
              setEnrolling(false);
              void queryClient.invalidateQueries({ queryKey: queryKeys.me });
            }}
          />
          <Button
            variant="ghost"
            className="mt-2"
            onClick={() => {
              setEnrolling(false);
            }}
          >
            Cancel
          </Button>
        </div>
      );
    }
    return (
      <div className="max-w-sm space-y-3">
        <p>Two-factor authentication is off for this account.</p>
        <p className="text-xs text-slate-500 dark:text-slate-400">
          {required
            ? "Your organisation requires it: you will be asked to set it up at your next sign-in."
            : "It is optional for you. Turning it on means a code from an authenticator app is asked for at every sign-in."}
        </p>
        <Button
          variant="primary"
          onClick={() => {
            setEnrolling(true);
          }}
        >
          Turn on 2FA
        </Button>
      </div>
    );
  }
  if (codes !== null) {
    return (
      <div className="max-w-sm">
        <RecoveryCodesView
          codes={codes}
          onDone={() => {
            setCodes(null);
          }}
        />
      </div>
    );
  }
  const ready = factor.trim() !== "" && (!local || password !== "");
  return (
    <div className="max-w-sm space-y-3">
      <p className="text-slate-600 dark:text-slate-400">
        Recovery codes left:{" "}
        <strong className="text-slate-900 dark:text-slate-100">
          {status.data?.remaining ?? "…"}
        </strong>
        {status.data?.remaining === 0 ? " — create new ones now." : ""}
      </p>
      <ReauthFields
        local={local}
        password={password}
        setPassword={setPassword}
        factor={factor}
        setFactor={setFactor}
      />
      <ErrorText error={regenerate.error ?? replace.error} />
      <div className="flex flex-wrap gap-2">
        <Button
          disabled={!ready || regenerate.isPending}
          onClick={() => {
            regenerate.mutate();
          }}
        >
          New recovery codes
        </Button>
        <Button
          variant="primary"
          disabled={!ready || replace.isPending}
          onClick={() => {
            replace.mutate();
          }}
        >
          Move to a new authenticator
        </Button>
      </div>
      <p className="text-xs text-slate-500 dark:text-slate-400">
        New recovery codes replace the old ones. Moving to a new authenticator signs out your other
        sessions and shows a new QR code.
      </p>
      <div className="border-t border-slate-200 pt-3 dark:border-slate-800">
        {required ? (
          <p className="text-xs text-slate-500 dark:text-slate-400" data-testid="mfa-off-blocked">
            Your organisation&apos;s 2FA policy requires two-factor authentication for your account,
            so it cannot be turned off.
          </p>
        ) : confirmOff ? (
          <div className="space-y-2" data-testid="mfa-turn-off">
            <p className="text-xs text-amber-700 dark:text-amber-400">
              Turning 2FA off removes your authenticator and recovery codes; you will sign in with
              only your password. Enter your password and a current code above, then confirm.
            </p>
            {!local ? (
              <TextField
                label="Your AD/LDAP password"
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(e) => {
                  setPassword(e.target.value);
                }}
              />
            ) : null}
            <ErrorText error={disable.error} />
            <div className="flex flex-wrap gap-2">
              <Button
                variant="danger"
                disabled={factor.trim() === "" || password === "" || disable.isPending}
                onClick={() => {
                  disable.mutate();
                }}
              >
                Turn off 2FA
              </Button>
              <Button
                variant="ghost"
                onClick={() => {
                  setConfirmOff(false);
                }}
              >
                Cancel
              </Button>
            </div>
          </div>
        ) : (
          <Button
            onClick={() => {
              setConfirmOff(true);
            }}
          >
            Turn off 2FA…
          </Button>
        )}
      </div>
    </div>
  );
}

/** Your profile: password, e-mail, vault master password, two-factor and recovery codes. */
export function SecurityPanel() {
  const session = useSession();
  const queryClient = useQueryClient();
  const [passwordDone, setPasswordDone] = useState(false);
  const local = session.user.source !== "ldap";
  return (
    <div className="h-full max-w-2xl overflow-y-auto p-6 text-sm text-slate-800 dark:text-slate-200">
      <h1 className="mb-3 text-lg font-semibold">Account security</h1>
      <dl className="mb-4 grid grid-cols-[auto_1fr] gap-x-6 gap-y-1">
        <dt className="text-slate-500">User</dt>
        <dd>{session.user.username}</dd>
        <dt className="text-slate-500">Role</dt>
        <dd>
          {session.user.role}
          {session.user.isSuperuser === true ? " · superuser (organisation head)" : ""}
        </dd>
        <dt className="text-slate-500">Two-factor</dt>
        <dd>{session.user.mfaEnabled ? "On (authenticator app)" : "Off"}</dd>
      </dl>
      {local ? (
        <Section title="Sign-in password">
          <div className="max-w-sm">
            {passwordDone ? (
              <p className="mb-2 text-emerald-600 dark:text-emerald-400">
                Password changed. Your other sessions were signed out.
              </p>
            ) : null}
            <ChangePasswordForm
              username={session.user.username}
              level={session.passwordPolicies?.login}
              onChanged={() => {
                setPasswordDone(true);
                void queryClient.invalidateQueries({ queryKey: queryKeys.me });
              }}
            />
          </div>
        </Section>
      ) : (
        <Section title="Sign-in password">
          <p>You sign in with your AD/LDAP password; change it in the directory.</p>
        </Section>
      )}
      <Section title="Vault master password">
        <MasterPasswordSection />
      </Section>
      <Section title="Two-factor authentication">
        <TwoFactorSection />
      </Section>
      <Section title="E-mail">
        <EmailSection />
      </Section>
    </div>
  );
}
