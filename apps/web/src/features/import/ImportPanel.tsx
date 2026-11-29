import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  CSV_COLUMNS,
  CSV_TEMPLATE,
  IMPORT_FORMAT_LABELS,
  IMPORT_FORMATS,
} from "@pitikaconsole/shared";
import type {
  ImportCandidateInput,
  ImportCommitResponse,
  ImportFormat,
  ImportPreviewResponse,
  ImportPreviewRow,
} from "@pitikaconsole/shared";
import { Button, ErrorText, SelectField, TextArea } from "../../components/ui";
import { apiClient, queryKeys } from "../../lib/api";
import { useHasRole } from "../../lib/session";

const FORMAT_HELP: Record<ImportFormat, string> = {
  csv: `One row per connection; rows with the same name and host become one device. Columns: ${CSV_COLUMNS.join(", ")}. Tags are separated by ";". A password column is ignored.`,
  "ssh-config":
    "Paste or upload ~/.ssh/config. Every Host without wildcards becomes a device with an SSH connection; HostName, Port, User and the first ProxyJump hop are read. Keys (IdentityFile) are not imported.",
  mremoteng:
    "Upload confCons.xml. Folders become groups. Passwords in the file are encrypted by mRemoteNG and are never read. A fully encrypted file must be saved without full-file encryption first.",
  remmina:
    "Upload one or more .remmina files (from ~/.local/share/remmina). RDP, VNC, SSH/SFTP and WWW profiles are read; stored passwords are ignored.",
  "putty-reg":
    "On Windows run: reg export HKCU\\Software\\SimonTatham\\PuTTY\\Sessions putty.reg, then upload putty.reg. SSH and Telnet sessions are read.",
  "guacamole-xml":
    "Upload Guacamole's user-mapping.xml. Connections are read; every password in the file (logins and connections) is ignored.",
};

const ACCEPT: Record<ImportFormat, string> = {
  csv: ".csv,text/csv",
  "ssh-config": "",
  mremoteng: ".xml",
  remmina: ".remmina",
  "putty-reg": ".reg",
  "guacamole-xml": ".xml",
};

function download(name: string, text: string, type: string): void {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 1000);
}

/** The commit takes the candidate fields only (no preview-only key / errors / duplicates). */
function toCandidate(row: ImportPreviewRow): ImportCandidateInput {
  return {
    name: row.name,
    host: row.host,
    group: row.group,
    osType: row.osType,
    tags: row.tags,
    favorite: row.favorite,
    notes: row.notes,
    connections: row.connections,
    source: row.source,
  };
}

