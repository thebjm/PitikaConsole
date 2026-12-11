import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { LDAP_PRESETS, VAULT_IDLE_MAX_MINUTES } from "@pitikaconsole/shared";
import type {
  LdapConfig,
  LdapGroupMapping,
  LdapSettingsResponse,
  LdapTestResult,
  Role,
  TlsCertificateInfo,
} from "@pitikaconsole/shared";
import {
  Button,
  ErrorText,
  FilePicker,
  SelectField,
  TextArea,
  TextField,
} from "../../components/ui";
import { apiClient, queryKeys } from "../../lib/api";
import {
  MailSection,
  PasswordPolicySection,
  SharedMasterPasswordSection,
  SuperuserSection,
} from "./AccountSettings";
import { BrandingSection } from "./BrandingSection";
import { MfaPolicySection } from "./MfaPolicySection";
import { RecoveryKeySection } from "./RecoveryKeySection";
import { EngineSection } from "../pitikaengine/EngineSection";

const SECTION = "rounded-lg border border-slate-200 p-4 dark:border-slate-800";
const HINT = "mt-1 text-xs text-slate-500 dark:text-slate-400";

/** Choices for the vault auto-lock timeout; any whole number of minutes also works. */
const VAULT_TIMEOUT_CHOICES: { minutes: number; label: string }[] = [
  { minutes: 1, label: "1 minute" },
  { minutes: 5, label: "5 minutes" },
  { minutes: 15, label: "15 minutes" },
  { minutes: 30, label: "30 minutes" },
  { minutes: 60, label: "1 hour" },
  { minutes: 240, label: "4 hours" },
  { minutes: 480, label: "8 hours" },
  { minutes: 1440, label: "24 hours" },
  { minutes: 0, label: "Never auto-lock" },
];

function minutesLabel(minutes: number): string {
  if (minutes === 0) return "never";
  if (minutes % 60 === 0) return `${String(minutes / 60)} h`;
  return `${String(minutes)} min`;
}

/** Settings → Security: vault auto-lock timeout (admins). Applies at once on the server. */
export function VaultTimeoutSection() {
  const queryClient = useQueryClient();
  const settings = useQuery({
    queryKey: queryKeys.settings,
    queryFn: ({ signal }) => apiClient.getSettings(signal),
  });
  const [custom, setCustom] = useState("");
  const save = useMutation({
    mutationFn: (vaultIdleMinutes: number | null) =>
      apiClient.updateSettings({ security: { vaultIdleMinutes } }),
    onSuccess: (data) => {
      queryClient.setQueryData(queryKeys.settings, data);
      void queryClient.invalidateQueries({ queryKey: queryKeys.vault });
    },
  });
  const data = settings.data;
  const stored = data?.settings.security.vaultIdleMinutes ?? null;
  const selectValue =
    stored === null
      ? "default"
      : VAULT_TIMEOUT_CHOICES.some((c) => c.minutes === stored)
        ? String(stored)
        : "custom";
  return (
    <section className={SECTION} aria-labelledby="settings-vault-timeout">
      <h2 id="settings-vault-timeout" className="mb-3 text-sm font-semibold">
        Vault auto-lock
      </h2>
      {data === undefined ? (
        <ErrorText error={settings.error} />
      ) : (
        <>
          <SelectField
            label="Lock the vault after this long without use"
            value={selectValue}
            disabled={save.isPending}
            onChange={(event) => {
              const value = event.target.value;
              if (value === "custom") {
                setCustom(String(stored ?? data.security.vaultIdleMinutes));
                return;
              }
              save.mutate(value === "default" ? null : Number(value));
            }}
          >
            <option value="default">
              Server default ({minutesLabel(data.security.defaultVaultIdleMinutes)}, from
              PITIKA_VAULT_IDLE_MINUTES)
            </option>
            {VAULT_TIMEOUT_CHOICES.map((choice) => (
              <option key={choice.minutes} value={String(choice.minutes)}>
                {choice.label}
              </option>
            ))}
            <option value="custom">Other…</option>
          </SelectField>
          {selectValue === "custom" || custom !== "" ? (
            <div className="mt-2 flex items-end gap-2">
              <TextField
                label="Minutes (0 = never)"
                type="number"
                min={0}
                max={VAULT_IDLE_MAX_MINUTES}
                value={custom === "" ? String(stored ?? "") : custom}
                onChange={(event) => {
                  setCustom(event.target.value);
                }}
              />
              <Button
                variant="primary"
                disabled={save.isPending}
                onClick={() => {
                  const minutes = Number(custom);
                  if (Number.isInteger(minutes)) {
                    save.mutate(minutes);
                    setCustom("");
                  }
                }}
              >
                Save
              </Button>
            </div>
          ) : null}
          <p className={HINT}>
            In force now: {minutesLabel(data.security.vaultIdleMinutes)}. Applies to each
            person&apos;s browser session separately, at once and without a restart. A locked
            session cannot use saved passwords until that person unlocks it with their own master
            password. &quot;Never&quot; keeps their key in memory until they sign out, lock it or
            the server stops.
          </p>
          <ErrorText error={save.error} />
        </>
      )}
    </section>
  );
}

