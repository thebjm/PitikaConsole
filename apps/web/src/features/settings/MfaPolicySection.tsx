import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  MfaRequirementSchema,
  RoleSchema,
  policyAllowsSkipping,
  policyTurnsOff,
} from "@pitikaconsole/shared";
import type {
  MfaPolicy,
  MfaPolicyMode,
  MfaPolicyResponse,
  MfaRequirement,
  Role,
  User,
  UserGroup,
} from "@pitikaconsole/shared";
import { Button, ErrorText, SelectField } from "../../components/ui";
import { apiClient, queryKeys } from "../../lib/api";
import { useSession } from "../../lib/session";
import {
  LAN_WARNING,
  LAN_WARNING_OFF,
  REQUIREMENT_LABELS,
  mfaPolicyKey,
} from "../../lib/mfaPolicy";

const SECTION = "rounded-lg border border-slate-200 p-4 dark:border-slate-800";
const HINT = "mt-1 text-xs text-slate-500 dark:text-slate-400";

const MODES: { mode: MfaPolicyMode; label: string; hint: string }[] = [
  {
    mode: "required",
    label: "Required for everyone",
    hint: "Everyone must use an authenticator app. People without one set it up at their next sign-in.",
  },
  {
    mode: "optional",
    label: "Optional for everyone",
    hint: "Each user decides on their own Account page. People who set up 2FA are still asked for a code until they turn it off.",
  },
  {
    mode: "off",
    label: "Off for everyone",
    hint: "Nobody is asked for a code at sign-in, even with 2FA set up. Authenticators and recovery codes are kept, so turning 2FA back on asks for codes again.",
  },
  {
    mode: "custom",
    label: "Custom",
    hint: "A default, plus rules for roles, user groups and single users.",
  },
];

/** Rule choices spell out what Optional and Off mean. */
const CHOICE_LABELS: Record<MfaRequirement, string> = {
  required: REQUIREMENT_LABELS.required,
  optional: `${REQUIREMENT_LABELS.optional} (each user decides)`,
  off: `${REQUIREMENT_LABELS.off} (nobody is asked for a code)`,
};

const ROLE_LABELS: Record<Role, string> = {
  admin: "Admins",
  operator: "Operators",
  viewer: "Viewers",
};

function RequirementSelect({
  label,
  value,
  disabled,
  allowInherit,
  onChange,
}: {
  label: string;
  value: MfaRequirement | undefined;
  disabled: boolean;
  allowInherit?: boolean;
  onChange: (value: MfaRequirement | undefined) => void;
}) {
  return (
    <SelectField
      label={label}
      value={value ?? ""}
      disabled={disabled}
      onChange={(event) => {
        const parsed = MfaRequirementSchema.safeParse(event.target.value);
        onChange(parsed.success ? parsed.data : undefined);
      }}
    >
      {allowInherit === true ? <option value="">No rule (use the default)</option> : null}
      {MfaRequirementSchema.options.map((requirement) => (
        <option key={requirement} value={requirement}>
          {CHOICE_LABELS[requirement]}
        </option>
      ))}
    </SelectField>
  );
}

