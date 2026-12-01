import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  AppSettingsResponse,
  RecordingStorage,
  RecordingStorageInput,
  RecordingStorageType,
  StorageCheckResult,
} from "@pitikaconsole/shared";
import { normalizeLocalStoragePath } from "@pitikaconsole/shared";
import { Button, Dialog, ErrorText, SelectField, TextField } from "../../components/ui";
import { apiClient, queryKeys } from "../../lib/api";
import { SHARED_LOCKED_PICKER_TEXT, useSharedCredentials } from "../../lib/sharedCredentials";
import { formatBytes } from "./castPlayback";

const TYPE_LABELS: Record<RecordingStorageType, string> = {
  staging: "Built-in folder on this server (default)",
  local: "Folder on this server (or a share mounted on it)",
  sftp: "SFTP server (an SSH connection from the inventory)",
  smb: "Windows share / NAS (SMB)",
};

interface Draft {
  type: RecordingStorageType;
  localPath: string;
  sftpConnectionId: string;
  sftpPath: string;
  smbHost: string;
  smbPort: string;
  smbShare: string;
  smbFolder: string;
  smbDomain: string;
  smbCredentialId: string;
  smbEncrypt: boolean;
}

function draftOf(storage: RecordingStorage): Draft {
  return {
    type: storage.type,
    localPath: storage.type === "local" ? storage.path : "",
    sftpConnectionId: storage.type === "sftp" ? storage.connectionId : "",
    sftpPath: storage.type === "sftp" ? storage.path : "pitika-recordings",
    smbHost: storage.type === "smb" ? storage.host : "",
    smbPort: storage.type === "smb" ? String(storage.port) : "445",
    smbShare: storage.type === "smb" ? storage.share : "",
    smbFolder: storage.type === "smb" ? storage.folder : "PitikaConsole",
    smbDomain: storage.type === "smb" ? storage.domain : "",
    smbCredentialId: storage.type === "smb" ? storage.credentialId : "",
    smbEncrypt: storage.type === "smb" ? storage.encrypt : true,
  };
}

/** The target the form describes, or null while a required field is still empty. */
function targetOf(d: Draft): RecordingStorageInput | null {
  switch (d.type) {
    case "staging":
      return { type: "staging" };
    case "local":
      return d.localPath.trim() === "" ? null : { type: "local", path: d.localPath.trim() };
    case "sftp":
      return d.sftpConnectionId === "" || d.sftpPath.trim() === ""
        ? null
        : { type: "sftp", connectionId: d.sftpConnectionId, path: d.sftpPath.trim() };
    case "smb":
      if (d.smbHost.trim() === "" || d.smbShare.trim() === "" || d.smbCredentialId === "") {
        return null;
      }
      return {
        type: "smb",
        host: d.smbHost.trim(),
        port: Number(d.smbPort) || 445,
        share: d.smbShare.trim(),
        folder: d.smbFolder.trim(),
        domain: d.smbDomain.trim(),
        credentialId: d.smbCredentialId,
        encrypt: d.smbEncrypt,
      };
  }
}

function CheckResult({ result }: { result: StorageCheckResult }) {
  return (
    <p
      role="status"
      className={`mt-2 rounded-md border p-2 text-xs ${
        result.ok
          ? "border-emerald-300 bg-emerald-50 text-emerald-900 dark:border-emerald-800 dark:bg-emerald-950 dark:text-emerald-200"
          : "border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200"
      }`}
    >
      <span className="font-medium">{result.location}: </span>
      {result.message}
      {result.ok && result.freeBytes !== null
        ? ` Free space: ${formatBytes(result.freeBytes)}.`
        : ""}
    </p>
  );
}