// ───────────────────────────── AD / LDAP ─────────────────────────────

const ldapKey = ["settings-ldap"] as const;
const tlsKey = ["settings-tls"] as const;

function TestResult({ result }: { result: LdapTestResult | undefined }) {
  if (result === undefined) return null;
  return (
    <div
      role="status"
      className={`mt-2 rounded-md border p-2 text-xs ${
        result.ok
          ? "border-emerald-300 text-emerald-800 dark:border-emerald-800 dark:text-emerald-300"
          : "border-rose-300 text-rose-800 dark:border-rose-800 dark:text-rose-300"
      }`}
    >
      <p className="font-medium">{result.message}</p>
      <ul className="mt-1 space-y-0.5">
        {result.steps.map((step, i) => (
          <li key={`${step.step}-${String(i)}`}>
            {step.ok ? "OK" : "Failed"} · {step.step}
            {step.ok ? "" : `: ${step.message}`} ({step.ms} ms)
          </li>
        ))}
      </ul>
      {result.user ? (
        <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-3">
          <dt>DN</dt>
          <dd className="break-all">{result.user.dn}</dd>
          <dt>Username</dt>
          <dd>{result.user.username}</dd>
          <dt>Role</dt>
          <dd>
            {result.user.role ?? "denied"}
            {result.user.matchedGroup ? ` (via ${result.user.matchedGroup})` : ""}
          </dd>
          <dt>Groups</dt>
          <dd className="break-all">{result.user.groups.join("; ") || "none listed"}</dd>
        </dl>
      ) : null}
    </div>
  );
}

/** User menu → Directory (AD / LDAP) (admins). The bind password is write-only. */
export function LdapSection() {
  const query = useQuery({
    queryKey: ldapKey,
    queryFn: ({ signal }) => apiClient.getLdapSettings(signal),
  });
  return (
    <section className={SECTION} aria-labelledby="settings-ldap">
      <h2 id="settings-ldap" className="mb-1 text-sm font-semibold">
        AD / LDAP sign-in
      </h2>
      <p className="mb-3 text-xs text-slate-500 dark:text-slate-400">
        People sign in with their directory username and password; their account is created on the
        first sign-in and the role follows their groups at every sign-in. Local accounts always keep
        working, so the local admin can still sign in if the directory is down. Two-factor rules are
        the same as for local accounts.
      </p>
      {query.data === undefined ? (
        <ErrorText error={query.error} />
      ) : (
        <LdapForm saved={query.data} />
      )}
    </section>
  );
}

