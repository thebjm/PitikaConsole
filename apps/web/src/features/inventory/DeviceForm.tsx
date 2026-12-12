import { useEffect, useRef, useState } from "react";
import type { SyntheticEvent } from "react";
import {
  AdUsernameFormatSchema,
  DEFAULT_WEB_SCHEME,
  OsTypeSchema,
  SignInModeSchema,
  supportsSignInModes,
  ProtocolSchema,
  defaultPort,
  isValidHost,
  normalizeStartPage,
  normalizeWebConnection,
  parseConnectionOptions,
  withDefaultEngine,
} from "@pitikaconsole/shared";
import type {
  AdUsernameFormat,
  Credential,
  Device,
  EngineChoice,
  Group,
  OsType,
  Protocol,
  SignInMode,
} from "@pitikaconsole/shared";
import { Button, ErrorText, SelectField, TextArea, TextField } from "../../components/ui";
import { groupPaths } from "../../lib/inventory";
import { ProtocolOptionsFields } from "./ProtocolOptionsFields";
import { parseOptionsText } from "./protocolOptions";
import { WebTargetFields } from "./WebTargetFields";
import { WinrmTestButton } from "./WinrmTestButton";
import { SHARED_LOCKED_PICKER_TEXT } from "../../lib/sharedCredentials";

export interface ConnectionResult {
  /** Present for connections that already exist on the server. */
  id?: string;
  protocol: Protocol;
  /** Undefined means "use the protocol default". */
  port?: number;
  credentialId: string | null;
  /** "Sign in with" (Shared password / AD password / My credentials / Ask every time). */
  signIn: SignInMode;
  adUsernameFormat: AdUsernameFormat | null;
  adDomain: string | null;
  options: Record<string, unknown>;
}

export interface DeviceFormResult {
  fields: {
    name: string;
    host: string;
    tags: string[];
    groupId: string | null;
    osType: OsType;
    notes: string | null;
    favorite: boolean;
  };
  connections: ConnectionResult[];
}

interface ConnectionDraft {
  key: string;
  id?: string;
  protocol: Protocol;
  port: string;
  credentialId: string;
  signIn: SignInMode;
  /** "" = the default (as typed) */
  adUsernameFormat: AdUsernameFormat | "";
  adDomain: string;
  /** SSH only: id of another SSH connection to use as ProxyJump ("" = none). */
  jumpConnectionId: string;
  optionsJson: string;
}

/** An SSH connection that can serve as a jump host. */
export interface JumpTarget {
  connectionId: string;
  label: string;
}

const PROTOCOL_LABELS: Record<Protocol, string> = {
  ssh: "SSH",
  rdp: "RDP",
  vnc: "VNC",
  telnet: "Telnet",
  web: "Web UI",
  winrm: "WinRM",
  docker: "Docker",
};

const SIGN_IN_LABELS: Record<SignInMode, string> = {
  shared: "Shared password",
  ad: "AD password (the person's own)",
  personal: "My credentials (each person's own)",
  ask: "Ask every time",
};

const SIGN_IN_HINTS: Record<Exclude<SignInMode, "shared">, string> = {
  ad: "Each person connects with the AD account they signed in to PitikaConsole with. The password is kept in server memory only for their sign-in; after a restart, or for local accounts, they are asked for it.",
  personal:
    "Each person picks a login from their own personal vault (My credentials) the first time; nobody else can see it.",
  ask: "The username and password are asked for every time someone connects, and never stored.",
};

/** Whether this saved connection's form fields differ from what the server has. */
function isDraftDirty(draft: ConnectionDraft, saved: Device["connections"] | undefined): boolean {
  const original = saved?.find((c) => c.id === draft.id);
  if (original === undefined) return true;
  const options = parseOptionsText(draft.optionsJson);
  return (
    draft.protocol !== original.protocol ||
    (draft.port.trim() !== "" && Number(draft.port) !== original.port) ||
    (draft.credentialId === "" ? null : draft.credentialId) !== original.credentialId ||
    draft.signIn !== original.signIn ||
    (draft.adUsernameFormat === "" ? null : draft.adUsernameFormat) !== original.adUsernameFormat ||
    (draft.adDomain.trim() === "" ? null : draft.adDomain.trim()) !== original.adDomain ||
    JSON.stringify(options ?? null) !== JSON.stringify(original.options)
  );
}

