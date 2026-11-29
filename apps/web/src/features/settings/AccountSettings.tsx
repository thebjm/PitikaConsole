import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  DEFAULT_MAIL_CONFIG,
  PASSWORD_POLICY_DESCRIPTIONS,
  PasswordPolicyLevelSchema,
  SmtpSecuritySchema,
  mailConfigProblems,
} from "@pitikaconsole/shared";
import type { MailConfig, PasswordPolicyLevel } from "@pitikaconsole/shared";
import { Button, ErrorText, SelectField, TextField } from "../../components/ui";
import { apiClient, queryKeys } from "../../lib/api";
import { useSession } from "../../lib/session";

const SECTION = "rounded-lg border border-slate-200 p-4 dark:border-slate-800";
const HINT = "mt-1 text-xs text-slate-500 dark:text-slate-400";
const mailKey = queryKeys.mailSettings;

const POLICY_LABELS: Record<PasswordPolicyLevel, string> = {
  strong: "Strong",
  moderate: "Moderate",
  weak: "Weak",
  none: "No complexity",
};

/** Settings → Password complexity, separately for sign-in and master passwords. */
export function PasswordPolicySection() {
  const queryClient = useQueryClient();
  const settings = useQuery({
    queryKey: queryKeys.settings,
    queryFn: ({ signal }) => apiClient.getSettings(signal),
  });
  const save = useMutation({
    mutationFn: (patch: {
      loginPasswordPolicy?: PasswordPolicyLevel;
      masterPasswordPolicy?: PasswordPolicyLevel;
    }) => apiClient.updateSettings({ security: patch }),
    onSuccess: (data) => {
      queryClient.setQueryData(queryKeys.settings, data);
      void queryClient.invalidateQueries({ queryKey: queryKeys.me });
    },
  });
  const security = settings.data?.settings.security;
  return (
    <section className={SECTION} aria-labelledby="settings-password-policy">
      <h2 id="settings-password-policy" className="mb-3 text-sm font-semibold">
        Password complexity
      </h2>
      {security === undefined ? (
        <ErrorText error={settings.error} />
      ) : (
        <div className="grid gap-3 sm:grid-cols-2">
          {(
            [
              ["loginPasswordPolicy", "Sign-in passwords", security.loginPasswordPolicy],
              ["masterPasswordPolicy", "Vault master passwords", security.masterPasswordPolicy],
            ] as const
          ).map(([key, label, value]) => (
            <div key={key}>
              <SelectField
                label={label}
                value={value}
                disabled={save.isPending}
                onChange={(event) => {
                  save.mutate({ [key]: PasswordPolicyLevelSchema.parse(event.target.value) });
                }}
              >
                {PasswordPolicyLevelSchema.options.map((level) => (
                  <option key={level} value={level}>
                    {POLICY_LABELS[level]}
                  </option>
                ))}
              </SelectField>
              <p className={HINT}>{PASSWORD_POLICY_DESCRIPTIONS[value]}</p>
            </div>
          ))}
        </div>
      )}
      <p className={HINT}>
        Checked on the server whenever a password is set. When you tighten a policy, people whose
        current password does not meet it are asked for a new one at their next sign-in (or next
        unlock, for master passwords). AD/LDAP sign-in passwords are managed by the directory and
        are not checked.
      </p>
      <ErrorText error={save.error} />
    </section>
  );
}

