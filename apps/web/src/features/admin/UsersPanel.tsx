import { useState } from "react";
import type { SyntheticEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RoleSchema } from "@pitikaconsole/shared";
import type {
  ResetVaultPasswordResponse,
  Role,
  UpdateUserRequest,
  User,
} from "@pitikaconsole/shared";
import { REQUIREMENT_LABELS, describeEffective, mfaPolicyKey } from "../../lib/mfaPolicy";
import { Button, Dialog, ErrorText, SelectField, TextField } from "../../components/ui";
import { PasswordChecklist } from "../auth/PasswordChecklist";
import { apiClient, queryKeys } from "../../lib/api";
import { useSession } from "../../lib/session";
import { isApiError } from "../../lib/errors";

function NewUserForm({ onDone }: { onDone: () => void }) {
  const queryClient = useQueryClient();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [role, setRole] = useState<Role>("operator");
  const [email, setEmail] = useState("");
  const [mustChange, setMustChange] = useState(true);
  const session = useSession();
  const create = useMutation({
    mutationFn: () =>
      apiClient.createUser({
        username,
        password,
        role,
        mustChangePassword: mustChange,
        ...(email.trim() === "" ? {} : { email: email.trim() }),
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.users });
      onDone();
    },
  });
  const submit = (event: SyntheticEvent) => {
    event.preventDefault();
    create.mutate();
  };
  return (
    <form
      onSubmit={submit}
      className="mb-4 space-y-3 rounded-lg border border-slate-200 p-4 dark:border-slate-800"
      aria-label="New user"
    >
      <div className="grid gap-3 sm:grid-cols-4">
        <TextField
          label="Username"
          value={username}
          onChange={(e) => {
            setUsername(e.target.value);
          }}
          required
          autoComplete="off"
        />
        <TextField
          label="Initial password"
          type="password"
          value={password}
          onChange={(e) => {
            setPassword(e.target.value);
          }}
          required
          autoComplete="new-password"
        />
        <TextField
          label="E-mail (optional)"
          type="email"
          value={email}
          onChange={(e) => {
            setEmail(e.target.value);
          }}
          autoComplete="off"
        />
        <SelectField
          label="Role"
          value={role}
          onChange={(e) => {
            setRole(RoleSchema.parse(e.target.value));
          }}
        >
          {RoleSchema.options.map((r) => (
            <option key={r} value={r}>
              {r}
            </option>
          ))}
        </SelectField>
      </div>
      <PasswordChecklist
        password={password}
        username={username}
        level={session.passwordPolicies?.login}
      />
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={mustChange}
          onChange={(e) => {
            setMustChange(e.target.checked);
          }}
        />
        Must choose their own password at first sign-in
      </label>
      <ErrorText error={create.error} />
      <div className="flex gap-2">
        <Button type="submit" variant="primary" disabled={create.isPending}>
          Create user
        </Button>
        <Button onClick={onDone}>Cancel</Button>
      </div>
    </form>
  );
}

function TemporaryMasterPassword({ value, onDone }: { value: string; onDone: () => void }) {
  return (
    <div className="mt-1 rounded-md border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200">
      <p className="mb-1">
        Temporary master password (shown once). Give it to the user privately; they must choose
        their own at the first unlock.
      </p>
      <code className="block font-mono text-sm break-all select-all">{value}</code>
      <div className="mt-1 flex gap-2">
        <Button
          variant="ghost"
          onClick={() => {
            void navigator.clipboard.writeText(value);
          }}
        >
          Copy
        </Button>
        <Button variant="ghost" onClick={onDone}>
          Done
        </Button>
      </div>
    </div>
  );
}

const SHARED_RESULT: Record<ResetVaultPasswordResponse["shared"], string> = {
  kept: "Their shared vault access was kept.",
  removed: "Their shared vault access was removed: give it again once they have unlocked.",
  none: "They had no shared vault access.",
};

/**
 * Superuser: reset someone's forgotten vault master password (their own too). With the vault
 * recovery key their personal logins are kept; without it their personal vault is emptied.
 */
