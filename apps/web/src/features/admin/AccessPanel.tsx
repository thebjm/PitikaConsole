import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AccessGrant, Device, Group, User, UserGroup } from "@pitikaconsole/shared";
import { Button, ErrorText, SelectField, TextField } from "../../components/ui";
import { apiClient, queryKeys } from "../../lib/api";

const SECTION = "mb-6 rounded-lg border border-slate-200 p-4 dark:border-slate-800";

function useAccessData() {
  const users = useQuery({
    queryKey: queryKeys.users,
    queryFn: ({ signal }) => apiClient.listUsers(signal),
  });
  const groups = useQuery({
    queryKey: queryKeys.userGroups,
    queryFn: ({ signal }) => apiClient.listUserGroups(signal),
  });
  const grants = useQuery({
    queryKey: queryKeys.accessGrants,
    queryFn: ({ signal }) => apiClient.listAccessGrants(signal),
  });
  const devices = useQuery({
    queryKey: queryKeys.devices(),
    queryFn: ({ signal }) => apiClient.listDevices({}, signal),
  });
  const deviceGroups = useQuery({
    queryKey: queryKeys.groups,
    queryFn: ({ signal }) => apiClient.listGroups(signal),
  });
  return { users, groups, grants, devices, deviceGroups };
}

function groupPath(group: Group, all: Group[]): string {
  const names: string[] = [group.name];
  let parent = group.parentId;
  for (let i = 0; parent !== null && i < 32; i++) {
    const next = all.find((g) => g.id === parent);
    if (!next) break;
    names.unshift(next.name);
    parent = next.parentId;
  }
  return names.join(" / ");
}

function UserGroupEditor({
  group,
  users,
  onDone,
}: {
  group: UserGroup | null;
  users: User[];
  onDone: () => void;
}) {
  const queryClient = useQueryClient();
  const [name, setName] = useState(group?.name ?? "");
  const [description, setDescription] = useState(group?.description ?? "");
  const [ldapGroup, setLdapGroup] = useState(group?.ldapGroup ?? "");
  const [members, setMembers] = useState<Set<string>>(new Set(group?.memberIds ?? []));
  const builtin = group?.builtin === "everyone";
  const save = useMutation({
    mutationFn: async () => {
      const body = {
        name: name.trim(),
        description: description.trim(),
        ldapGroup: ldapGroup.trim() === "" ? null : ldapGroup.trim(),
        memberIds: [...members],
      };
      if (group === null) await apiClient.createUserGroup(body);
      else
        await apiClient.updateUserGroup(
          group.id,
          builtin ? { description: body.description } : body,
        );
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.userGroups });
      onDone();
    },
  });
  return (
    <div
      className="mt-2 space-y-3 rounded-md border border-slate-200 p-3 dark:border-slate-800"
      aria-label={group === null ? "New user group" : `Edit ${group.name}`}
    >
      <div className="grid gap-3 sm:grid-cols-3">
        <TextField
          label="Name"
          value={name}
          disabled={builtin}
          onChange={(e) => {
            setName(e.target.value);
          }}
        />
        <TextField
          label="Description"
          value={description}
          onChange={(e) => {
            setDescription(e.target.value);
          }}
        />
        <TextField
          label="AD/LDAP group (optional)"
          placeholder="NOC-Team or CN=NOC,OU=Groups,DC=corp,DC=local"
          value={ldapGroup}
          disabled={builtin}
          onChange={(e) => {
            setLdapGroup(e.target.value);
          }}
        />
      </div>
      {builtin ? (
        <p className="text-xs text-slate-500">Everyone always contains every user.</p>
      ) : (
        <fieldset>
          <legend className="mb-1 text-xs font-medium text-slate-500">Members</legend>
          <div className="flex flex-wrap gap-x-4 gap-y-1">
            {users.map((user) => (
              <label key={user.id} className="flex items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={members.has(user.id)}
                  onChange={(e) => {
                    const next = new Set(members);
                    if (e.target.checked) next.add(user.id);
                    else next.delete(user.id);
                    setMembers(next);
                  }}
                />
                {user.username}
                <span className="text-xs text-slate-500">({user.role})</span>
              </label>
            ))}
          </div>
          <p className="mt-1 text-xs text-slate-500">
            With an AD/LDAP group set, directory users are added or removed at each sign-in; local
            users stay as ticked here.
          </p>
        </fieldset>
      )}
      <ErrorText error={save.error} />
      <div className="flex gap-2">
        <Button
          variant="primary"
          disabled={save.isPending || name.trim() === ""}
          onClick={() => {
            save.mutate();
          }}
        >
          Save
        </Button>
        <Button onClick={onDone}>Cancel</Button>
      </div>
    </div>
  );
}