let draftCounter = 0;
const nextKey = () => {
  draftCounter += 1;
  return `c${String(draftCounter)}`;
};

function toDraft(connection: Device["connections"][number], deviceHost: string): ConnectionDraft {
  let rest: Record<string, unknown> = { ...connection.options };
  let port: number = connection.port;
  if (connection.protocol === "web") {
    // Older web connections kept one URL; show them as scheme / host / port / start page.
    const normalized = normalizeWebConnection(rest, port);
    rest = { ...normalized.options };
    port = normalized.port ?? port;
    if (rest.host === deviceHost) delete rest.host;
  }
  let jumpConnectionId = "";
  const jump = rest.jumpHost;
  if (
    typeof jump === "object" &&
    jump !== null &&
    "connectionId" in jump &&
    typeof jump.connectionId === "string"
  ) {
    jumpConnectionId = jump.connectionId;
    delete rest.jumpHost;
  }
  return {
    key: nextKey(),
    id: connection.id,
    protocol: connection.protocol,
    port: String(port),
    credentialId: connection.credentialId ?? "",
    signIn: connection.signIn,
    adUsernameFormat: connection.adUsernameFormat ?? "",
    adDomain: connection.adDomain ?? "",
    jumpConnectionId,
    optionsJson: Object.keys(rest).length > 0 ? JSON.stringify(rest, null, 2) : "",
  };
}

function emptyDraft(protocol: Protocol = "ssh", sharedAccess = true): ConnectionDraft {
  return {
    key: nextKey(),
    protocol,
    port: "",
    credentialId: "",
    // Without shared vault access there is no "Shared password" to pick.
    signIn: sharedAccess || !supportsSignInModes(protocol) ? "shared" : "ask",
    adUsernameFormat: "",
    adDomain: "",
    jumpConnectionId: "",
    optionsJson: "",
  };
}

interface DeviceFormProps {
  initial?: Device;
  groups: Group[];
  credentials: Credential[];
  /** SSH connections on other devices that can be picked as a jump host. */
  jumpTargets?: JumpTarget[];
  /** Viewers see the form read-only. */
  readOnly?: boolean;
  /**
   * Shared vault access (given by the superuser). Without it the "Shared password" option and the
   * shared credential picker are hidden, and a shared credential already on a connection is
   * shown read-only and kept as it is.
   */
  sharedAccess?: boolean;
  /**
   * Shared vault access but the vault is locked in this session: shared credentials can't be
   * listed, picked or changed until it is unlocked (one already on a connection is kept).
   */
  sharedLocked?: boolean;
  submitting?: boolean;
  error?: unknown;
  onSubmit: (result: DeviceFormResult) => void;
  onDelete?: () => void;
  /**
   * Settings → PitikaEngine → Default engine for new connections (undefined while loading; the
   * server then applies the same setting). Only new connections get it.
   */
  defaultEngine?: EngineChoice | undefined;
}

