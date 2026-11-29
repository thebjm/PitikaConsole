import { useState } from "react";
import { Button } from "../../components/ui";
import { apiClient } from "../../lib/api";
import { errorMessage } from "../../lib/errors";

interface Props {
  /** The saved connection; undefined for a connection that is not saved yet. */
  connectionId: string | undefined;
  /** True when the form has unsaved changes for this connection. */
  dirty?: boolean;
}

type Result = { ok: true; text: string } | { ok: false; text: string } | null;

/** Signs in to the saved WinRM connection and shows who answered (or why it failed). */
export function WinrmTestButton({ connectionId, dirty = false }: Props) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Result>(null);
  const run = async (id: string) => {
    setBusy(true);
    setResult(null);
    try {
      const response = await apiClient.testServiceConnection(id);
      setResult({ ok: true, text: `${response.message} (${response.target})` });
    } catch (error) {
      setResult({ ok: false, text: errorMessage(error) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-wrap items-center gap-2 sm:col-span-3">
      <Button
        disabled={connectionId === undefined || busy}
        onClick={() => {
          if (connectionId !== undefined) void run(connectionId);
        }}
      >
        {busy ? "Testing…" : "Test WinRM connection"}
      </Button>
      {connectionId === undefined ? (
        <span className="text-xs text-slate-500">Save the device first, then test.</span>
      ) : dirty ? (
        <span className="text-xs text-slate-500">
          Tests the saved settings: save changes first.
        </span>
      ) : null}
      {result ? (
        <span
          role="status"
          className={`text-xs ${result.ok ? "text-emerald-700 dark:text-emerald-400" : "text-rose-600 dark:text-rose-400"}`}
        >
          {result.ok ? "Connected: " : "Failed: "}
          {result.text}
        </span>
      ) : null}
    </div>
  );
}