/** Banner and controls for the organisation head (superuser). */
export function SuperuserSection() {
  const session = useSession();
  const queryClient = useQueryClient();
  const users = useQuery({
    queryKey: queryKeys.users,
    queryFn: ({ signal }) => apiClient.listUsers(signal),
  });
  const [userId, setUserId] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const exists = session.superuserExists === true;
  const iAm = session.user.isSuperuser === true;
  const done = () => {
    setPassword("");
    void queryClient.invalidateQueries({ queryKey: queryKeys.users });
    void queryClient.invalidateQueries({ queryKey: queryKeys.me });
  };
  const designate = useMutation({
    mutationFn: () => apiClient.designateSuperuser({ userId, email: email.trim() }),
    onSuccess: done,
  });
  const transfer = useMutation({
    mutationFn: () => apiClient.transferSuperuser({ userId, email: email.trim(), password }),
    onSuccess: done,
  });
  const current = users.data?.find((u) => u.isSuperuser === true);
  const candidates = (users.data ?? []).filter(
    (u) => u.role === "admin" && u.source !== "ldap" && !u.disabled && u.isSuperuser !== true,
  );
  if (exists && !iAm) {
    return (
      <section className={SECTION} aria-labelledby="settings-superuser">
        <h2 id="settings-superuser" className="mb-1 text-sm font-semibold">
          Superuser (organisation head)
        </h2>
        <p className="text-sm">
          {current ? `${current.username}${current.email ? ` · ${current.email}` : ""}` : "Set"}.
          Only the superuser can hand the role to someone else.
        </p>
      </section>
    );
  }
  return (
    <section
      className={
        exists
          ? SECTION
          : "rounded-lg border border-amber-300 bg-amber-50 p-4 dark:border-amber-800 dark:bg-amber-950"
      }
      aria-labelledby="settings-superuser"
    >
      <h2 id="settings-superuser" className="mb-1 text-sm font-semibold">
        Superuser (organisation head)
      </h2>
      <p className="mb-3 text-sm">
        {exists
          ? "You are the superuser. You can hand the role to another local admin; you stay an admin."
          : "No superuser yet. Choose the organisation head once: they sign in with their e-mail, can unlock users, reset vault access and 2FA, and make or remove admins. After this, only they can transfer the role."}
      </p>
      <div className="grid gap-3 sm:grid-cols-3">
        <SelectField
          label="Local admin"
          value={userId}
          onChange={(event) => {
            setUserId(event.target.value);
            const user = users.data?.find((u) => u.id === event.target.value);
            if (user?.email) setEmail(user.email);
          }}
        >
          <option value="">Choose…</option>
          {candidates.map((u) => (
            <option key={u.id} value={u.id}>
              {u.username}
              {u.id === session.user.id ? " (you)" : ""}
            </option>
          ))}
        </SelectField>
        <TextField
          label="Their e-mail"
          type="email"
          value={email}
          onChange={(event) => {
            setEmail(event.target.value);
          }}
        />
        {exists ? (
          <TextField
            label="Your sign-in password"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(event) => {
              setPassword(event.target.value);
            }}
          />
        ) : null}
      </div>
      <p className={HINT}>
        Only enabled local (not AD/LDAP) admins can be the superuser, so it still works when the
        directory is down.
      </p>
      <ErrorText error={designate.error ?? transfer.error} />
      <Button
        className="mt-2"
        variant="primary"
        disabled={
          userId === "" ||
          email.trim() === "" ||
          (exists && password === "") ||
          designate.isPending ||
          transfer.isPending
        }
        onClick={() => {
          if (exists) {
            if (window.confirm("Hand the superuser role over? You cannot take it back yourself."))
              transfer.mutate();
          } else designate.mutate();
        }}
      >
        {exists ? "Transfer the superuser role" : "Make superuser"}
      </Button>
    </section>
  );
}

/** Upgraded installs: the old shared master password, until it is retired. */
export function SharedMasterPasswordSection() {
  const queryClient = useQueryClient();
  const vault = useQuery({
    queryKey: queryKeys.vault,
    queryFn: ({ signal }) => apiClient.getVaultStatus(signal),
  });
  const retire = useMutation({
    mutationFn: () => apiClient.retireSharedMasterPassword(),
    onSuccess: (status) => {
      queryClient.setQueryData(queryKeys.vault, status);
    },
  });
  if (vault.data?.legacySharedPassword !== true) return null;
  return (
    <section className={SECTION} aria-labelledby="settings-shared-master">
      <h2 id="settings-shared-master" className="mb-1 text-sm font-semibold">
        Old shared master password
      </h2>
      <p className="text-sm">
        This server was upgraded from a single shared master password. Admins who unlock with it get
        their own copy. Once every admin has their own master password, retire it so it stops
        working.
      </p>
      <ErrorText error={retire.error} />
      <Button
        className="mt-2"
        variant="danger"
        disabled={retire.isPending}
        onClick={() => {
          if (window.confirm("Retire the old shared master password? This cannot be undone."))
            retire.mutate();
        }}
      >
        Retire it
      </Button>
    </section>
  );
}