/** Server-side folder picker (folders only, admin-only API). */
function FolderBrowser({
  start,
  onPick,
  onClose,
}: {
  start: string;
  onPick: (path: string) => void;
  onClose: () => void;
}) {
  const [path, setPath] = useState<string | undefined>(
    normalizeLocalStoragePath(start) ?? undefined,
  );
  const list = useQuery({
    queryKey: ["recording-storage-browse", path ?? ""],
    queryFn: () => apiClient.browseRecordingStorage(path),
    retry: false,
  });
  return (
    <Dialog open title="Choose a folder on the server" onClose={onClose}>
      <p className="mb-2 font-mono text-xs break-all">{list.data?.path ?? path ?? "…"}</p>
      <ErrorText error={list.error} />
      <ul className="max-h-72 overflow-y-auto rounded-md border border-slate-200 text-sm dark:border-slate-800">
        {list.data?.parent ? (
          <li>
            <button
              type="button"
              className="w-full px-2 py-1 text-left hover:bg-slate-100 dark:hover:bg-slate-800"
              onClick={() => {
                setPath(list.data.parent ?? undefined);
              }}
            >
              .. (up one level)
            </button>
          </li>
        ) : null}
        {(list.data?.entries ?? []).map((e) => (
          <li key={e.path}>
            <button
              type="button"
              className="w-full px-2 py-1 text-left hover:bg-slate-100 dark:hover:bg-slate-800"
              onClick={() => {
                setPath(e.path);
              }}
            >
              {e.name}/
            </button>
          </li>
        ))}
        {list.data && list.data.entries.length === 0 ? (
          <li className="px-2 py-1 text-slate-500">No folders here.</li>
        ) : null}
      </ul>
      {list.data?.truncated ? (
        <p className="mt-1 text-xs text-slate-500">Only the first 500 folders are shown.</p>
      ) : null}
      <div className="mt-3 flex justify-end gap-2">
        <Button onClick={onClose}>Cancel</Button>
        <Button
          variant="primary"
          disabled={!list.data}
          onClick={() => {
            if (list.data) onPick(list.data.path);
          }}
        >
          Use this folder
        </Button>
      </div>
    </Dialog>
  );
}

