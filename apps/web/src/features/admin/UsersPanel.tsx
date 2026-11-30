import { useState } from "react";
import type { SyntheticEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RoleSchema } from "@pitikaconsole/shared";
import type { Role, UpdateUserRequest, User } from "@pitikaconsole/shared";
import { REQUIREMENT_LABELS, describeEffective, mfaPolicyKey } from "../../lib/mfaPolicy";
import { Button, Dialog, ErrorText, SelectField, TextField } from "../../components/ui";
import { PasswordChecklist } from "../auth/PasswordChecklist";
import { apiClient, queryKeys } from "../../lib/api";
import { useSession } from "../../lib/session";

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
          This permanently deletes the account: their sign-in, 2FA, vault access, group memberships
          and device access go, and their open sessions end. It cannot be undone.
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
  const [deleting, setDeleting] = useState(false);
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
      setTemporary(response.temporaryMasterPassword);
      invalidate();
    },
  });
  const revoke = useMutation({
    mutationFn: () => apiClient.revokeVaultAccess(user.id),
    onSuccess: invalidate,
  });
  const vaultAccess = user.vaultAccess ?? "none";
  const canResetVault = vaultAccess === "none" || iAmSuperuser;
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
        {vaultAccess === "active" ? "Yes" : vaultAccess === "must_change" ? "Temporary" : "No"}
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
          {!isSelf && canResetVault && !(user.isSuperuser === true) ? (
            <Button
              variant="ghost"
              title="Seal the vault key for this user with a temporary master password (your vault must be unlocked)"
              onClick={() => {
                if (
                  vaultAccess === "none" ||
                  window.confirm(
                    `Reset ${user.username}'s vault master password? Their old one stops working.`,
                  )
                )
                  grant.mutate();
              }}
            >
              {vaultAccess === "none" ? "Give vault access" : "Reset master password"}
            </Button>
          ) : null}
          {!isSelf && iAmSuperuser && vaultAccess !== "none" ? (
            <Button
              variant="ghost"
              onClick={() => {
                if (window.confirm(`Remove ${user.username}'s vault access?`)) revoke.mutate();
              }}
            >
              Remove vault access
            </Button>
          ) : null}
        </div>
        {temporary !== null ? (
          <TemporaryMasterPassword
            value={temporary}
            onDone={() => {
              setTemporary(null);
            }}
          />
        ) : null}
        <ErrorText error={update.error ?? grant.error ?? revoke.error} />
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
        Everyone unlocks the shared vault with their own master password: give new users vault
        access here (your vault must be unlocked). The superuser (organisation head) is the only one
        who can reset existing vault access, make admins or change other admins. Disable stops
        someone signing in and can be undone; Delete removes the account for good (the audit log
        keeps their name).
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