/** Optional SMTP, for "Lost authenticator?" reset links. */
export function MailSection() {
  const queryClient = useQueryClient();
  const saved = useQuery({
    queryKey: mailKey,
    queryFn: ({ signal }) => apiClient.getMailSettings(signal),
  });
  const [draft, setDraft] = useState<MailConfig | null>(null);
  const [password, setPassword] = useState("");
  const [to, setTo] = useState("");
  const config = draft ?? saved.data?.config ?? DEFAULT_MAIL_CONFIG;
  const set = (patch: Partial<MailConfig>) => {
    setDraft({ ...config, ...patch });
  };
  const save = useMutation({
    mutationFn: () =>
      apiClient.updateMailSettings({ config, ...(password === "" ? {} : { password }) }),
    onSuccess: (data) => {
      queryClient.setQueryData(mailKey, data);
      setDraft(null);
      setPassword("");
    },
  });
  const test = useMutation({
    mutationFn: () =>
      apiClient.testMail({ to: to.trim(), config, ...(password === "" ? {} : { password }) }),
  });
  const problems = mailConfigProblems(config);
  return (
    <section className={SECTION} aria-labelledby="settings-mail">
      <h2 id="settings-mail" className="mb-1 text-sm font-semibold">
        E-mail (SMTP, optional)
      </h2>
      <p className="mb-3 text-xs text-slate-500 dark:text-slate-400">
        Only used for &quot;Lost authenticator?&quot; reset links. Without it, recovery codes and an
        admin or superuser reset still work.
      </p>
      <label className="mb-3 flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={config.enabled}
          onChange={(e) => {
            set({ enabled: e.target.checked });
          }}
        />
        Send reset links by e-mail
      </label>
      <div className="grid gap-3 sm:grid-cols-3">
        <TextField
          label="SMTP server"
          value={config.host}
          onChange={(e) => {
            set({ host: e.target.value });
          }}
        />
        <TextField
          label="Port"
          type="number"
          value={String(config.port)}
          onChange={(e) => {
            set({ port: Number(e.target.value) || 0 });
          }}
        />
        <SelectField
          label="Security"
          value={config.security}
          onChange={(e) => {
            const security = SmtpSecuritySchema.parse(e.target.value);
            set({ security, port: security === "tls" ? 465 : security === "starttls" ? 587 : 25 });
          }}
        >
          <option value="starttls">STARTTLS (587)</option>
          <option value="tls">TLS / SMTPS (465)</option>
          <option value="none">None (lab only)</option>
        </SelectField>
        <TextField
          label="User name (optional)"
          value={config.username}
          autoComplete="off"
          onChange={(e) => {
            set({ username: e.target.value });
          }}
        />
        <TextField
          label={
            saved.data?.passwordSet === true ? "Password (saved; type to replace)" : "Password"
          }
          type="password"
          value={password}
          autoComplete="new-password"
          onChange={(e) => {
            setPassword(e.target.value);
          }}
        />
        <label className="flex items-center gap-2 self-end pb-2 text-sm">
          <input
            type="checkbox"
            checked={config.verifyCertificate}
            onChange={(e) => {
              set({ verifyCertificate: e.target.checked });
            }}
          />
          Check the server certificate
        </label>
        <TextField
          label="From address"
          type="email"
          value={config.from}
          onChange={(e) => {
            set({ from: e.target.value });
          }}
        />
        <TextField
          label="From name"
          value={config.fromName}
          onChange={(e) => {
            set({ fromName: e.target.value });
          }}
        />
        <TextField
          label="PitikaConsole address for links"
          placeholder="https://192.168.77.129:8443"
          value={config.publicUrl}
          onChange={(e) => {
            set({ publicUrl: e.target.value });
          }}
        />
      </div>
      {problems.length > 0 ? (
        <p className="mt-2 text-xs text-amber-700 dark:text-amber-400">{problems.join(" · ")}</p>
      ) : null}
      <p className={HINT}>The password is stored encrypted with the server key (auth.key).</p>
      <ErrorText error={save.error ?? saved.error} />
      <div className="mt-2 flex flex-wrap items-end gap-2">
        <Button
          variant="primary"
          disabled={save.isPending || (draft === null && password === "")}
          onClick={() => {
            save.mutate();
          }}
        >
          Save
        </Button>
        <TextField
          label="Send a test to"
          type="email"
          value={to}
          onChange={(e) => {
            setTo(e.target.value);
          }}
        />
        <Button
          disabled={test.isPending || to.trim() === "" || config.host === ""}
          onClick={() => {
            test.mutate();
          }}
        >
          {test.isPending ? "Sending…" : "Test"}
        </Button>
      </div>
      {test.data ? (
        <p
          role="status"
          className={
            test.data.ok
              ? "mt-2 text-sm text-emerald-600 dark:text-emerald-400"
              : "mt-2 text-sm text-rose-600 dark:text-rose-400"
          }
        >
          {test.data.message}
        </p>
      ) : null}
      <ErrorText error={test.error} />
    </section>
  );
}