/** Admins: where finished recordings are kept (built-in, folder, SFTP or SMB). */
export function StorageSettings({ data }: { data: AppSettingsResponse }) {
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState<Draft>(() => draftOf(data.settings.recordings.storage));
  const [result, setResult] = useState<StorageCheckResult | null>(null);
  const [browsing, setBrowsing] = useState(false);
  const update = (patch: Partial<Draft>) => {
    setDraft((d) => ({ ...d, ...patch }));
    setResult(null);
  };
  const devices = useQuery({
    queryKey: queryKeys.devices(),
    queryFn: ({ signal }) => apiClient.listDevices({}, signal),
    enabled: draft.type === "sftp",
  });
  const credentials = useSharedCredentials(draft.type === "smb");
  const target = targetOf(draft);
  const check = useMutation({
    mutationFn: (mode: "check" | "mkdir") => {
      if (target === null) throw new Error("Fill in the location first.");
      return mode === "check"
        ? apiClient.checkRecordingStorage(target)
        : apiClient.createRecordingStorageFolder(target);
    },
    onSuccess: setResult,
  });
  const trust = useMutation({
    mutationFn: async (r: StorageCheckResult) => {
      if (r.hostKey === null || draft.sftpConnectionId === "") return;
      await apiClient.trustRecordingStorageHostKey(draft.sftpConnectionId, r.hostKey.fingerprint);
      if (target !== null) setResult(await apiClient.checkRecordingStorage(target));
    },
  });
  const save = useMutation({
    mutationFn: () => {
      if (target === null) throw new Error("Fill in the location first.");
      return apiClient.updateSettings({ recordings: { storage: target } });
    },
    onSuccess: (next) => {
      queryClient.setQueryData(queryKeys.settings, next);
    },
  });

  const sshConnections = (devices.data ?? []).flatMap((d) =>
    d.connections
      .filter((c) => c.protocol === "ssh")
      .map((c) => ({ id: c.id, label: `${d.name} (${d.host}:${String(c.port)})` })),
  );
  const passwordCredentials = (credentials.data ?? []).filter(
    (c) => c.secretType === "password" && c.username !== null && c.username !== "",
  );
  const smbDisabled = !data.recording.smbAvailable;
  const current = data.settings.recordings.storage;

  return (
    <section
      aria-label="Recording storage"
      className="mb-5 rounded-lg border border-slate-200 p-4 dark:border-slate-800"
    >
      <h2 className="mb-1 font-semibold">Recording storage (admins)</h2>
      <p className="mb-3 text-xs text-slate-500">
        Sessions always record to the built-in folder first ({data.recording.stagingDir}
        {data.recording.remoteStagingDir
          ? `; RDP/VNC/Telnet: ${data.recording.remoteStagingDir}`
          : ""}
        ). When a session ends, the file is moved to the location chosen here. Changing it only
        affects new recordings; older ones stay where they were saved.
      </p>
      {data.recording.pendingTransfers > 0 || data.recording.failedTransfers > 0 ? (
        <p className="mb-3 rounded-md border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200">
          {data.recording.pendingTransfers} recording(s) waiting to be moved,{" "}
          {data.recording.failedTransfers} failed. They stay in the built-in folder (and still play)
          until the move works; use Retry in the list below.
        </p>
      ) : null}
      <SelectField
        label="Keep finished recordings in"
        value={draft.type}
        onChange={(e) => {
          update({ type: e.target.value as RecordingStorageType });
        }}
      >
        {(Object.keys(TYPE_LABELS) as RecordingStorageType[]).map((t) => (
          <option key={t} value={t} disabled={t === "smb" && smbDisabled && current.type !== "smb"}>
            {TYPE_LABELS[t]}
            {t === "smb" && smbDisabled ? " — needs smbclient" : ""}
          </option>
        ))}
      </SelectField>
      {smbDisabled ? (
        <p className="mt-1 text-xs text-slate-500">
          {data.recording.smbHint ?? "Install once on the server: sudo apt install smbclient"}
        </p>
      ) : null}

      {draft.type === "local" ? (
        <div className="mt-3 flex flex-wrap items-end gap-2">
          <TextField
            className="min-w-64 flex-1"
            label="Folder (full path on the server)"
            placeholder="/srv/pitika-recordings"
            value={draft.localPath}
            hint="A NAS or Windows share mounted on the server (e.g. /mnt/nas) works here too."
            onChange={(e) => {
              update({ localPath: e.target.value });
            }}
          />
          <Button
            onClick={() => {
              setBrowsing(true);
            }}
          >
            Browse…
          </Button>
        </div>
      ) : null}

      {draft.type === "sftp" ? (
        <div className="mt-3 grid gap-3 md:grid-cols-2">
          <SelectField
            label="SSH connection"
            value={draft.sftpConnectionId}
            onChange={(e) => {
              update({ sftpConnectionId: e.target.value });
            }}
          >
            <option value="">Choose…</option>
            {sshConnections.map((c) => (
              <option key={c.id} value={c.id}>
                {c.label}
              </option>
            ))}
          </SelectField>
          <TextField
            label="Folder on that server"
            placeholder="pitika-recordings or /srv/recordings"
            value={draft.sftpPath}
            hint="Relative paths start in the login's home folder."
            onChange={(e) => {
              update({ sftpPath: e.target.value });
            }}
          />
          {sshConnections.length === 0 && devices.isSuccess ? (
            <p className="text-xs text-slate-500 md:col-span-2">
              No SSH connections yet. Add the SFTP server (or NAS) as a device with an SSH
              connection and a saved credential first.
            </p>
          ) : null}
        </div>
      ) : null}

      {draft.type === "smb" ? (
        <div className="mt-3 grid gap-3 md:grid-cols-3">
          <TextField
            label="Server (name or IP)"
            placeholder="192.168.1.20"
            value={draft.smbHost}
            onChange={(e) => {
              update({ smbHost: e.target.value });
            }}
          />
          <TextField
            label="Share"
            placeholder="recordings"
            value={draft.smbShare}
            onChange={(e) => {
              update({ smbShare: e.target.value });
            }}
          />
          <TextField
            label="Folder in the share"
            placeholder="PitikaConsole"
            value={draft.smbFolder}
            onChange={(e) => {
              update({ smbFolder: e.target.value });
            }}
          />
          <SelectField
            label="Login (saved password credential)"
            value={draft.smbCredentialId}
            onChange={(e) => {
              update({ smbCredentialId: e.target.value });
            }}
          >
            <option value="">Choose…</option>
            {passwordCredentials.map((c) => (
              <option key={c.id} value={c.id}>
                {c.label} ({c.username})
              </option>
            ))}
          </SelectField>
          <TextField
            label="Domain / workgroup (optional)"
            value={draft.smbDomain}
            onChange={(e) => {
              update({ smbDomain: e.target.value });
            }}
          />
          <TextField
            label="Port"
            inputMode="numeric"
            value={draft.smbPort}
            onChange={(e) => {
              update({ smbPort: e.target.value });
            }}
          />
          <label className="flex items-start gap-2 md:col-span-3">
            <input
              type="checkbox"
              className="mt-0.5"
              checked={draft.smbEncrypt}
              onChange={(e) => {
                update({ smbEncrypt: e.target.checked });
              }}
            />
            <span>
              Require SMB3 encryption
              <span className="block text-xs text-slate-500">
                {draft.smbEncrypt
                  ? "Recordings travel encrypted. Turn off only for an old NAS that can't encrypt."
                  : "Off: recordings (screens, terminal output) cross the network unencrypted."}
              </span>
            </span>
          </label>
          {credentials.locked ? (
            <p className="text-xs text-amber-700 md:col-span-3 dark:text-amber-400">
              {SHARED_LOCKED_PICKER_TEXT}
            </p>
          ) : passwordCredentials.length === 0 && credentials.isSuccess ? (
            <p className="text-xs text-slate-500 md:col-span-3">
              Save the share's user name and password as a password credential first (Credentials
              page).
            </p>
          ) : null}
        </div>
      ) : null}

      {result ? <CheckResult result={result} /> : null}
      {result?.code === "hostkey_unknown" && result.hostKey ? (
        <div className="mt-2 rounded-md border border-slate-300 p-2 text-xs dark:border-slate-700">
          <p>
            First connection to {result.hostKey.host}:{result.hostKey.port}. Compare this{" "}
            {result.hostKey.algorithm} fingerprint with the server before trusting it:
          </p>
          <p className="my-1 font-mono break-all">{result.hostKey.fingerprint}</p>
          <Button
            disabled={trust.isPending}
            onClick={() => {
              trust.mutate(result);
            }}
          >
            Trust this key
          </Button>
        </div>
      ) : null}
      <ErrorText error={check.error ?? trust.error ?? save.error} />
      <div className="mt-3 flex flex-wrap items-center gap-2">
        {draft.type !== "staging" ? (
          <>
            <Button
              disabled={target === null || check.isPending}
              onClick={() => {
                check.mutate("check");
              }}
            >
              Test
            </Button>
            <Button
              disabled={target === null || check.isPending}
              onClick={() => {
                check.mutate("mkdir");
              }}
            >
              Create folder
            </Button>
          </>
        ) : null}
        <Button
          variant="primary"
          disabled={target === null || save.isPending}
          onClick={() => {
            save.mutate();
          }}
        >
          Save location
        </Button>
        {save.isSuccess ? <span className="text-xs text-emerald-600">Saved</span> : null}
        {check.isPending ? <span className="text-xs text-slate-500">Checking…</span> : null}
      </div>
      {browsing ? (
        <FolderBrowser
          start={draft.localPath}
          onClose={() => {
            setBrowsing(false);
          }}
          onPick={(path) => {
            update({ localPath: path });
            setBrowsing(false);
          }}
        />
      ) : null}
    </section>
  );
}
