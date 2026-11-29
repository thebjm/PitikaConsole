import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  BRANDING_LOGO_MAX_PIXELS,
  BrandingLogoTypeSchema,
  COPYRIGHT_NOTICE,
  ORGANIZATION_NAME_MAX,
  logoProblem,
} from "@pitikaconsole/shared";
import type { Branding, BrandingLogoType } from "@pitikaconsole/shared";
import { Button, ErrorText, TextField } from "../../components/ui";
import { apiClient, queryKeys } from "../../lib/api";
import { DEFAULT_MARK, logoSrc, useBranding } from "../../lib/branding";
import { useSession } from "../../lib/session";

const SECTION = "rounded-lg border border-slate-200 p-4 dark:border-slate-800";
const HINT = "mt-1 text-xs text-slate-500 dark:text-slate-400";

interface PendingLogo {
  name: string;
  type: BrandingLogoType;
  base64: string;
  previewUrl: string;
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

/**
 * Settings → Organisation branding. Everyone in Settings (admins) sees it; only the superuser
 * (organisation head) can change it, which the server enforces too. The copyright footer is not
 * part of it: that notice is fixed.
 */
export function BrandingSection() {
  const session = useSession();
  const isSuperuser = session.user.isSuperuser === true;
  const branding = useBranding();
  const queryClient = useQueryClient();
  const [name, setName] = useState<string | null>(null);
  const [pending, setPending] = useState<PendingLogo | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const done = (data: Branding) => {
    queryClient.setQueryData(queryKeys.branding, data);
  };
  const saveName = useMutation({
    mutationFn: (organizationName: string) => apiClient.updateBranding({ organizationName }),
    onSuccess: (data) => {
      done(data);
      setName(null);
    },
  });
  const upload = useMutation({
    mutationFn: (logo: PendingLogo) =>
      apiClient.updateBranding({ logo: { contentType: logo.type, dataBase64: logo.base64 } }),
    onSuccess: (data) => {
      done(data);
      setPending(null);
    },
  });
  const reset = useMutation({
    mutationFn: () => apiClient.resetBranding(),
    onSuccess: (data) => {
      done(data);
      setName(null);
      setPending(null);
    },
  });
  const busy = saveName.isPending || upload.isPending || reset.isPending;
  const current = logoSrc(branding);
  const nameValue = name ?? branding.organizationName ?? "";

  const pick = (file: File | undefined) => {
    setFileError(null);
    setPending(null);
    if (!file) return;
    void file.arrayBuffer().then((buffer) => {
      const bytes = new Uint8Array(buffer);
      const declared = BrandingLogoTypeSchema.safeParse(file.type);
      const problem = logoProblem(bytes, declared.success ? declared.data : undefined);
      if (problem !== null || !declared.success) {
        setFileError(problem ?? "Use a PNG, JPEG or WebP image (SVG is not accepted)");
        return;
      }
      const base64 = toBase64(bytes);
      setPending({
        name: file.name,
        type: declared.data,
        base64,
        previewUrl: `data:${declared.data};base64,${base64}`,
      });
    });
  };

  return (
    <section className={SECTION} aria-labelledby="settings-branding">
      <h2 id="settings-branding" className="mb-1 text-sm font-semibold">
        Organisation branding
      </h2>
      <p className={HINT}>
        Your organisation&apos;s logo and name replace the PitikaConsole logo in the header, on the
        sign-in screens, on the Welcome tab and as the browser tab icon. The footer notice
        &quot;Powered by PitikaConsole · {COPYRIGHT_NOTICE}&quot; always stays.
      </p>
      {!isSuperuser ? (
        <p
          className="mt-2 text-xs text-amber-700 dark:text-amber-400"
          data-testid="branding-readonly"
        >
          Only the organisation head (superuser) can change the branding.
          {session.superuserExists === false ? " Designate the superuser above first." : ""}
        </p>
      ) : null}
      <div className="mt-3 flex items-center gap-3">
        <div className="flex h-16 w-32 items-center justify-center rounded-md border border-slate-200 bg-white p-1 dark:border-slate-700 dark:bg-slate-950">
          <img
            src={pending?.previewUrl ?? current ?? DEFAULT_MARK}
            alt={
              pending ? "New logo preview" : current ? "Current logo" : "Default PitikaConsole logo"
            }
            className="max-h-full max-w-full object-contain"
          />
        </div>
        <div className="text-xs text-slate-500 dark:text-slate-400">
          {pending
            ? `New: ${pending.name} (not saved yet)`
            : current
              ? `Organisation logo${branding.logoWidth !== null ? `, ${String(branding.logoWidth)} × ${String(branding.logoHeight ?? 0)} px` : ""}`
              : "Default PitikaConsole logo"}
        </div>
      </div>
      {isSuperuser ? (
        <div className="mt-3 space-y-3">
          <div>
            <label className="mb-1 block text-xs font-medium text-slate-600 dark:text-slate-300">
              Logo file
              <input
                type="file"
                accept="image/png,image/jpeg,image/webp"
                disabled={busy}
                className="mt-1 block w-full text-sm"
                onChange={(event) => {
                  pick(event.target.files?.[0]);
                  event.target.value = "";
                }}
              />
            </label>
            <p className={HINT}>
              PNG, JPEG or WebP, at most 1 MB and {String(BRANDING_LOGO_MAX_PIXELS)} ×{" "}
              {String(BRANDING_LOGO_MAX_PIXELS)} px. SVG is not accepted (it can carry scripts). A
              wide logo with a transparent background works best; it is shown up to 32 px high in
              the header.
            </p>
            {fileError !== null ? (
              <p role="alert" className="mt-1 text-sm text-rose-600 dark:text-rose-400">
                {fileError}
              </p>
            ) : null}
            {pending ? (
              <div className="mt-2 flex gap-2">
                <Button
                  variant="primary"
                  disabled={busy}
                  onClick={() => {
                    upload.mutate(pending);
                  }}
                >
                  Use this logo
                </Button>
                <Button
                  disabled={busy}
                  onClick={() => {
                    setPending(null);
                  }}
                >
                  Cancel
                </Button>
              </div>
            ) : null}
            <ErrorText error={upload.error} />
          </div>
          <div className="flex flex-wrap items-end gap-2">
            <TextField
              label="Organisation name (empty = PitikaConsole)"
              value={nameValue}
              maxLength={ORGANIZATION_NAME_MAX}
              disabled={busy}
              onChange={(event) => {
                setName(event.target.value);
              }}
              className="min-w-0 flex-1"
            />
            <Button
              variant="primary"
              disabled={busy || name === null || name.trim() === (branding.organizationName ?? "")}
              onClick={() => {
                saveName.mutate(nameValue.trim());
              }}
            >
              Save name
            </Button>
          </div>
          <ErrorText error={saveName.error} />
          <div>
            <Button
              disabled={busy || (branding.logoUrl === null && branding.organizationName === null)}
              onClick={() => {
                if (
                  window.confirm(
                    "Remove the organisation logo and name and go back to the PitikaConsole defaults?",
                  )
                ) {
                  reset.mutate();
                }
              }}
            >
              Reset to default
            </Button>
            <ErrorText error={reset.error} />
          </div>
        </div>
      ) : branding.organizationName !== null ? (
        <p className="mt-2 text-sm">Organisation: {branding.organizationName}</p>
      ) : null}
    </section>
  );
}