/** Import devices from other tools. Preview first; nothing is written until Import. */
export function ImportPanel() {
  const isOperator = useHasRole("operator");
  const isAdmin = useHasRole("admin");
  const queryClient = useQueryClient();
  const [format, setFormat] = useState<ImportFormat>("csv");
  const [pasted, setPasted] = useState("");
  const [files, setFiles] = useState<{ name: string; text: string }[]>([]);
  const [preview, setPreview] = useState<ImportPreviewResponse | null>(null);
  const [rows, setRows] = useState<ImportPreviewRow[]>([]);
  const [included, setIncluded] = useState<Set<string>>(new Set());
  const [skipDuplicates, setSkipDuplicates] = useState(true);
  const [defaultGroup, setDefaultGroup] = useState("");
  const [result, setResult] = useState<ImportCommitResponse | null>(null);

  const credentials = useQuery({
    queryKey: queryKeys.credentials,
    queryFn: ({ signal }) => apiClient.listCredentials(signal),
    enabled: isOperator,
  });
  const groups = useQuery({
    queryKey: queryKeys.groups,
    queryFn: ({ signal }) => apiClient.listGroups(signal),
  });

  const sources = [
    ...files,
    ...(pasted.trim() === "" ? [] : [{ name: "pasted text", text: pasted }]),
  ];

  const previewMutation = useMutation({
    mutationFn: () => apiClient.importPreview({ format, files: sources }),
    onSuccess: (response) => {
      setPreview(response);
      setRows(response.rows);
      setResult(null);
      setIncluded(
        new Set(
          response.rows
            .filter((r) => r.errors.length === 0 && r.duplicateOf === null && !r.duplicateInImport)
            .map((r) => r.key),
        ),
      );
    },
  });
  const commit = useMutation({
    mutationFn: (dryRun: boolean) =>
      apiClient.importCommit({
        source: format,
        dryRun,
        skipDuplicates,
        defaultGroupId: defaultGroup === "" ? null : defaultGroup,
        devices: rows.filter((r) => included.has(r.key)).map(toCandidate),
      }),
    onSuccess: (response) => {
      setResult(response);
      if (!response.dryRun) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.allDevices });
        void queryClient.invalidateQueries({ queryKey: queryKeys.groups });
      }
    },
  });

  const readFiles = async (list: FileList | null) => {
    if (!list) return;
    const read = await Promise.all(
      Array.from(list).map(async (file) => ({ name: file.name, text: await file.text() })),
    );
    setFiles(read);
  };

  const setCredential = (rowKey: string, index: number, credentialId: string) => {
    setRows((current) =>
      current.map((row) =>
        row.key !== rowKey
          ? row
          : {
              ...row,
              connections: row.connections.map((c, i) =>
                i === index ? { ...c, credentialId: credentialId === "" ? null : credentialId } : c,
              ),
            },
      ),
    );
  };

  if (!isOperator) {
    return (
      <p className="p-6 text-sm text-slate-500">
        Importing devices needs the operator or admin role.
      </p>
    );
  }

  const selectedCount = rows.filter((r) => included.has(r.key)).length;

  return (
    <div className="h-full overflow-y-auto p-6 text-sm text-slate-800 dark:text-slate-200">
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <h1 className="text-lg font-semibold">Import devices</h1>
        <div className="ml-auto flex gap-2">
          <Button
            onClick={() => {
              download("pitikaconsole-import-template.csv", CSV_TEMPLATE, "text/csv;charset=utf-8");
            }}
          >
            CSV template
          </Button>
          {isAdmin ? (
            <a
              href={apiClient.inventoryCsvUrl()}
              download
              className="inline-flex items-center rounded-md border border-slate-300 px-3 py-1.5 text-sm font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
            >
              Export inventory CSV
            </a>
          ) : null}
        </div>
      </div>
      <p className="mb-4 max-w-3xl text-xs text-slate-500">
        Imports never create credentials and never read passwords. A username in the file selects a
        saved credential with that username when exactly one exists; otherwise it is written into
        the device notes so you can attach a credential later.
      </p>
      <div className="grid max-w-4xl gap-3">
        <SelectField
          label="Format"
          value={format}
          onChange={(e) => {
            setFormat(e.target.value as ImportFormat);
            setFiles([]);
            setPreview(null);
            setRows([]);
            setResult(null);
          }}
        >
          {IMPORT_FORMATS.map((f) => (
            <option key={f} value={f}>
              {IMPORT_FORMAT_LABELS[f]}
            </option>
          ))}
        </SelectField>
        <p className="text-xs text-slate-600 dark:text-slate-300">{FORMAT_HELP[format]}</p>
        <label className="block">
          <span className="mb-1 block text-xs font-medium text-slate-600 dark:text-slate-300">
            File{format === "remmina" ? "s" : ""}
          </span>
          <input
            type="file"
            multiple={format === "remmina" || format === "csv"}
            accept={ACCEPT[format] || undefined}
            aria-label="Import files"
            onChange={(e) => {
              void readFiles(e.target.files);
            }}
          />
          {files.length > 0 ? (
            <span className="mt-1 block text-xs text-slate-500">
              {files.map((f) => f.name).join(", ")}
            </span>
          ) : null}
        </label>
        {format === "csv" || format === "ssh-config" ? (
          <TextArea
            label="…or paste the text"
            value={pasted}
            onChange={(e) => {
              setPasted(e.target.value);
            }}
          />
        ) : null}
        <div>
          <Button
            variant="primary"
            disabled={sources.length === 0 || previewMutation.isPending}
            onClick={() => {
              previewMutation.mutate();
            }}
          >
            Preview
          </Button>
        </div>
        <ErrorText error={previewMutation.error} />
      </div>

      {preview ? (
        <section aria-label="Import preview" className="mt-5">
          <h2 className="mb-1 font-semibold">
            Preview: {rows.length} device(s), {selectedCount} selected
          </h2>
          {preview.skippedPasswords > 0 ? (
            <p className="text-xs text-amber-700 dark:text-amber-300">
              {preview.skippedPasswords} password(s) in the file were skipped and not imported.
            </p>
          ) : null}
          {preview.notices.map((n) => (
            <p key={n} className="text-xs text-slate-600 dark:text-slate-300">
              {n}
            </p>
          ))}
          <div className="my-3 flex flex-wrap items-end gap-4">
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={skipDuplicates}
                onChange={(e) => {
                  setSkipDuplicates(e.target.checked);
                }}
              />
              Skip devices that already exist (same host and name)
            </label>
            <SelectField
              label="Group for rows without one"
              className="w-60"
              value={defaultGroup}
              onChange={(e) => {
                setDefaultGroup(e.target.value);
              }}
            >
              <option value="">No group</option>
              {(groups.data ?? []).map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name}
                </option>
              ))}
            </SelectField>
            <Button
              disabled={selectedCount === 0 || commit.isPending}
              onClick={() => {
                commit.mutate(true);
              }}
            >
              Dry run
            </Button>
            <Button
              variant="primary"
              disabled={selectedCount === 0 || commit.isPending}
              onClick={() => {
                commit.mutate(false);
              }}
            >
              Import {selectedCount}
            </Button>
          </div>
          <ErrorText error={commit.error} />
          {result ? (
            <div
              role="status"
              className="mb-3 rounded-md border border-slate-200 p-2 text-xs dark:border-slate-800"
            >
              <p className="font-medium">
                {result.dryRun ? "Dry run (nothing written): would add" : "Added"}{" "}
                {result.created.length} device(s)
                {result.groupsCreated.length > 0
                  ? `, ${result.dryRun ? "would create" : "created"} group(s) ${result.groupsCreated.join(", ")}`
                  : ""}
                .
              </p>
              {result.skipped.map((s) => (
                <p key={`${s.host}-${s.name}`} className="text-slate-500">
                  Skipped {s.name} ({s.host}): {s.reason}
                </p>
              ))}
            </div>
          ) : null}
          <div className="overflow-x-auto">
            <table className="w-full min-w-[900px] text-left">
              <thead className="text-xs text-slate-500">
                <tr>
                  <th className="w-8 pb-1" />
                  <th>Name</th>
                  <th>Host</th>
                  <th>Group</th>
                  <th>Connections (credential)</th>
                  <th>Problems</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr
                    key={row.key}
                    className="border-t border-slate-200 align-top dark:border-slate-800"
                  >
                    <td className="py-1.5">
                      <input
                        type="checkbox"
                        aria-label={`Include ${row.name}`}
                        disabled={row.errors.length > 0}
                        checked={included.has(row.key)}
                        onChange={(e) => {
                          const next = new Set(included);
                          if (e.target.checked) next.add(row.key);
                          else next.delete(row.key);
                          setIncluded(next);
                        }}
                      />
                    </td>
                    <td className="py-1.5 pr-3">
                      {row.name}
                      {row.duplicateOf ? (
                        <span className="ml-1 rounded bg-amber-100 px-1 text-[11px] text-amber-800 dark:bg-amber-900 dark:text-amber-200">
                          exists
                        </span>
                      ) : null}
                      {row.duplicateInImport ? (
                        <span className="ml-1 rounded bg-amber-100 px-1 text-[11px] text-amber-800 dark:bg-amber-900 dark:text-amber-200">
                          repeated
                        </span>
                      ) : null}
                      <span className="block text-[11px] text-slate-500">{row.source}</span>
                    </td>
                    <td className="py-1.5 pr-3 font-mono text-xs">{row.host || "—"}</td>
                    <td className="py-1.5 pr-3 text-xs">{row.group ?? "—"}</td>
                    <td className="py-1.5 pr-3 text-xs">
                      {row.connections.length === 0 ? "none" : null}
                      {row.connections.map((c, index) => (
                        <div
                          key={`${c.protocol}-${String(index)}`}
                          className="mb-1 flex flex-wrap items-center gap-2"
                        >
                          <span className="font-medium uppercase">{c.protocol}</span>
                          <span>{c.port ?? "default port"}</span>
                          {c.username ? (
                            <span className="text-slate-500">user {c.username}</span>
                          ) : null}
                          {c.protocol !== "web" ? (
                            <select
                              aria-label={`Credential for ${row.name} ${c.protocol}`}
                              className="rounded border border-slate-300 bg-white px-1 py-0.5 text-xs dark:border-slate-700 dark:bg-slate-950"
                              value={c.credentialId ?? ""}
                              onChange={(e) => {
                                setCredential(row.key, index, e.target.value);
                              }}
                            >
                              <option value="">No credential</option>
                              {(credentials.data ?? []).map((cred) => (
                                <option key={cred.id} value={cred.id}>
                                  {cred.label}
                                  {cred.username ? ` (${cred.username})` : ""}
                                </option>
                              ))}
                            </select>
                          ) : null}
                        </div>
                      ))}
                    </td>
                    <td className="py-1.5 text-xs">
                      {row.errors.map((e) => (
                        <span key={e} className="block text-rose-600 dark:text-rose-400">
                          {e}
                        </span>
                      ))}
                      {row.warnings.map((w) => (
                        <span key={w} className="block text-amber-700 dark:text-amber-300">
                          {w}
                        </span>
                      ))}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}
    </div>
  );
}
