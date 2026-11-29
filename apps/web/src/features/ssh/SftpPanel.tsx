import { useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { IDockviewPanelProps } from "dockview-react";
import { formatBytes, isValidRemoteName, joinRemotePath } from "@pitikaconsole/shared";
import type { SftpEntry } from "@pitikaconsole/shared";
import { Button, ErrorText } from "../../components/ui";
import { apiClient } from "../../lib/api";
import { isApiError } from "../../lib/errors";
import { platform } from "../../platform";
import { breadcrumbs } from "./paths";

export interface SftpPanelParams {
  sessionId: string;
  label?: string;
}

const sftpKeys = {
  limits: ["sftp-limits"] as const,
  list: (sessionId: string, path: string) => ["sftp", sessionId, path] as const,
};

function TypeMark({ entry }: { entry: SftpEntry }) {
  const text = entry.type === "directory" ? "DIR" : entry.type === "symlink" ? "LNK" : "";
  return <span className="inline-block w-8 font-mono text-[10px] text-slate-500">{text}</span>;
}

/**
 * SFTP browser for one SSH session. Every call goes through the server, which reuses the
 * session's SSH connection; the browser never sees the device credentials.
 */
export function SftpPanel({ params }: IDockviewPanelProps<SftpPanelParams>) {
  const { sessionId } = params;
  const queryClient = useQueryClient();
  const [path, setPath] = useState("~");
  const [pathInput, setPathInput] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const [uploadProgress, setUploadProgress] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  const limits = useQuery({
    queryKey: sftpKeys.limits,
    queryFn: ({ signal }) => apiClient.sftpLimits(signal),
    staleTime: Infinity,
  });
  const list = useQuery({
    queryKey: sftpKeys.list(sessionId, path),
    queryFn: ({ signal }) => apiClient.sftpList(sessionId, path, signal),
    retry: false,
  });
  const resolved = list.data?.path ?? path;

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ["sftp", sessionId] });
  };

  const action = useMutation({
    mutationFn: async (run: () => Promise<unknown>) => run(),
    onSuccess: () => {
      refresh();
    },
  });

  const go = (next: string) => {
    setMessage(null);
    action.reset();
    setPath(next);
  };

  const askName = (prompt: string, initial = ""): string | null => {
    const name = window.prompt(prompt, initial);
    if (name === null) return null;
    const trimmed = name.trim();
    if (!isValidRemoteName(trimmed)) {
      setMessage("Names cannot be empty, contain / or control characters, or be . or ..");
      return null;
    }
    return trimmed;
  };

  const mkdir = () => {
    const name = askName("New folder name");
    if (name === null) return;
    action.mutate(() => apiClient.sftpMkdir(sessionId, joinRemotePath(resolved, name)));
  };

  const rename = (entry: SftpEntry) => {
    const name = askName(`Rename ${entry.name} to`, entry.name);
    if (name === null || name === entry.name) return;
    action.mutate(() =>
      apiClient.sftpRename(sessionId, entry.path, joinRemotePath(resolved, name)),
    );
  };

  const remove = (entry: SftpEntry) => {
    const what = entry.type === "directory" ? "the empty folder" : "the file";
    if (!window.confirm(`Delete ${what} ${entry.path}? This cannot be undone.`)) return;
    action.mutate(() => apiClient.sftpDelete(sessionId, entry.path));
  };

  const download = (entry: SftpEntry) => {
    const max = limits.data?.maxDownloadBytes;
    if (max !== undefined && entry.size > max) {
      setMessage(`${entry.name} is larger than the download limit (${formatBytes(max)}).`);
      return;
    }
    platform.download(apiClient.sftpDownloadUrl(sessionId, entry.path));
  };

  const upload = async (files: FileList) => {
    setMessage(null);
    const max = limits.data?.maxUploadBytes;
    const done: string[] = [];
    try {
      for (const file of Array.from(files)) {
        if (max !== undefined && file.size > max) {
          setMessage(`${file.name} is larger than the upload limit (${formatBytes(max)}).`);
          continue;
        }
        setUploadProgress(`Uploading ${file.name} (${formatBytes(file.size)})…`);
        try {
          await apiClient.sftpUpload(sessionId, resolved, file.name, file);
        } catch (error) {
          if (!isApiError(error, 409)) throw error;
          if (!window.confirm(`${file.name} already exists here. Replace it?`)) continue;
          await apiClient.sftpUpload(sessionId, resolved, file.name, file, true);
        }
        done.push(file.name);
      }
      if (done.length > 0) setMessage(`Uploaded ${done.join(", ")}.`);
    } catch (error) {
      action.reset();
      setMessage(error instanceof Error ? error.message : "Upload failed.");
    } finally {
      setUploadProgress(null);
      refresh();
    }
  };

  const ended = isApiError(list.error, 404);

  return (
    <div
      className="flex h-full flex-col text-sm text-slate-800 dark:text-slate-200"
      data-testid="sftp-panel"
    >
      <div className="flex flex-wrap items-center gap-2 border-b border-slate-200 px-3 py-2 dark:border-slate-800">
        <nav aria-label="Path" className="flex flex-wrap items-center gap-0.5 font-mono text-xs">
          {breadcrumbs(resolved).map((crumb, index) => (
            <span key={crumb.path} className="inline-flex items-center">
              {index > 1 ? <span className="text-slate-400">/</span> : null}
              <button
                type="button"
                className="rounded px-1 hover:bg-slate-100 dark:hover:bg-slate-800"
                onClick={() => {
                  go(crumb.path);
                }}
              >
                {crumb.name}
              </button>
            </span>
          ))}
        </nav>
        <div className="ml-auto flex flex-wrap gap-1">
          <Button
            className="!px-2 !py-0.5 text-xs"
            disabled={list.data?.parent == null}
            onClick={() => {
              if (list.data?.parent) go(list.data.parent);
            }}
          >
            Up
          </Button>
          <Button
            className="!px-2 !py-0.5 text-xs"
            onClick={() => {
              go("~");
            }}
          >
            Home
          </Button>
          <Button className="!px-2 !py-0.5 text-xs" onClick={refresh}>
            Refresh
          </Button>
          <Button className="!px-2 !py-0.5 text-xs" disabled={ended} onClick={mkdir}>
            New folder
          </Button>
          <Button
            className="!px-2 !py-0.5 text-xs"
            variant="primary"
            disabled={ended || uploadProgress !== null}
            onClick={() => fileInput.current?.click()}
          >
            Upload
          </Button>
          <input
            ref={fileInput}
            type="file"
            multiple
            hidden
            data-testid="sftp-upload-input"
            onChange={(e) => {
              const files = e.target.files;
              if (files && files.length > 0) void upload(files);
              e.target.value = "";
            }}
          />
        </div>
      </div>
      <div className="flex items-center gap-2 border-b border-slate-200 px-3 py-1 dark:border-slate-800">
        <input
          aria-label="Go to path"
          placeholder="Go to path, e.g. /var/log"
          value={pathInput}
          onChange={(e) => {
            setPathInput(e.target.value);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && pathInput.trim() !== "") {
              go(pathInput.trim());
              setPathInput("");
            }
          }}
          className="w-full max-w-md rounded border border-slate-300 bg-white px-2 py-0.5 font-mono text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
        />
        {limits.data ? (
          <span className="text-xs whitespace-nowrap text-slate-500">
            Upload ≤ {formatBytes(limits.data.maxUploadBytes)} · download ≤{" "}
            {formatBytes(limits.data.maxDownloadBytes)}
          </span>
        ) : null}
      </div>
      {uploadProgress ? (
        <p role="status" className="px-3 py-1 text-xs text-slate-600 dark:text-slate-400">
          {uploadProgress}
        </p>
      ) : null}
      {message ? (
        <p role="status" className="px-3 py-1 text-xs text-slate-600 dark:text-slate-400">
          {message}
        </p>
      ) : null}
      {action.error ? (
        <div className="px-3 py-1">
          <ErrorText error={action.error} />
        </div>
      ) : null}
      <div className="min-h-0 flex-1 overflow-auto">
        {list.isPending ? (
          <p className="p-3 text-slate-500">Loading…</p>
        ) : list.isError ? (
          <div className="p-3">
            {ended ? (
              <p role="alert" className="text-rose-600">
                This SSH session has ended. Reconnect the terminal and open Files again.
              </p>
            ) : (
              <ErrorText error={list.error} />
            )}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[36rem] text-left text-xs">
              <thead className="sticky top-0 bg-slate-50 text-slate-500 dark:bg-slate-900">
                <tr>
                  <th className="px-3 py-1 font-medium">Name</th>
                  <th className="px-3 py-1 text-right font-medium">Size</th>
                  <th className="px-3 py-1 font-medium">Modified</th>
                  <th className="px-3 py-1 font-medium">Mode</th>
                  <th className="px-3 py-1">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {list.data.entries.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="px-3 py-2 text-slate-500">
                      Empty folder.
                    </td>
                  </tr>
                ) : null}
                {list.data.entries.map((entry) => (
                  <tr
                    key={entry.path}
                    className="border-t border-slate-100 hover:bg-slate-50 dark:border-slate-800 dark:hover:bg-slate-900"
                  >
                    <td className="px-3 py-1">
                      <TypeMark entry={entry} />
                      {entry.type === "directory" || entry.type === "symlink" ? (
                        <button
                          type="button"
                          className="text-sky-700 hover:underline dark:text-sky-400"
                          onClick={() => {
                            go(entry.path);
                          }}
                        >
                          {entry.name}
                        </button>
                      ) : (
                        <span>{entry.name}</span>
                      )}
                    </td>
                    <td className="px-3 py-1 text-right font-mono">
                      {entry.type === "file" ? formatBytes(entry.size) : ""}
                    </td>
                    <td className="px-3 py-1 whitespace-nowrap">
                      {entry.modifiedAt ? new Date(entry.modifiedAt).toLocaleString() : ""}
                    </td>
                    <td className="px-3 py-1 font-mono">{entry.permissions ?? ""}</td>
                    <td className="px-3 py-1 text-right whitespace-nowrap">
                      {entry.type === "file" ? (
                        <button
                          type="button"
                          className="mr-2 text-sky-700 hover:underline dark:text-sky-400"
                          onClick={() => {
                            download(entry);
                          }}
                        >
                          Download
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="mr-2 hover:underline"
                        onClick={() => {
                          rename(entry);
                        }}
                      >
                        Rename
                      </button>
                      <button
                        type="button"
                        className="text-rose-600 hover:underline dark:text-rose-400"
                        onClick={() => {
                          remove(entry);
                        }}
                      >
                        Delete
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {list.data?.truncated ? (
          <p className="px-3 py-1 text-xs text-amber-600">
            Only the first entries are shown. Use Go to path for a narrower folder.
          </p>
        ) : null}
      </div>
    </div>
  );
}