function NewGrantForm({
  users,
  groups,
  devices,
  deviceGroups,
}: {
  users: User[];
  groups: UserGroup[];
  devices: Device[];
  deviceGroups: Group[];
}) {
  const queryClient = useQueryClient();
  const [principal, setPrincipal] = useState("");
  const [target, setTarget] = useState("");
  const create = useMutation({
    mutationFn: () => {
      const [principalType, principalId] = principal.split(":") as ["user" | "group", string];
      const [targetType, targetId] = target.split(":") as [
        "device" | "device_group" | "all",
        string | undefined,
      ];
      return apiClient.createAccessGrant({
        principalType,
        principalId,
        targetType,
        targetId: targetType === "all" ? null : (targetId ?? null),
      });
    },
    onSuccess: () => {
      setTarget("");
      void queryClient.invalidateQueries({ queryKey: queryKeys.accessGrants });
    },
  });
  return (
    <div className="grid items-end gap-3 sm:grid-cols-[1fr_1fr_auto]">
      <SelectField
        label="Who"
        value={principal}
        onChange={(e) => {
          setPrincipal(e.target.value);
        }}
      >
        <option value="">Choose a user or group…</option>
        <optgroup label="User groups">
          {groups.map((g) => (
            <option key={g.id} value={`group:${g.id}`}>
              {g.name}
            </option>
          ))}
        </optgroup>
        <optgroup label="Users (operators and viewers)">
          {users
            .filter((u) => u.role !== "admin")
            .map((u) => (
              <option key={u.id} value={`user:${u.id}`}>
                {u.username}
              </option>
            ))}
        </optgroup>
      </SelectField>
      <SelectField
        label="Can see and open"
        value={target}
        onChange={(e) => {
          setTarget(e.target.value);
        }}
      >
        <option value="">Choose devices…</option>
        <option value="all:">All devices (now and later)</option>
        <optgroup label="Device groups (with sub-groups)">
          {deviceGroups.map((g) => (
            <option key={g.id} value={`device_group:${g.id}`}>
              {groupPath(g, deviceGroups)}
            </option>
          ))}
        </optgroup>
        <optgroup label="Devices">
          {devices.map((d) => (
            <option key={d.id} value={`device:${d.id}`}>
              {d.name}
            </option>
          ))}
        </optgroup>
      </SelectField>
      <Button
        variant="primary"
        disabled={principal === "" || target === "" || create.isPending}
        onClick={() => {
          create.mutate();
        }}
      >
        Allow
      </Button>
      <div className="sm:col-span-3">
        <ErrorText error={create.error} />
      </div>
    </div>
  );
}

function GrantRow({
  grant,
  principalName,
  targetName,
}: {
  grant: AccessGrant;
  principalName: string;
  targetName: string;
}) {
  const queryClient = useQueryClient();
  const remove = useMutation({
    mutationFn: () => apiClient.deleteAccessGrant(grant.id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.accessGrants });
    },
  });
  return (
    <tr className="border-t border-slate-200 dark:border-slate-800">
      <td className="py-1.5 pr-3">
        <span className="mr-1 text-xs text-slate-500">
          {grant.principalType === "group" ? "Group" : "User"}
        </span>
        {principalName}
      </td>
      <td className="py-1.5 pr-3">
        <span className="mr-1 text-xs text-slate-500">
          {grant.targetType === "device"
            ? "Device"
            : grant.targetType === "device_group"
              ? "Device group"
              : ""}
        </span>
        {targetName}
      </td>
      <td className="py-1.5 text-right">
        <Button
          variant="ghost"
          disabled={remove.isPending}
          onClick={() => {
            remove.mutate();
          }}
        >
          Remove
        </Button>
        <ErrorText error={remove.error} />
      </td>
    </tr>
  );
}

function EffectiveAccessCheck({ users }: { users: User[] }) {
  const [userId, setUserId] = useState("");
  const effective = useQuery({
    queryKey: ["effective-access", userId],
    queryFn: ({ signal }) => apiClient.effectiveAccess(userId, signal),
    enabled: userId !== "",
  });
  const devices = useQuery({
    queryKey: queryKeys.devices(),
    queryFn: ({ signal }) => apiClient.listDevices({}, signal),
  });
  const names =
    effective.data === undefined
      ? []
      : (devices.data ?? [])
          .filter((d) => effective.data.deviceIds.includes(d.id))
          .map((d) => d.name);
  return (
    <div>
      <SelectField
        label="Check what a user can see"
        value={userId}
        onChange={(e) => {
          setUserId(e.target.value);
        }}
      >
        <option value="">Choose a user…</option>
        {users.map((u) => (
          <option key={u.id} value={u.id}>
            {u.username} ({u.role})
          </option>
        ))}
      </SelectField>
      {effective.data ? (
        <p className="mt-2 text-sm" role="status">
          {effective.data.all
            ? "All devices (admin)."
            : names.length === 0
              ? "No devices."
              : `${String(names.length)} device${names.length === 1 ? "" : "s"}: ${names.join(", ")}`}
        </p>
      ) : null}
      <ErrorText error={effective.error} />
    </div>
  );
}

