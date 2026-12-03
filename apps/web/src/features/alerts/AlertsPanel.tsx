import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AlertEmailSettings, AlertSettingsResponse } from "@pitikaconsole/shared";
import { Button, ErrorText, TextArea } from "../../components/ui";
import { apiClient, queryKeys } from "../../lib/api";
import { useHasRole } from "../../lib/session";
import { useWorkspaceStore } from "../../stores/workspace";
import { formatWhen, parseAddresses } from "./alertHelpers";

function EmailSection() {
  const settings = useQuery({
    queryKey: queryKeys.alertSettings,
    queryFn: ({ signal }) => apiClient.getAlertSettings(signal),
  });
  if (settings.isError) return <ErrorText error={settings.error} />;
  if (!settings.data) return <p className="text-sm text-slate-500">Loading…</p>;
  return <EmailForm settings={settings.data} />;
}

function EmailForm({ settings }: { settings: AlertSettingsResponse }) {
  const queryClient = useQueryClient();
  const openPanel = useWorkspaceStore((s) => s.openPanel);
  const [draft, setDraft] = useState<AlertEmailSettings>(settings.email);
  const [addressText, setAddressText] = useState(settings.email.addresses.join("\n"));
  const [saved, setSaved] = useState(false);

  const save = useMutation({
    mutationFn: (email: AlertEmailSettings) => apiClient.updateAlertSettings({ email }),
    onSuccess: (data) => {
      queryClient.setQueryData(queryKeys.alertSettings, data);
      setDraft(data.email);
      setAddressText(data.email.addresses.join("\n"));
      setSaved(true);
    },
  });

  const { mailReady, candidates, recipients } = settings;
  const parsed = parseAddresses(addressText);
  const change = (next: Partial<AlertEmailSettings>) => {
    setSaved(false);
    setDraft({ ...draft, ...next });
  };

  return (
    <section
      aria-labelledby="alert-email-heading"
      className="space-y-3 rounded-lg border border-slate-200 p-4 dark:border-slate-800"
    >
      <h2 id="alert-email-heading" className="text-sm font-semibold">
        E-mail alerts
      </h2>
      <p className="text-xs text-slate-500 dark:text-slate-400">
        Alerts always show in the bell (Notifications) for everyone who can see the device. Here you
        choose who also gets them by e-mail. One e-mail covers everything found in one check.
      </p>
      {!mailReady ? (
        <p
          role="note"
          className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200"
        >
          E-mail is not set up, so no alert e-mails can be sent yet. Set it up first in{" "}
          <button
            type="button"
            className="font-medium underline"
            onClick={() => {
              openPanel({ id: "settings", component: "settings", title: "Settings" });
            }}
          >
            Settings → E-mail (SMTP)
          </button>
          . You can still choose the recipients now.
        </p>
      ) : null}
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={draft.enabled}
          onChange={(e) => {
            change({ enabled: e.target.checked });
          }}
        />
        Send alerts by e-mail
      </label>
      <fieldset className="space-y-1" disabled={!draft.enabled}>
        <legend className="mb-1 text-xs font-medium text-slate-600 dark:text-slate-300">
          Users (their account e-mail)
        </legend>
        {candidates.length === 0 ? (
          <p className="text-xs text-slate-500">
            No user has an e-mail address yet. Add addresses below, or add an e-mail to an account
            under Users.
          </p>
        ) : (
          <ul className="max-h-48 space-y-1 overflow-y-auto">
            {candidates.map((user) => (
              <li key={user.id}>
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={draft.userIds.includes(user.id)}
                    onChange={(e) => {
                      change({
                        userIds: e.target.checked
                          ? [...draft.userIds, user.id]
                          : draft.userIds.filter((id) => id !== user.id),
                      });
                    }}
                  />
                  <span>{user.username}</span>
                  <span className="truncate text-xs text-slate-500">{user.email}</span>
                </label>
              </li>
            ))}
          </ul>
        )}
      </fieldset>
      <TextArea
        label="Other addresses (one per line, e.g. a team mailbox)"
        value={addressText}
        disabled={!draft.enabled}
        onChange={(e) => {
          setSaved(false);
          setAddressText(e.target.value);
        }}
        placeholder="noc@example.com"
      />
      {parsed.invalid.length > 0 ? (
        <p role="alert" className="text-xs text-rose-600 dark:text-rose-400">
          Not a valid e-mail address: {parsed.invalid.join(", ")}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-3">
        <Button
          variant="primary"
          disabled={save.isPending || parsed.invalid.length > 0}
          onClick={() => {
            save.mutate({ ...draft, addresses: parsed.addresses });
          }}
        >
          Save
        </Button>
        {saved ? (
          <span role="status" className="text-xs text-emerald-700 dark:text-emerald-400">
            Saved
          </span>
        ) : null}
        <span className="text-xs text-slate-500">
          {settings.email.enabled
            ? recipients.length === 0
              ? "On, but nobody is chosen yet."
              : `Alerts go to ${String(recipients.length)} address${recipients.length === 1 ? "" : "es"}.`
            : "E-mail alerts are off."}
        </span>
      </div>
      <ErrorText error={save.error} />
    </section>
  );
}

function IgnoredSection() {
  const queryClient = useQueryClient();
  const ignored = useQuery({
    queryKey: queryKeys.alertIgnores,
    queryFn: ({ signal }) => apiClient.listAlertIgnores(signal),
  });
  const resume = useMutation({
    mutationFn: (id: string) => apiClient.resumeAlert(id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.alertIgnores });
      void queryClient.invalidateQueries({ queryKey: queryKeys.notifications });
    },
  });
  return (
    <section
      aria-labelledby="alert-ignored-heading"
      className="space-y-3 rounded-lg border border-slate-200 p-4 dark:border-slate-800"
    >
      <h2 id="alert-ignored-heading" className="text-sm font-semibold">
        Ignored alerts
      </h2>
      <p className="text-xs text-slate-500 dark:text-slate-400">
        Nobody gets alerts (in the app or by e-mail) for these until you resume them. Their status
        dots keep showing the real state.
      </p>
      {ignored.isError ? <ErrorText error={ignored.error} /> : null}
      {ignored.data?.length === 0 ? (
        <p className="text-sm text-slate-500">Nothing is ignored.</p>
      ) : (
        <ul className="divide-y divide-slate-100 dark:divide-slate-800">
          {(ignored.data ?? []).map((item) => (
            <li key={item.id} data-testid="ignored-alert" className="flex items-center gap-3 py-2">
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium">
                  {item.deviceName}
                  {" · "}
                  {item.connectionId === null
                    ? "whole device"
                    : (item.serviceLabel ?? "removed service")}
                </p>
                <p className="text-xs text-slate-500">
                  Ignored by {item.ignoredBy ?? "a removed user"} · {formatWhen(item.ignoredAt)}
                </p>
              </div>
              <Button
                disabled={resume.isPending}
                onClick={() => {
                  resume.mutate(item.id);
                }}
              >
                Resume alerts
              </Button>
            </li>
          ))}
        </ul>
      )}
      <ErrorText error={resume.error} />
    </section>
  );
}

/** User menu → Alerts (admins): who gets alert e-mails, and the ignored alerts. */
export function AlertsPanel() {
  const isAdmin = useHasRole("admin");
  return (
    <div className="h-full overflow-y-auto p-4 sm:p-6">
      <div className="mx-auto max-w-2xl space-y-4">
        <h1 className="text-lg font-semibold">Alerts</h1>
        {isAdmin ? (
          <>
            <p className="text-sm text-slate-600 dark:text-slate-300">
              PitikaConsole checks every service of every device (SSH, RDP, HTTPS…) regularly (every
              30 seconds by default). When a device or a service stops answering two checks in a
              row, or comes back, an alert appears in the bell.
            </p>
            <EmailSection />
            <IgnoredSection />
          </>
        ) : (
          <p role="status" className="text-sm text-slate-500 dark:text-slate-400">
            Only admins can open this page.
          </p>
        )}
      </div>
    </div>
  );
}
