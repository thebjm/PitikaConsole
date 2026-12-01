import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, ErrorText } from "../../components/ui";
import { apiClient, queryKeys } from "../../lib/api";
import { useSession } from "../../lib/session";

const SECTION = "rounded-lg border border-slate-200 p-4 dark:border-slate-800";

function download(text: string) {
  const blob = new Blob(
    [
      `PitikaConsole vault recovery key\n\n${text}\n\nMade ${new Date().toLocaleString()}.\n` +
        "Keep it offline (printed, or in a password manager). Whoever holds it can reset any\n" +
        "vault password and keep that person's personal logins, so it could technically be used\n" +
        "to decrypt personal vaults.\n",
    ],
    { type: "text/plain" },
  );
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = "pitikaconsole-recovery-key.txt";
  link.click();
  URL.revokeObjectURL(url);
}

/** Superuser: make (or replace) the vault recovery key, shown once. */
export function RecoveryKeySection() {
  const session = useSession();
  const queryClient = useQueryClient();
  const [shown, setShown] = useState<string | null>(null);
  const isSuperuser = session.user.isSuperuser === true;
  const status = useQuery({
    queryKey: queryKeys.recoveryKey,
    queryFn: ({ signal }) => apiClient.getRecoveryKeyStatus(signal),
    enabled: isSuperuser,
  });
  const create = useMutation({
    mutationFn: () => apiClient.createRecoveryKey(),
    onSuccess: (response) => {
      setShown(response.recoveryKey);
      queryClient.setQueryData(queryKeys.recoveryKey, response.status);
      void queryClient.invalidateQueries({ queryKey: queryKeys.vault });
    },
  });
  if (!isSuperuser) return null;
  const data = status.data;
  return (
    <section className={SECTION} aria-labelledby="settings-recovery-key">
      <h2 id="settings-recovery-key" className="mb-1 text-sm font-semibold">
        Vault recovery key
      </h2>
      <p className="max-w-prose text-sm">
        With the recovery key you can reset anyone&apos;s forgotten vault password (your own too,
        from the unlock screen) and keep their personal logins and shared access. Without it, a
        reset empties that person&apos;s personal vault. It is shown once: print it or store it
        offline. The server keeps only its public half and sealed copies of the vault keys.
      </p>
      <p className="mt-2 max-w-prose text-xs text-amber-800 dark:text-amber-300">
        Be aware: whoever holds the recovery key (together with this server&apos;s database) could
        technically decrypt everyone&apos;s personal vault. PitikaConsole never shows personal
        logins to anyone but their owner, but keep the key as safe as the server itself.
      </p>
      {data ? (
        <p className="mt-2 text-xs text-slate-600 dark:text-slate-400">
          {data.exists
            ? `Made ${data.createdAt ? new Date(data.createdAt).toLocaleString() : ""}${data.createdBy ? ` by ${data.createdBy}` : ""}. Shared vault ${data.sharedCovered ? "covered" : "not covered"}; personal vaults covered: ${String(data.personalCovered)} of ${String(data.personalTotal)} (others are covered the next time their owner unlocks).`
            : "No recovery key yet."}
        </p>
      ) : null}
      {shown !== null ? (
        <div className="mt-3 rounded-md border border-amber-300 bg-amber-50 p-3 text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200">
          <p className="mb-1 text-xs">Your recovery key (shown once, it cannot be shown again):</p>
          <code className="block font-mono text-sm break-all select-all">{shown}</code>
          <div className="mt-2 flex flex-wrap gap-2">
            <Button
              variant="ghost"
              onClick={() => {
                void navigator.clipboard.writeText(shown);
              }}
            >
              Copy
            </Button>
            <Button
              variant="ghost"
              onClick={() => {
                download(shown);
              }}
            >
              Download
            </Button>
            <Button
              variant="ghost"
              onClick={() => {
                window.print();
              }}
            >
              Print
            </Button>
            <Button
              variant="ghost"
              onClick={() => {
                setShown(null);
              }}
            >
              I have stored it
            </Button>
          </div>
        </div>
      ) : null}
      <ErrorText error={create.error} />
      <Button
        className="mt-3"
        variant={data?.exists === true ? "danger" : "primary"}
        disabled={create.isPending}
        onClick={() => {
          if (
            data?.exists !== true ||
            window.confirm(
              "Make a new recovery key? The old one stops working at once, and personal vaults are covered again only as their owners unlock.",
            )
          )
            create.mutate();
        }}
      >
        {create.isPending
          ? "Making…"
          : data?.exists === true
            ? "Replace the recovery key"
            : "Make a recovery key"}
      </Button>
    </section>
  );
}