function RuleList({
  title,
  testId,
  items,
  rules,
  disabled,
  onChange,
}: {
  title: string;
  testId: string;
  items: { id: string; label: string }[];
  rules: { id: string; requirement: MfaRequirement }[];
  disabled: boolean;
  onChange: (rules: { id: string; requirement: MfaRequirement }[]) => void;
}) {
  const [adding, setAdding] = useState("");
  const free = items.filter((item) => !rules.some((rule) => rule.id === item.id));
  const labelOf = (id: string) => items.find((item) => item.id === id)?.label ?? id;
  return (
    <div data-testid={testId}>
      <h3 className="text-xs font-semibold">{title}</h3>
      {rules.length === 0 ? <p className={HINT}>No rules.</p> : null}
      <ul className="mt-1 space-y-1">
        {rules.map((rule) => (
          <li key={rule.id} className="flex flex-wrap items-end gap-2">
            <span className="min-w-32 pb-2 text-sm">{labelOf(rule.id)}</span>
            <RequirementSelect
              label={`2FA for ${labelOf(rule.id)}`}
              value={rule.requirement}
              disabled={disabled}
              onChange={(requirement) => {
                if (requirement === undefined) return;
                onChange(rules.map((r) => (r.id === rule.id ? { ...r, requirement } : r)));
              }}
            />
            <Button
              variant="ghost"
              disabled={disabled}
              aria-label={`Remove rule for ${labelOf(rule.id)}`}
              onClick={() => {
                onChange(rules.filter((r) => r.id !== rule.id));
              }}
            >
              Remove
            </Button>
          </li>
        ))}
      </ul>
      {!disabled && free.length > 0 ? (
        <div className="mt-2 flex flex-wrap items-end gap-2">
          <SelectField
            label={`Add a rule (${title.toLowerCase()})`}
            value={adding}
            onChange={(event) => {
              setAdding(event.target.value);
            }}
          >
            <option value="">Choose…</option>
            {free.map((item) => (
              <option key={item.id} value={item.id}>
                {item.label}
              </option>
            ))}
          </SelectField>
          <Button
            disabled={adding === ""}
            onClick={() => {
              onChange([...rules, { id: adding, requirement: "optional" }]);
              setAdding("");
            }}
          >
            Add
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function PolicyForm({
  saved,
  users,
  groups,
  canEdit,
}: {
  saved: MfaPolicyResponse;
  users: User[];
  groups: UserGroup[];
  canEdit: boolean;
}) {
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState<MfaPolicy | null>(null);
  const policy = draft ?? saved.policy;
  const save = useMutation({
    mutationFn: (next: MfaPolicy) => apiClient.updateMfaPolicy(next),
    onSuccess: (data) => {
      queryClient.setQueryData(mfaPolicyKey, data);
      void queryClient.invalidateQueries({ queryKey: queryKeys.users });
      void queryClient.invalidateQueries({ queryKey: queryKeys.me });
      setDraft(null);
    },
  });
  const disabled = !canEdit || save.isPending;
  const edit = (patch: Partial<MfaPolicy>) => {
    setDraft({ ...policy, ...patch });
  };
  const lanRisk = saved.lanExposed && policyAllowsSkipping(policy);
  const lanOff = saved.lanExposed && policyTurnsOff(policy);
  const mustUse = saved.effective.filter((e) => e.required).length;
  const offCount = saved.effective.filter((e) => e.requirement === "off").length;

  return (
    <>
      {lanRisk ? (
        <p
          role="status"
          data-testid="mfa-lan-warning"
          className="mt-2 rounded-md border border-amber-300 bg-amber-50 p-2 text-xs text-amber-800 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-300"
        >
          {lanOff ? LAN_WARNING_OFF : LAN_WARNING}. This server is reachable on your network (LAN
          mode); consider keeping 2FA required, at least for admins.
        </p>
      ) : null}
      <fieldset className="mt-3 space-y-2" disabled={disabled}>
        <legend className="sr-only">Two-factor authentication policy</legend>
        {MODES.map(({ mode, label, hint }) => (
          <label key={mode} className="flex items-start gap-2 text-sm">
            <input
              type="radio"
              name="mfa-policy-mode"
              className="mt-1"
              value={mode}
              checked={policy.mode === mode}
              onChange={() => {
                edit({ mode });
              }}
            />
            <span>
              <span className="font-medium">{label}</span>
              <span className="block text-xs text-slate-500 dark:text-slate-400">{hint}</span>
            </span>
          </label>
        ))}
      </fieldset>
      {policy.mode === "custom" ? (
        <div className="mt-3 space-y-4 border-l-2 border-slate-200 pl-3 dark:border-slate-800">
          <div className="grid gap-3 sm:grid-cols-2">
            <RequirementSelect
              label="Default for everyone else"
              value={policy.defaultRequirement}
              disabled={disabled}
              onChange={(defaultRequirement) => {
                if (defaultRequirement !== undefined) edit({ defaultRequirement });
              }}
            />
          </div>
          <div>
            <h3 className="text-xs font-semibold">Roles</h3>
            <div className="mt-1 grid gap-3 sm:grid-cols-3">
              {RoleSchema.options.map((role) => (
                <RequirementSelect
                  key={role}
                  label={ROLE_LABELS[role]}
                  value={policy.roles[role]}
                  disabled={disabled}
                  allowInherit
                  onChange={(requirement) => {
                    const others = Object.entries(policy.roles).filter(([key]) => key !== role);
                    edit({
                      roles: Object.fromEntries(
                        requirement === undefined ? others : [...others, [role, requirement]],
                      ),
                    });
                  }}
                />
              ))}
            </div>
          </div>
          <RuleList
            title="User groups"
            testId="mfa-group-rules"
            items={groups.map((g) => ({ id: g.id, label: g.name }))}
            rules={policy.groups.map((g) => ({ id: g.groupId, requirement: g.requirement }))}
            disabled={disabled}
            onChange={(rules) => {
              edit({ groups: rules.map((r) => ({ groupId: r.id, requirement: r.requirement })) });
            }}
          />
          <RuleList
            title="Users"
            testId="mfa-user-rules"
            items={users.map((u) => ({ id: u.id, label: u.username }))}
            rules={policy.users.map((u) => ({ id: u.userId, requirement: u.requirement }))}
            disabled={disabled}
            onChange={(rules) => {
              edit({ users: rules.map((r) => ({ userId: r.id, requirement: r.requirement })) });
            }}
          />
          <p className={HINT}>
            Which rule wins: a user&apos;s own rule, then any group or role saying Required, then
            Optional, then Off, then the default. Optional = each user decides; Off = nobody is
            asked for a code.
          </p>
        </div>
      ) : null}
      {canEdit ? (
        <div className="mt-3 flex flex-wrap gap-2">
          <Button
            variant="primary"
            disabled={draft === null || save.isPending}
            onClick={() => {
              save.mutate(policy);
            }}
          >
            Save 2FA policy
          </Button>
          {draft !== null ? (
            <Button
              variant="ghost"
              onClick={() => {
                setDraft(null);
              }}
            >
              Discard changes
            </Button>
          ) : null}
        </div>
      ) : null}
      <ErrorText error={save.error} />
      <p className={HINT} data-testid="mfa-policy-summary">
        Saved policy: {mustUse} of {saved.effective.length}{" "}
        {saved.effective.length === 1 ? "account must" : "accounts must"} use 2FA
        {offCount > 0 ? `; 2FA is off for ${String(offCount)}` : ""}. Each user&apos;s rule is shown
        in Admin → Users.
        {saved.source === "initial" ? ` Starting default: ${saved.initialReason}` : ""}
      </p>
    </>
  );
}

/**
 * Settings → Two-factor authentication. Admins see it; only the superuser (organisation head)
 * can change it, which the server enforces too. It decides who must use an authenticator.
 */
export function MfaPolicySection() {
  const session = useSession();
  const canEdit = session.user.isSuperuser === true;
  const policy = useQuery({
    queryKey: mfaPolicyKey,
    queryFn: ({ signal }) => apiClient.getMfaPolicy(signal),
  });
  const users = useQuery({
    queryKey: queryKeys.users,
    queryFn: ({ signal }) => apiClient.listUsers(signal),
  });
  const groups = useQuery({
    queryKey: queryKeys.userGroups,
    queryFn: ({ signal }) => apiClient.listUserGroups(signal),
  });
  return (
    <section className={SECTION} aria-labelledby="settings-mfa-policy">
      <h2 id="settings-mfa-policy" className="mb-1 text-sm font-semibold">
        Two-factor authentication
      </h2>
      <p className={HINT}>
        Who is asked for a code from an authenticator app at sign-in, for local and AD/LDAP accounts
        alike. Optional: each user decides, and people who set up 2FA keep being asked until they
        turn it off. Off: nobody is asked for a code.
      </p>
      {!canEdit ? (
        <p className="mt-2 text-xs text-amber-700 dark:text-amber-400" data-testid="mfa-readonly">
          Only the organisation head (superuser) can change the 2FA policy.
          {session.superuserExists === false ? " Designate the superuser above first." : ""}
        </p>
      ) : null}
      {policy.data === undefined ? (
        <ErrorText error={policy.error} />
      ) : (
        <PolicyForm
          saved={policy.data}
          users={users.data ?? []}
          groups={groups.data ?? []}
          canEdit={canEdit}
        />
      )}
    </section>
  );
}
