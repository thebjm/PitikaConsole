import { useState } from "react";
import type { SyntheticEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RoleSchema } from "@pitikaconsole/shared";
import type { Role, UpdateUserRequest, User } from "@pitikaconsole/shared";
import { Button, ErrorText, SelectField, TextField } from "../../components/ui";
import { PasswordChecklist } from "../auth/PasswordChecklist";
import { apiClient, queryKeys } from "../../lib/api";
import { useSession } from "../../lib/session";

function NewUserForm({ onDone }: { onDone: () => void }) {
  const queryClient = useQueryClient();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [role, setRole] = useState<Role>("operator");
  const create = useMutation({
    mutationFn: () => apiClient.createUser({ username, password, role }),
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
      <div className="grid gap-3 sm:grid-cols-3">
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
      <PasswordChecklist password={password} username={username} />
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

function UserRow({ user, isSelf }: { user: User; isSelf: boolean }) {
  const queryClient = useQueryClient();
  const update = useMutation({
    mutationFn: (body: UpdateUserRequest) => apiClient.updateUser(user.id, body),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.users });
    },
  });
  return (
    <tr className="border-t border-slate-200 dark:border-slate-800">
      <td className="py-2 pr-3 font-medium">
        {user.username}
        {isSelf ? " (you)" : ""}
        {user.source === "ldap" ? (
          <span
            title="Signs in through AD / LDAP; the role follows directory groups at each sign-in"
            className="ml-2 rounded bg-slate-200 px-1.5 py-0.5 text-[10px] font-semibold uppercase dark:bg-slate-800"
          >
            LDAP
          </span>
        ) : null}
      </td>
      <td className="py-2 pr-3">
        <select
          aria-label={`Role for ${user.username}`}
          className="rounded border border-slate-300 bg-transparent px-1 py-0.5 dark:border-slate-700"
          value={user.role}
          disabled={isSelf || update.isPending}
          onChange={(e) => {
            update.mutate({ role: RoleSchema.parse(e.target.value) });
          }}
        >
          {RoleSchema.options.map((r) => (
            <option key={r} value={r}>
              {r}
            </option>
          ))}
        </select>
      </td>
      <td className="py-2 pr-3">{user.mfaEnabled ? "On" : "Off"}</td>
      <td className="py-2 pr-3">{user.disabled ? "Disabled" : "Active"}</td>
      <td className="py-2 pr-3 text-slate-500">
        {user.lastLoginAt ? new Date(user.lastLoginAt).toLocaleString() : "Never"}
      </td>
      <td className="py-2">
        <div className="flex flex-wrap gap-1">
          {!isSelf ? (
            <Button
              variant="ghost"
              onClick={() => {
                update.mutate({ disabled: !user.disabled });
              }}
            >
              {user.disabled ? "Enable" : "Disable"}
            </Button>
          ) : null}
          {user.mfaEnabled && !isSelf ? (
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
          {user.source === "ldap" ? null : (
            <Button
              variant="ghost"
              onClick={() => {
                const password = window.prompt(`New password for ${user.username}`);
                if (password) update.mutate({ password });
              }}
            >
              Set password
            </Button>
          )}
        </div>
        <ErrorText error={update.error} />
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
        Admins manage users and the vault; operators manage devices and credentials; viewers can
        only look. Users are disabled rather than deleted so the audit log stays complete.
      </p>
      <ErrorText error={users.error} />
      <div className="overflow-x-auto">
        <table className="w-full min-w-[640px] text-left">
          <thead className="text-xs text-slate-500">
            <tr>
              <th className="pb-1">User</th>
              <th>Role</th>
              <th>MFA</th>
              <th>Status</th>
              <th>Last sign-in</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {users.data?.map((user) => (
              <UserRow key={user.id} user={user} isSelf={user.id === session.user.id} />
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
