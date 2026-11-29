import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, ErrorText } from "../../components/ui";
import { apiClient } from "../../lib/api";
import { useHasRole, useSession } from "../../lib/session";

const keys = {
  sessions: ["ssh-sessions"] as const,
  hostKeys: ["host-keys"] as const,
};

/** Active SSH sessions (admins see everyone's) and the trusted host key store. */
export function SessionsPanel() {
  const session = useSession();
  const isAdmin = useHasRole("admin");
  const queryClient = useQueryClient();
  const sessions = useQuery({
    queryKey: keys.sessions,
    queryFn: ({ signal }) => apiClient.listSessions(signal),
    refetchInterval: 10_000,
  });
  const hostKeys = useQuery({
    queryKey: keys.hostKeys,
    queryFn: ({ signal }) => apiClient.listHostKeys(signal),
  });

  const terminate = useMutation({
    mutationFn: (id: string) => apiClient.closeSession(id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: keys.sessions });
    },
  });
  const forget = useMutation({
    mutationFn: (id: string) => apiClient.deleteHostKey(id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: keys.hostKeys });
    },
  });

  return (
    <div className="h-full space-y-8 overflow-y-auto p-6 text-sm text-slate-800 dark:text-slate-200">
      <section>
        <h1 className="mb-1 text-lg font-semibold">Active SSH sessions</h1>
        <p className="mb-3 text-xs text-slate-500">
          {isAdmin ? "Sessions of every user." : "Your sessions."} Ending one closes its terminal
          and file browser.
        </p>
        {sessions.isPending ? (
          <p className="text-slate-500">Loading…</p>
        ) : sessions.isError ? (
          <ErrorText error={sessions.error} />
        ) : sessions.data.length === 0 ? (
          <p className="text-slate-500">No active sessions.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[36rem] text-left text-xs">
              <thead className="text-slate-500">
                <tr>
                  <th className="py-1 font-medium">Device</th>
                  <th className="py-1 font-medium">User</th>
                  <th className="py-1 font-medium">State</th>
                  <th className="py-1 font-medium">Since</th>
                  <th className="py-1">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {sessions.data.map((s) => (
                  <tr key={s.id} className="border-t border-slate-100 dark:border-slate-800">
                    <td className="py-1">
                      <span className="mr-1 rounded bg-slate-100 px-1 text-[10px] font-semibold uppercase text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                        {s.protocol}
                      </span>
                      {s.deviceName}{" "}
                      <span className="text-slate-500">
                        ({s.host}:{s.port}
                        {s.jumpHost ? ` via ${s.jumpHost}` : ""})
                      </span>
                      {s.sftpOpen ? <span className="ml-1 text-slate-500">· files</span> : null}
                    </td>
                    <td className="py-1">
                      {s.username}
                      {s.userId === session.user.id ? " (you)" : ""}
                    </td>
                    <td className="py-1">{s.state}</td>
                    <td className="py-1 whitespace-nowrap">
                      {new Date(s.readyAt ?? s.createdAt).toLocaleString()}
                    </td>
                    <td className="py-1 text-right">
                      <Button
                        variant="ghost"
                        className="!px-2 !py-0.5 text-xs"
                        disabled={terminate.isPending}
                        onClick={() => {
                          if (window.confirm(`End the session on ${s.deviceName}?`))
                            terminate.mutate(s.id);
                        }}
                      >
                        End
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {terminate.error ? <ErrorText error={terminate.error} /> : null}
      </section>

      <section>
        <h2 className="mb-1 text-base font-semibold">Trusted host keys</h2>
        <p className="mb-3 text-xs text-slate-500">
          Saved on first connection (trust on first use). A device that presents a different key is
          refused.
          {isAdmin
            ? " Forget a key only when you know the device's key changed (reinstall, key rotation)."
            : " Only an admin can forget a key."}
        </p>
        {hostKeys.isPending ? (
          <p className="text-slate-500">Loading…</p>
        ) : hostKeys.isError ? (
          <ErrorText error={hostKeys.error} />
        ) : hostKeys.data.length === 0 ? (
          <p className="text-slate-500">No host keys yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[36rem] text-left text-xs">
              <thead className="text-slate-500">
                <tr>
                  <th className="py-1 font-medium">Host</th>
                  <th className="py-1 font-medium">Key</th>
                  <th className="py-1 font-medium">Last seen</th>
                  <th className="py-1">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {hostKeys.data.map((k) => (
                  <tr key={k.id} className="border-t border-slate-100 dark:border-slate-800">
                    <td className="py-1 whitespace-nowrap">
                      {k.host}:{k.port}
                    </td>
                    <td className="py-1 font-mono break-all">
                      <span className="text-slate-500">{k.algorithm}</span> {k.fingerprint}
                    </td>
                    <td className="py-1 whitespace-nowrap">
                      {new Date(k.lastSeenAt).toLocaleString()}
                    </td>
                    <td className="py-1 text-right">
                      {isAdmin ? (
                        <Button
                          variant="ghost"
                          className="!px-2 !py-0.5 text-xs"
                          disabled={forget.isPending}
                          onClick={() => {
                            if (
                              window.confirm(
                                `Forget the key of ${k.host}:${String(k.port)}? The next connection will ask you to trust whatever key it presents.`,
                              )
                            )
                              forget.mutate(k.id);
                          }}
                        >
                          Forget
                        </Button>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {forget.error ? <ErrorText error={forget.error} /> : null}
      </section>
    </div>
  );
}