/** Admin page: user groups, and which users / groups can see which devices. */
export function AccessPanel() {
  const { users, groups, grants, devices, deviceGroups } = useAccessData();
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState<string | null>(null);
  const removeGroup = useMutation({
    mutationFn: (id: string) => apiClient.deleteUserGroup(id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.userGroups });
      void queryClient.invalidateQueries({ queryKey: queryKeys.accessGrants });
    },
  });
  const userList = users.data ?? [];
  const groupList = groups.data ?? [];
  const deviceList = devices.data ?? [];
  const deviceGroupList = deviceGroups.data ?? [];
  const principalName = (g: AccessGrant) =>
    g.principalType === "group"
      ? (groupList.find((x) => x.id === g.principalId)?.name ?? "(deleted group)")
      : (userList.find((x) => x.id === g.principalId)?.username ?? "(unknown user)");
  const targetName = (g: AccessGrant) => {
    if (g.targetType === "all") return "All devices";
    if (g.targetType === "device")
      return deviceList.find((d) => d.id === g.targetId)?.name ?? "(deleted device)";
    const group = deviceGroupList.find((d) => d.id === g.targetId);
    return group ? groupPath(group, deviceGroupList) : "(deleted group)";
  };
  return (
    <div className="h-full overflow-y-auto p-6 text-sm text-slate-800 dark:text-slate-200">
      <h1 className="mb-2 text-lg font-semibold">User groups & device access</h1>
      <p className="mb-4 max-w-prose text-xs text-slate-500">
        Admins and the superuser always see every device. Operators and viewers only see, open and
        manage the devices allowed here (directly or through a user group). When an operator adds or
        imports a device or group, a rule for them is added automatically. A device group includes
        its sub-groups. After an upgrade, the built-in &quot;Everyone&quot; group is allowed all
        devices so nothing changes until you remove that rule.
      </p>
      <ErrorText error={users.error ?? groups.error ?? grants.error ?? devices.error} />

      <section className={SECTION} aria-labelledby="access-groups">
        <div className="mb-2 flex items-center">
          <h2 id="access-groups" className="font-semibold">
            User groups
          </h2>
          <Button
            className="ml-auto"
            disabled={editing === "new"}
            onClick={() => {
              setEditing("new");
            }}
          >
            New group
          </Button>
        </div>
        {editing === "new" ? (
          <UserGroupEditor
            group={null}
            users={userList}
            onDone={() => {
              setEditing(null);
            }}
          />
        ) : null}
        <ul className="divide-y divide-slate-200 dark:divide-slate-800">
          {groupList.map((group) => (
            <li key={group.id} className="py-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{group.name}</span>
                {group.builtin === "everyone" ? (
                  <span className="rounded bg-slate-200 px-1.5 py-0.5 text-[10px] font-semibold uppercase dark:bg-slate-800">
                    Built-in
                  </span>
                ) : null}
                {group.ldapGroup ? (
                  <span className="text-xs text-slate-500">LDAP: {group.ldapGroup}</span>
                ) : null}
                <span className="text-xs text-slate-500">
                  {group.builtin === "everyone"
                    ? "all users"
                    : `${String(group.memberIds.length)} member${group.memberIds.length === 1 ? "" : "s"}`}
                </span>
                <span className="ml-auto flex gap-1">
                  <Button
                    variant="ghost"
                    onClick={() => {
                      setEditing(group.id);
                    }}
                  >
                    Edit
                  </Button>
                  {group.builtin === null ? (
                    <Button
                      variant="ghost"
                      onClick={() => {
                        if (window.confirm(`Delete the group ${group.name} and its access rules?`))
                          removeGroup.mutate(group.id);
                      }}
                    >
                      Delete
                    </Button>
                  ) : null}
                </span>
              </div>
              {group.description ? (
                <p className="text-xs text-slate-500">{group.description}</p>
              ) : null}
              {editing === group.id ? (
                <UserGroupEditor
                  group={group}
                  users={userList}
                  onDone={() => {
                    setEditing(null);
                  }}
                />
              ) : null}
            </li>
          ))}
        </ul>
        <ErrorText error={removeGroup.error} />
      </section>

      <section className={SECTION} aria-labelledby="access-grants">
        <h2 id="access-grants" className="mb-2 font-semibold">
          Device access
        </h2>
        <NewGrantForm
          users={userList}
          groups={groupList}
          devices={deviceList}
          deviceGroups={deviceGroupList}
        />
        <table className="mt-3 w-full text-left">
          <thead className="text-xs text-slate-500">
            <tr>
              <th className="pb-1">Who</th>
              <th>Can see and open</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {(grants.data ?? []).map((grant) => (
              <GrantRow
                key={grant.id}
                grant={grant}
                principalName={principalName(grant)}
                targetName={targetName(grant)}
              />
            ))}
          </tbody>
        </table>
        {grants.data?.length === 0 ? (
          <p className="mt-2 text-xs text-slate-500">
            No rules: operators and viewers see no devices.
          </p>
        ) : null}
      </section>

      <section className={SECTION} aria-labelledby="access-check">
        <h2 id="access-check" className="mb-2 font-semibold">
          Check
        </h2>
        <EffectiveAccessCheck users={userList} />
      </section>
    </div>
  );
}
