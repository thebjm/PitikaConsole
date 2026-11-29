import { useState } from "react";
import { Button } from "../../components/ui";

/** Shows freshly issued recovery codes once, with copy / download, until the user confirms. */
export function RecoveryCodesView({ codes, onDone }: { codes: string[]; onDone: () => void }) {
  const [saved, setSaved] = useState(false);
  const text = `PitikaConsole recovery codes (each works once)\n\n${codes.join("\n")}\n`;
  return (
    <div className="space-y-3">
      <p className="text-sm text-slate-600 dark:text-slate-400">
        Save these recovery codes somewhere safe (a password manager or on paper). If you lose your
        authenticator app, each code signs you in once. They are shown only now.
      </p>
      <ol className="grid grid-cols-2 gap-1 rounded-md border border-slate-200 bg-slate-50 p-3 font-mono text-sm dark:border-slate-700 dark:bg-slate-950">
        {codes.map((code) => (
          <li key={code} className="select-all">
            {code}
          </li>
        ))}
      </ol>
      <div className="flex flex-wrap gap-2">
        <Button
          onClick={() => {
            void navigator.clipboard.writeText(text);
          }}
        >
          Copy
        </Button>
        <Button
          onClick={() => {
            const url = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
            const a = document.createElement("a");
            a.href = url;
            a.download = "pitikaconsole-recovery-codes.txt";
            a.click();
            URL.revokeObjectURL(url);
          }}
        >
          Download
        </Button>
      </div>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={saved}
          onChange={(e) => {
            setSaved(e.target.checked);
          }}
        />
        I have saved my recovery codes
      </label>
      <Button variant="primary" className="w-full" disabled={!saved} onClick={onDone}>
        Continue
      </Button>
    </div>
  );
}