function ResetVaultDialog({
  user,
  open,
  onClose,
}: {
  user: User;
  open: boolean;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [useKey, setUseKey] = useState(true);
  const [recoveryKey, setRecoveryKey] = useState("");
  const [typed, setTyped] = useState("");
  const [result, setResult] = useState<ResetVaultPasswordResponse | null>(null);
  const recovery = useQuery({
    queryKey: queryKeys.recoveryKey,
    queryFn: ({ signal }) => apiClient.getRecoveryKeyStatus(signal),
    enabled: open,
  });
  const keyExists = recovery.data?.exists === true;
  const withKey = useKey && keyExists;
  const reset = useMutation({
    mutationFn: () =>
      apiClient.resetVaultPassword(user.id, {
        ...(withKey ? { recoveryKey: recoveryKey.trim() } : {}),
        ...(typed !== "" ? { confirmEmpty: typed } : {}),
      }),
    onSuccess: (response) => {
      setResult(response);
      setRecoveryKey("");
      void queryClient.invalidateQueries({ queryKey: queryKeys.users });
      void queryClient.invalidateQueries({ queryKey: queryKeys.vault });
    },
  });
  const notCovered = isApiError(reset.error, 409, "personal_not_covered");
  const needsTyping = !withKey || notCovered;
  const close = () => {
    setTyped("");
    setRecoveryKey("");
    setResult(null);
    reset.reset();
    onClose();
  };
  return (
    <Dialog open={open} title={`Reset ${user.username}'s vault password`} onClose={close}>
      {result !== null ? (
        <div className="space-y-3 text-sm">
          <p>
            {result.personalKept
              ? "Their personal logins were kept."
              : `Their personal vault was emptied (${String(result.personalRemoved)} logins removed).`}{" "}
            {SHARED_RESULT[result.shared]}
          </p>
          <TemporaryMasterPassword value={result.temporaryMasterPassword} onDone={close} />
        </div>
      ) : (
        <div className="space-y-3 text-sm">
          <p>
            {user.username} gets a temporary master password, shown once here, and must choose their
            own at their next unlock. Their old master password stops working at once.
          </p>
          {keyExists ? (
            <div className="space-y-1">
              <label className="flex items-center gap-2">
                <input
                  type="radio"
                  name={`reset-${user.id}`}
                  checked={useKey}
                  onChange={() => {
                    setUseKey(true);
                  }}
                />
                I have the vault recovery key: keep their personal logins
              </label>
              <label className="flex items-center gap-2">
                <input
                  type="radio"
                  name={`reset-${user.id}`}
                  checked={!useKey}
                  onChange={() => {
                    setUseKey(false);
                  }}
                />
                Reset without the recovery key: their personal vault is emptied
              </label>
            </div>
          ) : (
            <p className="text-xs text-slate-500">
              No vault recovery key has been made (Settings → Vault recovery key), so their personal
              logins cannot be kept.
            </p>
          )}
          {withKey ? (
            <TextField
              label="Recovery key"
              value={recoveryKey}
              autoComplete="off"
              spellCheck={false}
              className="font-mono"
              onChange={(e) => {
                setRecoveryKey(e.target.value);
              }}
            />
          ) : null}
          {needsTyping ? (
            <div className="space-y-2 rounded-md border border-rose-300 bg-rose-50 p-2 text-rose-900 dark:border-rose-800 dark:bg-rose-950 dark:text-rose-200">
              <p>
                {notCovered
                  ? "Their personal vault is not covered by the recovery key yet (they have not unlocked since it was made). "
                  : ""}
                Every login in {user.username}&apos;s personal vault will be deleted for good.
                Shared credentials are not affected; if nobody with shared access is unlocked (you,
                now), their shared access must be given again.
              </p>
              <TextField
                label={`Type ${user.username} to confirm`}
                value={typed}
                autoComplete="off"
                onChange={(e) => {
                  setTyped(e.target.value);
                }}
              />
            </div>
          ) : null}
          {notCovered ? null : <ErrorText error={reset.error} />}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={close}>
              Cancel
            </Button>
            <Button
              variant={needsTyping ? "danger" : "primary"}
              disabled={
                reset.isPending ||
                (withKey && recoveryKey.trim() === "") ||
                (needsTyping && typed.trim().toLowerCase() !== user.username.toLowerCase())
              }
              onClick={() => {
                reset.mutate();
              }}
            >
              {reset.isPending ? "Resetting…" : "Reset vault password"}
            </Button>
          </div>
        </div>
      )}
    </Dialog>
  );
}

/** Permanent delete, confirmed by typing the username. Disable stays the reversible option. */
function DeleteUserDialog({
  user,
  open,
  onClose,
}: {
  user: User;
  open: boolean;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [typed, setTyped] = useState("");
  const remove = useMutation({
    mutationFn: () => apiClient.deleteUser(user.id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.users });
      setTyped("");
      onClose();
    },
  });
  const close = () => {
    setTyped("");
    remove.reset();
    onClose();
  };
  const matches = typed === user.username;
  return (
    <Dialog open={open} title={`Delete ${user.username}?`} onClose={close}>
      <div className="space-y-3 text-sm">
        <p>
          This permanently deletes the account: their sign-in, 2FA, vault access, personal vault
          (their own saved logins), group memberships and device access go, and their open sessions
          end. It cannot be undone.
        </p>
        <p className="text-xs text-slate-500">
          To keep the account but stop them signing in, use <strong>Disable</strong> instead (you
          can enable it again later). The audit log, recordings and scan reports keep their name.
        </p>
        {user.source === "ldap" ? (
          <p className="text-xs text-amber-700 dark:text-amber-400">
            This is an AD/LDAP user: if their directory groups still give them access, signing in
            again creates a new account for them. Remove them from those groups to keep them out.
          </p>
        ) : null}
        <TextField
          label={`Type ${user.username} to confirm`}
          value={typed}
          autoComplete="off"
          onChange={(e) => {
            setTyped(e.target.value);
          }}
        />
        <ErrorText error={remove.error} />
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={close}>
            Cancel
          </Button>
          <Button
            variant="danger"
            disabled={!matches || remove.isPending}
            onClick={() => {
              remove.mutate();
            }}
          >
            Delete user
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

function UserRow({
  user,
  isSelf,
  mfaRule,
}: {
  user: User;
  isSelf: boolean;
  /** The effective 2FA rule for this user, e.g. "Optional (group: Night shift)". */
  mfaRule: string;
}) {
  const queryClient = useQueryClient();
  const session = useSession();
  const iAmSuperuser = session.user.isSuperuser === true;
  const superuserExists = session.superuserExists === true;
  // Admins cannot change the superuser; with a superuser, only they change other admins.
  const protectedRow =
    (user.isSuperuser === true && !isSelf) ||
    (superuserExists && !iAmSuperuser && user.role === "admin" && !isSelf);
  const [temporary, setTemporary] = useState<string | null>(null);
  const [pendingGranted, setPendingGranted] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [resetting, setResetting] = useState(false);
  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.users });
  };
  const update = useMutation({
    mutationFn: (body: UpdateUserRequest) => apiClient.updateUser(user.id, body),
    onSuccess: invalidate,
  });
  const grant = useMutation({
    mutationFn: () => apiClient.grantVaultAccess(user.id),
    onSuccess: (response) => {
      if (response.temporaryMasterPassword === null) setPendingGranted(true);
      else setTemporary(response.temporaryMasterPassword);
      invalidate();
    },
  });
  const revoke = useMutation({
    mutationFn: () => apiClient.revokeVaultAccess(user.id),
    onSuccess: invalidate,
  });
  const vaultAccess = user.vaultAccess ?? "none";
  const personalVault = user.personalVault ?? "none";
  const hasMasterPassword = vaultAccess !== "none" || personalVault !== "none";
  return (
    <tr className="border-t border-slate-200 align-top dark:border-slate-800">
      <td className="py-2 pr-3 font-medium">
        {user.username}
        {isSelf ? " (you)" : ""}
        {user.isSuperuser === true ? (
          <span
            title="Organisation head: signs in with e-mail, can unlock users and reset their vault access and 2FA"
            className="ml-2 rounded bg-sky-100 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-sky-800 dark:bg-sky-950 dark:text-sky-300"
          >
            Superuser
          </span>
        ) : null}
        {user.source === "ldap" ? (
          <span
            title="Signs in through AD / LDAP; the role follows directory groups at each sign-in"
            className="ml-2 rounded bg-slate-200 px-1.5 py-0.5 text-[10px] font-semibold uppercase dark:bg-slate-800"
          >
            LDAP
          </span>
        ) : null}
        {user.email ? <div className="text-xs font-normal text-slate-500">{user.email}</div> : null}
      </td>
      <td className="py-2 pr-3">
        <select
          aria-label={`Role for ${user.username}`}
          className="rounded border border-slate-300 bg-transparent px-1 py-0.5 dark:border-slate-700"
          value={user.role}
          disabled={isSelf || protectedRow || update.isPending}
          onChange={(e) => {
            update.mutate({ role: RoleSchema.parse(e.target.value) });
          }}
        >
          {RoleSchema.options.map((r) => (
            <option
              key={r}
              value={r}
              disabled={r === "admin" && superuserExists && !iAmSuperuser && user.role !== "admin"}
            >
              {r}
            </option>
          ))}
        </select>
      </td>
      <td className="py-2 pr-3">
        {user.mfaEnabled ? "On" : "Off"}
        {user.mfaEnabled && user.recoveryCodesRemaining !== undefined ? (
          <div className="text-xs text-slate-500">{user.recoveryCodesRemaining} codes</div>
        ) : null}
      </td>
      <td className="py-2 pr-3" data-testid={`mfa-rule-${user.username}`}>
        {mfaRule}
        {user.mfaRequired === true && !user.mfaEnabled ? (
          <div className="text-xs text-amber-700 dark:text-amber-400">Set up at next sign-in</div>
        ) : null}
        {user.mfaRequirement === "off" && user.mfaEnabled ? (
          <div className="text-xs text-slate-500">Authenticator kept, not asked</div>
        ) : null}
      </td>
      <td className="py-2 pr-3">
        {vaultAccess === "active"
          ? "Shared"
          : vaultAccess === "must_change"
            ? "Shared (temporary)"
            : vaultAccess === "pending"
              ? "Shared (pending)"
              : "No shared"}
        <div className="text-xs text-slate-500">
          {personalVault === "none"
            ? "no personal vault"
            : personalVault === "must_change"
              ? "personal (temporary password)"
              : "personal vault"}
        </div>
      </td>
      <td className="py-2 pr-3">
        {user.disabled ? "Disabled" : user.locked === true ? "Locked" : "Active"}
        {user.passwordChangeRequired === true ? (
          <div className="text-xs text-slate-500">must change password</div>
        ) : null}
      </td>
      <td className="py-2 pr-3 text-slate-500">
        {user.lastLoginAt ? new Date(user.lastLoginAt).toLocaleString() : "Never"}
      </td>
      <td className="py-2">
        <div className="flex flex-wrap gap-1">
          {!isSelf && !protectedRow ? (
            <Button
              variant="ghost"
              onClick={() => {
                update.mutate({ disabled: !user.disabled });
              }}
            >
              {user.disabled ? "Enable" : "Disable"}
            </Button>
          ) : null}
          {!isSelf && !protectedRow && user.isSuperuser !== true ? (
            <Button
              variant="ghost"
              title="Delete this account permanently (Disable is reversible)"
              onClick={() => {
                setDeleting(true);
              }}
            >
              <span className="text-rose-700 dark:text-rose-400">Delete</span>
            </Button>
          ) : null}
          {user.locked === true && !protectedRow ? (
            <Button
              variant="ghost"
              onClick={() => {
                update.mutate({ unlock: true });
              }}
            >
              Unlock account
            </Button>
          ) : null}
          {user.mfaEnabled && !isSelf && !protectedRow ? (
            <Button
              variant="ghost"
              onClick={() => {
                if (
                  window.confirm(
                    `Reset two-factor authentication for ${user.username}? They will enrol again at next sign-in.`,
                  )
                )
                  update.mutate({ resetMfa: true });
              }}
            >
              Reset MFA
            </Button>
          ) : null}
          {user.source === "ldap" || protectedRow ? null : (
            <Button
              variant="ghost"
              onClick={() => {
                const password = window.prompt(
                  `New password for ${user.username} (they must change it at next sign-in)`,
                );
                if (password) update.mutate({ password });
              }}
            >
              Set password
            </Button>
          )}
          {!isSelf && iAmSuperuser && vaultAccess === "none" && !(user.isSuperuser === true) ? (
            <Button
              variant="ghost"
              title="Let this user see and use the shared credentials (your vault must be unlocked)"
              onClick={() => {
                grant.mutate();
              }}
            >
              Give shared vault access
            </Button>
          ) : null}
          {iAmSuperuser && hasMasterPassword ? (
            <Button
              variant="ghost"
              title="They forgot their master password: give them a temporary one"
              onClick={() => {
                setResetting(true);
              }}
            >
              Reset vault password
            </Button>
          ) : null}
          {!isSelf && iAmSuperuser && vaultAccess !== "none" ? (
            <Button
              variant="ghost"
              onClick={() => {
                if (
                  window.confirm(
                    `Remove ${user.username}'s shared vault access? They can no longer see, use or change the shared credentials. Their personal vault stays.`,
                  )
                )
                  revoke.mutate();
              }}
            >
              Remove shared vault access
            </Button>
          ) : null}
        </div>
        {pendingGranted ? (
          <p className="mt-1 text-xs text-slate-600 dark:text-slate-400">
            Shared access is waiting for {user.username}: they take it up the next time they unlock
            with their own master password.{" "}
            <button
              type="button"
              className="underline"
              onClick={() => {
                setPendingGranted(false);
              }}
            >
              OK
            </button>
          </p>
        ) : null}
        {temporary !== null ? (
          <TemporaryMasterPassword
            value={temporary}
            onDone={() => {
              setTemporary(null);
            }}
          />
        ) : null}
        <ErrorText error={update.error ?? grant.error ?? revoke.error} />
        {iAmSuperuser && resetting ? (
          <ResetVaultDialog
            user={user}
            open
            onClose={() => {
              setResetting(false);
            }}
          />
        ) : null}
        <DeleteUserDialog
          user={user}
          open={deleting}
          onClose={() => {
            setDeleting(false);
          }}
        />
      </td>
    </tr>
  );
}