/** Create/edit form for a device and its connections. Validates with the shared schemas. */
export function DeviceForm({
  initial,
  groups,
  credentials,
  jumpTargets = [],
  readOnly = false,
  sharedAccess = true,
  sharedLocked = false,
  submitting = false,
  error,
  onSubmit,
  onDelete,
  defaultEngine,
}: DeviceFormProps) {
  // Shared credentials can be picked or changed only with access and an unlocked vault.
  const canPickShared = sharedAccess && !sharedLocked;
  const [name, setName] = useState(initial?.name ?? "");
  const [host, setHost] = useState(initial?.host ?? "");
  const [tags, setTags] = useState(initial?.tags.join(", ") ?? "");
  const [groupId, setGroupId] = useState(initial?.groupId ?? "");
  const [osType, setOsType] = useState<OsType>(initial?.osType ?? "linux");
  const [notes, setNotes] = useState(initial?.notes ?? "");
  const [favorite, setFavorite] = useState(initial?.favorite ?? false);
  const [connections, setConnections] = useState<ConnectionDraft[]>(
    initial
      ? initial.connections.map((c) => toDraft(c, initial.host))
      : [emptyDraft("ssh", sharedAccess)],
  );
  // A connection added with "Add connection" scrolls into view with its protocol focused.
  const addedKeyRef = useRef<string | null>(null);
  const connectionsRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const key = addedKeyRef.current;
    if (key === null) return;
    addedKeyRef.current = null;
    const row = connectionsRef.current?.querySelector<HTMLElement>(
      `[data-connection-key="${key}"]`,
    );
    if (row) {
      // jsdom (tests) has no scrollIntoView.
      if ("scrollIntoView" in row) row.scrollIntoView({ block: "nearest", behavior: "smooth" });
      row.querySelector<HTMLElement>("select")?.focus({ preventScroll: true });
    }
  }, [connections]);
  const addConnection = () => {
    const draft = emptyDraft("ssh", sharedAccess);
    addedKeyRef.current = draft.key;
    setConnections((list) => [...list, draft]);
  };
  const [problems, setProblems] = useState<string[]>([]);

  const patchConnection = (key: string, patch: Partial<ConnectionDraft>) => {
    setConnections((list) => list.map((c) => (c.key === key ? { ...c, ...patch } : c)));
  };

  const validate = (): DeviceFormResult | string[] => {
    const errors: string[] = [];
    if (name.trim() === "") errors.push("Name is required.");
    if (!isValidHost(host.trim())) errors.push("Host must be an IP address or a hostname.");
    const results: ConnectionResult[] = [];
    connections.forEach((draft, index) => {
      const label = `Connection ${String(index + 1)} (${PROTOCOL_LABELS[draft.protocol]})`;
      let options: Record<string, unknown> = {};
      if (draft.optionsJson.trim() !== "") {
        try {
          const parsed: unknown = JSON.parse(draft.optionsJson);
          if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
            throw new Error();
          options = parsed as Record<string, unknown>;
        } catch {
          errors.push(`${label}: options must be a JSON object.`);
          return;
        }
      }
      let webPort: number | undefined;
      if (draft.protocol === "web") {
        // A pasted legacy `url` in the JSON is split into the fields; the start page is tidied.
        const typedPort = draft.port.trim() === "" ? undefined : Number(draft.port);
        const normalized = normalizeWebConnection(options, typedPort);
        options = { ...normalized.options };
        if (typeof options.scheme !== "string") options.scheme = DEFAULT_WEB_SCHEME;
        if (typeof options.startPage === "string") {
          const startPage = normalizeStartPage(options.startPage);
          if (startPage === null) {
            errors.push(
              `${label}: start page must be a path on the device, like /login or /#/dashboard.`,
            );
            return;
          }
          if (startPage === "/") delete options.startPage;
          else options.startPage = startPage;
        }
        if (options.host === host.trim()) delete options.host;
        // Always send the port so a scheme switch (80 ↔ 443) really reaches the server.
        webPort = normalized.port ?? defaultPort("web", options);
      }
      if (draft.protocol === "ssh" && draft.jumpConnectionId !== "") {
        if ("jumpHost" in options) {
          errors.push(`${label}: pick a jump host or set options.jumpHost, not both.`);
          return;
        }
        options = { ...options, jumpHost: { connectionId: draft.jumpConnectionId } };
      }
      // A new Telnet/VNC/RDP connection is saved with the engine it shows (the default unless
      // changed); saved connections keep exactly what they have.
      if (draft.id === undefined && defaultEngine !== undefined) {
        options = withDefaultEngine(draft.protocol, options, defaultEngine);
      }
      const checked = parseConnectionOptions(draft.protocol, options);
      if (!checked.success) {
        const issue = checked.error.issues[0];
        errors.push(
          `${label}: ${issue?.path.join(".") ?? ""} ${issue?.message ?? "invalid options"}`.trim(),
        );
        return;
      }
      let port: number | undefined = webPort;
      if (webPort === undefined && draft.port.trim() !== "") {
        port = Number(draft.port);
      }
      if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) {
        errors.push(`${label}: port must be 1–65535.`);
        return;
      }
      const signIn = supportsSignInModes(draft.protocol) ? draft.signIn : "shared";
      const adDomain = draft.adDomain.trim();
      if (signIn === "ad" && adDomain !== "" && !/^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(adDomain)) {
        errors.push(`${label}: enter the AD domain as CORP or corp.example.com.`);
        return;
      }
      results.push({
        ...(draft.id ? { id: draft.id } : {}),
        protocol: draft.protocol,
        ...(port !== undefined ? { port } : {}),
        credentialId: signIn !== "shared" || draft.credentialId === "" ? null : draft.credentialId,
        signIn,
        adUsernameFormat:
          signIn === "ad" && draft.adUsernameFormat !== "" ? draft.adUsernameFormat : null,
        adDomain: signIn === "ad" && adDomain !== "" ? adDomain : null,
        options,
      });
    });
    if (errors.length > 0) return errors;
    return {
      fields: {
        name: name.trim(),
        host: host.trim(),
        tags: tags
          .split(",")
          .map((tag) => tag.trim().toLowerCase())
          .filter((tag) => tag !== ""),
        groupId: groupId === "" ? null : groupId,
        osType,
        notes: notes.trim() === "" ? null : notes,
        favorite,
      },
      connections: results,
    };
  };

  const submit = (event: SyntheticEvent) => {
    event.preventDefault();
    const result = validate();
    if (Array.isArray(result)) {
      setProblems(result);
      return;
    }
    setProblems([]);
    onSubmit(result);
  };

  return (
    <form onSubmit={submit} className="max-w-2xl space-y-4" aria-label="Device" noValidate>
      <fieldset disabled={readOnly} className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <TextField
            label="Name"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
            }}
            required
            placeholder="pve-01"
          />
          <TextField
            label="Host"
            value={host}
            onChange={(e) => {
              setHost(e.target.value);
            }}
            required
            placeholder="192.168.1.10 or nas.home.arpa"
          />
          <SelectField
            label="Group"
            value={groupId}
            onChange={(e) => {
              setGroupId(e.target.value);
            }}
          >
            <option value="">No group</option>
            {groupPaths(groups).map((group) => (
              <option key={group.id} value={group.id}>
                {group.path}
              </option>
            ))}
          </SelectField>
          <SelectField
            label="OS type"
            value={osType}
            onChange={(e) => {
              setOsType(OsTypeSchema.parse(e.target.value));
            }}
          >
            {OsTypeSchema.options.map((os) => (
              <option key={os} value={os}>
                {os}
              </option>
            ))}
          </SelectField>
          <TextField
            label="Tags"
            hint="Comma-separated, e.g. proxmox, lab"
            value={tags}
            onChange={(e) => {
              setTags(e.target.value);
            }}
            className="sm:col-span-2"
          />
          <TextArea
            label="Notes"
            value={notes}
            onChange={(e) => {
              setNotes(e.target.value);
            }}
            className="sm:col-span-2"
          />
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={favorite}
              onChange={(e) => {
                setFavorite(e.target.checked);
              }}
            />
            Favorite
          </label>
        </div>

        <section ref={connectionsRef} aria-label="Connections" className="space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold">Connections</h2>
            {!readOnly ? <Button onClick={addConnection}>Add connection</Button> : null}
          </div>
          {connections.length === 0 ? (
            <p className="text-sm text-slate-500">
              No connections. Status checks need at least one.
            </p>
          ) : null}
          {connections.map((draft, index) => (
            <div
              key={draft.key}
              data-connection-key={draft.key}
              className="grid gap-3 rounded-lg border border-slate-200 p-3 sm:grid-cols-3 dark:border-slate-800"
              data-testid="connection-row"
            >
              <SelectField
                label={`Protocol ${String(index + 1)}`}
                value={draft.protocol}
                onChange={(e) => {
                  patchConnection(draft.key, { protocol: ProtocolSchema.parse(e.target.value) });
                }}
              >
                {ProtocolSchema.options.map((protocol) => (
                  <option key={protocol} value={protocol}>
                    {PROTOCOL_LABELS[protocol]}
                  </option>
                ))}
              </SelectField>
              <TextField
                label="Port"
                inputMode="numeric"
                value={draft.port}
                placeholder={String(
                  defaultPort(draft.protocol, parseOptionsText(draft.optionsJson) ?? {}),
                )}
                onChange={(e) => {
                  patchConnection(draft.key, { port: e.target.value.replace(/\D/g, "") });
                }}
              />
              {supportsSignInModes(draft.protocol) ? (
                <SelectField
                  label="Sign in with"
                  value={draft.signIn}
                  // A shared credential already on the connection stays as it is without access.
                  disabled={!canPickShared && draft.credentialId !== ""}
                  onChange={(e) => {
                    patchConnection(draft.key, { signIn: SignInModeSchema.parse(e.target.value) });
                  }}
                >
                  {SignInModeSchema.options
                    .filter(
                      (mode) => sharedAccess || mode !== "shared" || draft.signIn === "shared",
                    )
                    .map((mode) => (
                      <option key={mode} value={mode}>
                        {SIGN_IN_LABELS[mode]}
                      </option>
                    ))}
                </SelectField>
              ) : null}
              {!canPickShared && draft.credentialId !== "" ? (
                <p
                  className="self-end pb-2 text-xs text-slate-600 dark:text-slate-400"
                  data-testid="shared-credential-readonly"
                >
                  {sharedAccess
                    ? "Shared password — unlock the vault to see or change it"
                    : "Shared password — managed by people with shared vault access"}
                </p>
              ) : sharedLocked &&
                sharedAccess &&
                (!supportsSignInModes(draft.protocol) || draft.signIn === "shared") ? (
                <p
                  className="self-end pb-2 text-xs text-amber-700 dark:text-amber-400"
                  data-testid="shared-credential-locked"
                >
                  {SHARED_LOCKED_PICKER_TEXT}
                </p>
              ) : canPickShared &&
                (!supportsSignInModes(draft.protocol) || draft.signIn === "shared") ? (
                <SelectField
                  label={supportsSignInModes(draft.protocol) ? "Shared credential" : "Credential"}
                  value={draft.credentialId}
                  onChange={(e) => {
                    patchConnection(draft.key, { credentialId: e.target.value });
                  }}
                >
                  <option value="">None</option>
                  {credentials.map((credential) => (
                    <option key={credential.id} value={credential.id}>
                      {credential.label}
                      {credential.username ? ` (${credential.username})` : ""}
                    </option>
                  ))}
                </SelectField>
              ) : null}
              {supportsSignInModes(draft.protocol) && draft.signIn === "ad" ? (
                <>
                  <SelectField
                    label="AD username format"
                    value={draft.adUsernameFormat}
                    onChange={(e) => {
                      const value = e.target.value;
                      patchConnection(draft.key, {
                        adUsernameFormat: value === "" ? "" : AdUsernameFormatSchema.parse(value),
                      });
                    }}
                  >
                    <option value="">As signed in (default)</option>
                    <option value="down_level">DOMAIN\user</option>
                    <option value="upn">user@domain</option>
                  </SelectField>
                  <TextField
                    label="AD domain (optional)"
                    value={draft.adDomain}
                    placeholder="from your directory"
                    hint="Leave empty to use the domain of the person's AD account."
                    onChange={(e) => {
                      patchConnection(draft.key, { adDomain: e.target.value });
                    }}
                  />
                </>
              ) : null}
              {supportsSignInModes(draft.protocol) && draft.signIn !== "shared" ? (
                <p className="text-xs text-slate-500 sm:col-span-3" data-testid="sign-in-hint">
                  {SIGN_IN_HINTS[draft.signIn]}
                </p>
              ) : null}
              {draft.protocol === "ssh" ? (
                <SelectField
                  label="Jump host (ProxyJump)"
                  value={draft.jumpConnectionId}
                  onChange={(e) => {
                    patchConnection(draft.key, { jumpConnectionId: e.target.value });
                  }}
                  className="sm:col-span-3"
                >
                  <option value="">None (connect directly)</option>
                  {jumpTargets
                    .filter((t) => t.connectionId !== draft.id)
                    .map((t) => (
                      <option key={t.connectionId} value={t.connectionId}>
                        {t.label}
                      </option>
                    ))}
                  {draft.jumpConnectionId !== "" &&
                  !jumpTargets.some((t) => t.connectionId === draft.jumpConnectionId) ? (
                    <option value={draft.jumpConnectionId}>Unknown connection</option>
                  ) : null}
                </SelectField>
              ) : null}
              {draft.protocol === "web" ? (
                <WebTargetFields
                  optionsJson={draft.optionsJson}
                  port={draft.port}
                  deviceHost={host}
                  onChange={(patch) => {
                    patchConnection(draft.key, patch);
                  }}
                />
              ) : null}
              <ProtocolOptionsFields
                protocol={draft.protocol}
                optionsJson={draft.optionsJson}
                credentialType={
                  credentials.find((c) => c.id === draft.credentialId)?.secretType ?? null
                }
                isNew={draft.id === undefined}
                {...(defaultEngine !== undefined ? { defaultEngine } : {})}
                onChange={(optionsJson) => {
                  patchConnection(draft.key, { optionsJson });
                }}
              />
              {draft.protocol === "winrm" && !readOnly ? (
                <WinrmTestButton
                  connectionId={draft.id}
                  dirty={isDraftDirty(draft, initial?.connections)}
                />
              ) : null}
              <TextArea
                label="Advanced options (JSON, optional)"
                value={draft.optionsJson}
                placeholder={draft.protocol === "ssh" ? '{ "keepaliveSeconds": 30 }' : "{}"}
                onChange={(e) => {
                  patchConnection(draft.key, { optionsJson: e.target.value });
                }}
                className="font-mono sm:col-span-3"
              />
              {!readOnly ? (
                <div className="sm:col-span-3">
                  <Button
                    variant="ghost"
                    onClick={() => {
                      setConnections((list) => list.filter((c) => c.key !== draft.key));
                    }}
                  >
                    Remove connection {index + 1}
                  </Button>
                </div>
              ) : null}
            </div>
          ))}
          {!readOnly ? (
            <div className="flex justify-end">
              <Button onClick={addConnection} aria-label="Add connection below">
                Add connection
              </Button>
            </div>
          ) : null}
        </section>
      </fieldset>

      {problems.length > 0 ? (
        <ul
          role="alert"
          className="list-disc space-y-0.5 pl-5 text-sm text-rose-600 dark:text-rose-400"
        >
          {problems.map((problem) => (
            <li key={problem}>{problem}</li>
          ))}
        </ul>
      ) : null}
      <ErrorText error={error} />

      {!readOnly ? (
        <div className="flex gap-2">
          <Button type="submit" variant="primary" disabled={submitting}>
            {submitting ? "Saving…" : initial ? "Save changes" : "Create device"}
          </Button>
          {onDelete ? (
            <Button variant="danger" onClick={onDelete} className="ml-auto">
              Delete device
            </Button>
          ) : null}
        </div>
      ) : null}
    </form>
  );
}