function LdapForm({ saved }: { saved: LdapSettingsResponse }) {
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState<LdapConfig>(saved.config);
  const [caFile, setCaFile] = useState<string | null>(null);
  const [bindPassword, setBindPassword] = useState("");
  const [testUser, setTestUser] = useState({ username: "", password: "" });
  const set = (patch: Partial<LdapConfig>) => {
    setDraft((d) => ({ ...d, ...patch }));
  };
  const save = useMutation({
    mutationFn: () =>
      apiClient.updateLdapSettings({
        config: draft,
        ...(bindPassword === "" ? {} : { bindPassword }),
      }),
    onSuccess: (data) => {
      queryClient.setQueryData(ldapKey, data);
      setBindPassword("");
    },
  });
  const clearPassword = useMutation({
    mutationFn: () => apiClient.updateLdapSettings({ bindPassword: null }),
    onSuccess: (data) => queryClient.setQueryData(ldapKey, data),
  });
  const unsaved = { config: draft, ...(bindPassword === "" ? {} : { bindPassword }) };
  const test = useMutation({ mutationFn: () => apiClient.testLdap(unsaved) });
  const userTest = useMutation({
    mutationFn: () => apiClient.testLdapUser({ ...unsaved, ...testUser }),
  });
  const mappings = draft.groupMappings;
  const setMapping = (index: number, patch: Partial<LdapGroupMapping>) => {
    set({ groupMappings: mappings.map((m, i) => (i === index ? { ...m, ...patch } : m)) });
  };
  const insecure = draft.url.startsWith("ldap://") && !draft.startTls;

  return (
    <div className="space-y-3">
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={draft.enabled}
          onChange={(event) => {
            set({ enabled: event.target.checked });
          }}
        />
        Allow AD / LDAP sign-in
      </label>
      <div className="grid gap-3 sm:grid-cols-2">
        <SelectField
          label="Directory type"
          value={draft.preset}
          onChange={(event) => {
            const preset = event.target.value as LdapConfig["preset"];
            set(preset === "custom" ? { preset } : { preset, ...LDAP_PRESETS[preset] });
          }}
        >
          <option value="ad">Active Directory</option>
          <option value="openldap">OpenLDAP / other LDAP</option>
          <option value="custom">Custom</option>
        </SelectField>
        <TextField
          label="Server URL"
          placeholder="ldaps://dc1.corp.local:636"
          value={draft.url}
          onChange={(event) => {
            set({ url: event.target.value });
          }}
        />
      </div>
      <div className="flex flex-wrap gap-4 text-sm">
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={draft.startTls}
            disabled={draft.url.startsWith("ldaps://")}
            onChange={(event) => {
              set({ startTls: event.target.checked });
            }}
          />
          StartTLS (for ldap://)
        </label>
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={draft.verifyCertificate}
            onChange={(event) => {
              set({ verifyCertificate: event.target.checked });
            }}
          />
          Verify the server certificate
        </label>
      </div>
      {insecure ? (
        <p role="alert" className="text-xs text-amber-700 dark:text-amber-400">
          ldap:// without StartTLS sends passwords in clear text. Use ldaps:// or StartTLS.
        </p>
      ) : null}
      <TextArea
        label="CA certificate (PEM, optional: for a private AD CS / LDAP certificate authority)"
        value={draft.caCertificate ?? ""}
        onChange={(event) => {
          set({ caCertificate: event.target.value === "" ? null : event.target.value });
        }}
      />
      <FilePicker
        inputLabel="Load CA certificate file"
        buttonLabel="Load from file…"
        accept=".pem,.crt,.cer"
        selected={caFile}
        onFiles={(files) => {
          const file = files[0];
          if (file)
            void file.text().then((text) => {
              setCaFile(file.name);
              set({ caCertificate: text });
            });
        }}
      />
      <div className="grid gap-3 sm:grid-cols-2">
        <TextField
          label="Bind DN (service account)"
          placeholder="CN=svc-pitika,OU=Service,DC=corp,DC=local"
          value={draft.bindDn}
          onChange={(event) => {
            set({ bindDn: event.target.value });
          }}
        />
        <TextField
          label="Bind password"
          type="password"
          autoComplete="new-password"
          placeholder={saved.bindPasswordSet ? "Saved (type to replace)" : "Not set"}
          value={bindPassword}
          onChange={(event) => {
            setBindPassword(event.target.value);
          }}
          hint="Stored encrypted on the server and never shown again."
        />
        <TextField
          label="User search base"
          placeholder="DC=corp,DC=local"
          value={draft.userBaseDn}
          onChange={(event) => {
            set({ userBaseDn: event.target.value });
          }}
        />
        <TextField
          label="Username attribute"
          value={draft.usernameAttribute}
          onChange={(event) => {
            set({ usernameAttribute: event.target.value, preset: "custom" });
          }}
        />
      </div>
      <TextField
        label="User filter ({username} is replaced, safely escaped)"
        value={draft.userFilter}
        onChange={(event) => {
          set({ userFilter: event.target.value, preset: "custom" });
        }}
      />
      <div className="grid gap-3 sm:grid-cols-2">
        <TextField
          label="Group attribute"
          value={draft.groupAttribute}
          onChange={(event) => {
            set({ groupAttribute: event.target.value, preset: "custom" });
          }}
        />
        <label className="flex items-center gap-2 self-end text-sm">
          <input
            type="checkbox"
            checked={draft.nestedGroups}
            onChange={(event) => {
              set({ nestedGroups: event.target.checked });
            }}
          />
          Nested groups (Active Directory)
        </label>
      </div>

      <fieldset>
        <legend className="mb-1 text-xs font-medium text-slate-600 dark:text-slate-300">
          Group → role
        </legend>
        <ul className="space-y-2">
          {mappings.map((mapping, index) => (
            <li key={index} className="flex flex-wrap items-end gap-2">
              <TextField
                className="min-w-0 flex-1"
                label="Group DN or name"
                value={mapping.group}
                onChange={(event) => {
                  setMapping(index, { group: event.target.value });
                }}
              />
              <SelectField
                label="Role"
                value={mapping.role}
                onChange={(event) => {
                  setMapping(index, { role: event.target.value as Role });
                }}
              >
                <option value="admin">admin</option>
                <option value="operator">operator</option>
                <option value="viewer">viewer</option>
              </SelectField>
              <Button
                variant="ghost"
                aria-label={`Remove mapping ${String(index + 1)}`}
                onClick={() => {
                  set({ groupMappings: mappings.filter((_, i) => i !== index) });
                }}
              >
                Remove
              </Button>
            </li>
          ))}
        </ul>
        <Button
          className="mt-2"
          onClick={() => {
            set({ groupMappings: [...mappings, { group: "", role: "viewer" }] });
          }}
        >
          Add mapping
        </Button>
      </fieldset>
      <div className="grid gap-3 sm:grid-cols-2">
        <SelectField
          label="When several groups match"
          value={draft.matchMode}
          onChange={(event) => {
            set({ matchMode: event.target.value as LdapConfig["matchMode"] });
          }}
        >
          <option value="highest">Highest role wins</option>
          <option value="first">First mapping in the list wins</option>
        </SelectField>
        <SelectField
          label="When no group matches"
          value={draft.noMatchRole}
          onChange={(event) => {
            set({ noMatchRole: event.target.value as LdapConfig["noMatchRole"] });
          }}
        >
          <option value="deny">Refuse sign-in</option>
          <option value="viewer">Sign in as viewer</option>
          <option value="operator">Sign in as operator</option>
        </SelectField>
      </div>

      <div className="flex flex-wrap gap-2">
        <Button
          variant="primary"
          disabled={save.isPending}
          onClick={() => {
            save.mutate();
          }}
        >
          Save
        </Button>
        <Button
          disabled={test.isPending}
          onClick={() => {
            test.mutate();
          }}
        >
          {test.isPending ? "Testing…" : "Test connection"}
        </Button>
        {saved.bindPasswordSet ? (
          <Button
            variant="ghost"
            onClick={() => {
              clearPassword.mutate();
            }}
          >
            Remove saved bind password
          </Button>
        ) : null}
      </div>
      <ErrorText error={save.error ?? test.error ?? clearPassword.error} />
      <TestResult result={test.data} />

      <fieldset className="rounded-md border border-slate-200 p-3 dark:border-slate-800">
        <legend className="px-1 text-xs font-medium text-slate-600 dark:text-slate-300">
          Test user login (nothing is created)
        </legend>
        <div className="grid gap-2 sm:grid-cols-2">
          <TextField
            label="Username"
            autoComplete="off"
            value={testUser.username}
            onChange={(event) => {
              setTestUser((u) => ({ ...u, username: event.target.value }));
            }}
          />
          <TextField
            label="Password"
            type="password"
            autoComplete="off"
            value={testUser.password}
            onChange={(event) => {
              setTestUser((u) => ({ ...u, password: event.target.value }));
            }}
          />
        </div>
        <Button
          className="mt-2"
          disabled={userTest.isPending || testUser.username === "" || testUser.password === ""}
          onClick={() => {
            userTest.mutate();
          }}
        >
          {userTest.isPending ? "Testing…" : "Test user login"}
        </Button>
        <ErrorText error={userTest.error} />
        <TestResult result={userTest.data} />
      </fieldset>
    </div>
  );
}

// ───────────────────────────── HTTPS certificate ─────────────────────────────

function CertificateDetails({ info }: { info: TlsCertificateInfo }) {
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-0.5 text-xs">
      <dt className="text-slate-500">Source</dt>
      <dd>{info.source === "self-signed" ? "Self-signed (made by PitikaConsole)" : "Uploaded"}</dd>
      <dt className="text-slate-500">Subject</dt>
      <dd className="break-all">{info.subject}</dd>
      <dt className="text-slate-500">Issuer</dt>
      <dd className="break-all">{info.issuer}</dd>
      <dt className="text-slate-500">Names (SAN)</dt>
      <dd className="break-all">{info.sans.join(", ") || "none"}</dd>
      <dt className="text-slate-500">Valid until</dt>
      <dd className={info.daysLeft < 30 ? "text-amber-700 dark:text-amber-400" : ""}>
        {new Date(info.validTo).toLocaleString()} (
        {info.expired ? "expired" : `${String(info.daysLeft)} days left`})
      </dd>
      <dt className="text-slate-500">Key</dt>
      <dd>
        {info.keyType}, chain of {info.chainLength}
      </dd>
      <dt className="text-slate-500">SHA-256</dt>
      <dd className="break-all font-mono">{info.fingerprintSha256}</dd>
    </dl>
  );
}