export function UsersPanel() {
  const session = useSession();
  const [adding, setAdding] = useState(false);
  const users = useQuery({
    queryKey: queryKeys.users,
    queryFn: ({ signal }) => apiClient.listUsers(signal),
  });
  const mfaPolicy = useQuery({
    queryKey: mfaPolicyKey,
    queryFn: ({ signal }) => apiClient.getMfaPolicy(signal),
  });
  const userGroups = useQuery({
    queryKey: queryKeys.userGroups,
    queryFn: ({ signal }) => apiClient.listUserGroups(signal),
  });
  const ruleOf = (user: User): string => {
    const effective = mfaPolicy.data?.effective.find((e) => e.userId === user.id);
    if (effective !== undefined) return describeEffective(effective, userGroups.data);
    if (user.mfaRequirement !== undefined) return REQUIREMENT_LABELS[user.mfaRequirement];
    if (user.mfaRequired === undefined) return "";
    return user.mfaRequired ? "Required" : "Optional";
  };
  return (
    <div className="h-full overflow-y-auto p-6 text-sm text-slate-800 dark:text-slate-200">
      <div className="mb-4 flex items-center">
        <h1 className="text-lg font-semibold">Users</h1>
        <Button
          variant="primary"
          className="ml-auto"
          onClick={() => {
            setAdding(true);
          }}
          disabled={adding}
        >
          New user
        </Button>
      </div>
      {adding ? (
        <NewUserForm
          onDone={() => {
            setAdding(false);
          }}
        />
      ) : null}
      <p className="mb-3 max-w-prose text-xs text-slate-500">
        Admins manage users; operators manage the devices allocated to them; viewers can only look.
        Everyone unlocks the vault with their own master password: give users shared vault access
        here (your vault must be unlocked); everyone can also keep their own logins in a personal
        vault nobody else can open. The superuser (organisation head) is the only one who can reset
        a forgotten vault password (with the recovery key personal logins are kept), remove vault
        access, make admins or change other admins. Disable stops someone signing in and can be
        undone; Delete removes the account for good (the audit log keeps their name).
      </p>
      <ErrorText error={users.error} />
      <div className="overflow-x-auto">
        <table className="w-full min-w-[880px] text-left">
          <thead className="text-xs text-slate-500">
            <tr>
              <th className="pb-1">User</th>
              <th>Role</th>
              <th>MFA</th>
              <th title="Settings → Two-factor authentication">2FA policy</th>
              <th>Vault</th>
              <th>Status</th>
              <th>Last sign-in</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {users.data?.map((user) => (
              <UserRow
                key={user.id}
                user={user}
                isSelf={user.id === session.user.id}
                mfaRule={ruleOf(user)}
              />
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