function readBase64(file: File): Promise<string> {
  return file.arrayBuffer().then((buffer) => {
    let binary = "";
    const bytes = new Uint8Array(buffer);
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return btoa(binary);
  });
}

/** User menu → HTTPS certificate (admins). Changes reach new connections without a restart. */
export function CertificateSection() {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: tlsKey,
    queryFn: ({ signal }) => apiClient.getTlsStatus(signal),
  });
  const [kind, setKind] = useState<"pem" | "pfx">("pem");
  const [pem, setPem] = useState({ certificate: "", privateKey: "", chain: "", passphrase: "" });
  const [pfx, setPfx] = useState<{ name: string; base64: string } | null>(null);
  const [loaded, setLoaded] = useState<
    Partial<Record<"certificate" | "privateKey" | "chain", string>>
  >({});
  const [pfxPassword, setPfxPassword] = useState("");
  const upload = useMutation({
    mutationFn: () =>
      kind === "pem"
        ? apiClient.uploadCertificate({
            kind: "pem",
            certificate: pem.certificate,
            privateKey: pem.privateKey,
            ...(pem.chain === "" ? {} : { chain: pem.chain }),
            ...(pem.passphrase === "" ? {} : { passphrase: pem.passphrase }),
          })
        : apiClient.uploadCertificate({
            kind: "pfx",
            pfxBase64: pfx?.base64 ?? "",
            passphrase: pfxPassword,
          }),
    onSuccess: (data) => {
      queryClient.setQueryData(tlsKey, data);
      setPem({ certificate: "", privateKey: "", chain: "", passphrase: "" });
      setPfx(null);
      setPfxPassword("");
      setLoaded({});
    },
  });
  const selfSigned = useMutation({
    mutationFn: () => apiClient.useSelfSignedCertificate(),
    onSuccess: (data) => queryClient.setQueryData(tlsKey, data),
  });
  const status = query.data;
  const loadInto = (field: "certificate" | "privateKey" | "chain") => (file: File | undefined) => {
    if (file)
      void file.text().then((text) => {
        setPem((p) => ({ ...p, [field]: text }));
        setLoaded((l) => ({ ...l, [field]: file.name }));
      });
  };

  return (
    <section className={SECTION} aria-labelledby="settings-tls">
      <h2 id="settings-tls" className="mb-1 text-sm font-semibold">
        HTTPS certificate
      </h2>
      {status === undefined ? (
        <ErrorText error={query.error} />
      ) : (
        <div className="space-y-3">
          {!status.enabled ? (
            <p className="text-xs text-amber-700 dark:text-amber-400">
              This server does not serve HTTPS itself (PITIKA_TLS is off, e.g. dev mode or behind a
              proxy). A certificate saved here is used once PITIKA_TLS=on.
            </p>
          ) : null}
          {status.certificate ? (
            <CertificateDetails info={status.certificate} />
          ) : (
            <p className="text-xs text-slate-500">No certificate yet.</p>
          )}
          <div className="flex flex-wrap gap-2">
            {status.certificate ? (
              <a
                className="inline-flex items-center rounded-md border border-slate-300 px-3 py-1.5 text-sm dark:border-slate-700"
                href={apiClient.tlsCertificateDownloadUrl()}
                download="pitikaconsole.crt"
              >
                Download current certificate
              </a>
            ) : null}
            <Button
              disabled={selfSigned.isPending}
              onClick={() => {
                if (
                  window.confirm(
                    "Replace the current certificate with a new self-signed one? Devices that trusted the old one must trust the new one.",
                  )
                ) {
                  selfSigned.mutate();
                }
              }}
            >
              Use a new self-signed certificate
            </Button>
          </div>
          <p className={HINT}>
            To stop the browser warning with the self-signed certificate, download it and install it
            as a trusted root (Windows: double-click → Install → Local Machine → Trusted Root
            Certification Authorities; Android: Settings → Security → Install a certificate → CA
            certificate). Names covered: localhost, 127.0.0.1 and PITIKA_TLS_SAN (
            {status.configuredSans.join(", ") || "none set"}).
          </p>

          <fieldset className="rounded-md border border-slate-200 p-3 dark:border-slate-800">
            <legend className="px-1 text-xs font-medium text-slate-600 dark:text-slate-300">
              Upload your own certificate
            </legend>
            <div className="mb-2 flex gap-4 text-sm">
              <label className="flex items-center gap-2">
                <input
                  type="radio"
                  name="cert-kind"
                  checked={kind === "pem"}
                  onChange={() => {
                    setKind("pem");
                  }}
                />
                PEM (certificate + key)
              </label>
              <label className="flex items-center gap-2">
                <input
                  type="radio"
                  name="cert-kind"
                  checked={kind === "pfx"}
                  onChange={() => {
                    setKind("pfx");
                  }}
                />
                .pfx / .p12
              </label>
            </div>
            {kind === "pem" ? (
              <div className="space-y-2">
                <TextArea
                  label="Certificate (PEM, may include the intermediate chain)"
                  value={pem.certificate}
                  onChange={(event) => {
                    setPem((p) => ({ ...p, certificate: event.target.value }));
                  }}
                />
                <FilePicker
                  inputLabel="Load certificate file"
                  buttonLabel="Load from file…"
                  accept=".pem,.crt,.cer"
                  selected={loaded.certificate}
                  onFiles={(files) => {
                    loadInto("certificate")(files[0]);
                  }}
                />
                <TextArea
                  label="Private key (PEM)"
                  value={pem.privateKey}
                  onChange={(event) => {
                    setPem((p) => ({ ...p, privateKey: event.target.value }));
                  }}
                />
                <FilePicker
                  inputLabel="Load private key file"
                  buttonLabel="Load from file…"
                  accept=".pem,.key"
                  selected={loaded.privateKey}
                  onFiles={(files) => {
                    loadInto("privateKey")(files[0]);
                  }}
                />
                <TextArea
                  label="Intermediate chain (optional)"
                  value={pem.chain}
                  onChange={(event) => {
                    setPem((p) => ({ ...p, chain: event.target.value }));
                  }}
                />
                <TextField
                  label="Key password (only if the key is encrypted)"
                  type="password"
                  autoComplete="off"
                  value={pem.passphrase}
                  onChange={(event) => {
                    setPem((p) => ({ ...p, passphrase: event.target.value }));
                  }}
                />
              </div>
            ) : (
              <div className="space-y-2">
                <FilePicker
                  label=".pfx / .p12 file"
                  inputLabel="Choose .pfx file"
                  accept=".pfx,.p12"
                  selected={pfx ? pfx.name : undefined}
                  onFiles={(files) => {
                    const file = files[0];
                    if (file) {
                      void readBase64(file).then((base64) => {
                        setPfx({ name: file.name, base64 });
                      });
                    }
                  }}
                />
                <TextField
                  label=".pfx password"
                  type="password"
                  autoComplete="off"
                  value={pfxPassword}
                  onChange={(event) => {
                    setPfxPassword(event.target.value);
                  }}
                />
              </div>
            )}
            <Button
              variant="primary"
              className="mt-2"
              disabled={
                upload.isPending ||
                (kind === "pem" ? pem.certificate === "" || pem.privateKey === "" : pfx === null)
              }
              onClick={() => {
                upload.mutate();
              }}
            >
              {upload.isPending ? "Checking…" : "Check and use this certificate"}
            </Button>
            <p className={HINT}>
              The key must match the certificate. It is stored encrypted on the server and new
              connections use it at once (reload the page to see it); no restart is needed.
            </p>
            <ErrorText error={upload.error ?? selfSigned.error} />
          </fieldset>
        </div>
      )}
    </section>
  );
}

/** The admin-only part of Settings. */
export function ServerSettings() {
  return (
    <>
      <h2 className="pt-2 text-base font-semibold">Server (admins)</h2>
      <SuperuserSection />
      <BrandingSection />
      <SharedMasterPasswordSection />
      <RecoveryKeySection />
      <PasswordPolicySection />
      <MfaPolicySection />
      <VaultTimeoutSection />
      <MailSection />
      <EngineSection />
    </>
  );
}
