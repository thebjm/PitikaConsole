import { useEffect, useState } from "react";
import {
  COPYRIGHT_NOTICE,
  PRODUCT_CONTACT,
  PRODUCT_WEBSITE,
  PRODUCT_LICENCE,
  PRODUCT_NAME,
  contactHref,
} from "@pitikaconsole/shared";
import { DEFAULT_LOGO, useBranding } from "../lib/branding";
import { useAboutStore } from "../stores/about";
import { Button, Dialog } from "./ui";

/** Help → About: product logo, version, copyright, contact, licence and third-party notices. */
export function AboutDialog() {
  const open = useAboutStore((s) => s.open);
  const hide = useAboutStore((s) => s.hide);
  const branding = useBranding();
  const [notices, setNotices] = useState<string | null>(null);
  const [showNotices, setShowNotices] = useState(false);
  const [noticeError, setNoticeError] = useState(false);
  const href = contactHref(PRODUCT_CONTACT);
  const websiteHref = PRODUCT_WEBSITE.startsWith("https://") ? contactHref(PRODUCT_WEBSITE) : null;

  useEffect(() => {
    if (!showNotices || notices !== null) return;
    let cancelled = false;
    // Bundled at build time from the repository's THIRD_PARTY_NOTICES.md; loaded only when asked.
    import("../../../../THIRD_PARTY_NOTICES.md?raw")
      .then((module) => {
        if (!cancelled) setNotices(module.default);
      })
      .catch(() => {
        if (!cancelled) setNoticeError(true);
      });
    return () => {
      cancelled = true;
    };
  }, [showNotices, notices]);

  return (
    <Dialog open={open} title={`About ${PRODUCT_NAME}`} onClose={hide}>
      <div className="space-y-3 text-sm" data-testid="about-dialog">
        <div className="overflow-hidden rounded-lg bg-[#060d1f]">
          <img
            src={DEFAULT_LOGO}
            alt={PRODUCT_NAME}
            width={720}
            height={480}
            className="mx-auto block h-auto w-full max-w-[16rem]"
          />
        </div>
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
          <dt className="text-slate-500">Product</dt>
          <dd>{PRODUCT_NAME}</dd>
          <dt className="text-slate-500">Version</dt>
          <dd>{branding.version === "" ? "unknown" : branding.version}</dd>
          {branding.organizationName !== null ? (
            <>
              <dt className="text-slate-500">Organisation</dt>
              <dd>{branding.organizationName}</dd>
            </>
          ) : null}
          <dt className="text-slate-500">Copyright</dt>
          <dd>{COPYRIGHT_NOTICE}</dd>
          <dt className="text-slate-500">Licence</dt>
          <dd>{PRODUCT_LICENCE ?? "All rights reserved."}</dd>
          {href !== null ? (
            <>
              <dt className="text-slate-500">Contact</dt>
              <dd>
                <a
                  href={href}
                  className="text-sky-600 hover:underline dark:text-sky-400"
                  {...(href.startsWith("https:") ? { target: "_blank", rel: "noreferrer" } : {})}
                >
                  {PRODUCT_CONTACT}
                </a>
              </dd>
            </>
          ) : null}
          {websiteHref !== null ? (
            <>
              <dt className="text-slate-500">Website</dt>
              <dd>
                <a
                  href={websiteHref}
                  target="_blank"
                  rel="noreferrer"
                  className="text-sky-600 hover:underline dark:text-sky-400"
                >
                  {PRODUCT_WEBSITE.replace(/^https:\/\//, "")}
                </a>
              </dd>
            </>
          ) : null}
        </dl>
        <p className="text-xs text-slate-500 dark:text-slate-400">
          {PRODUCT_NAME} includes third-party software that stays under its own licences (Apache
          License 2.0 and GPL notices below). An organisation logo set in Settings does not change
          this notice.
        </p>
        <div>
          <Button
            onClick={() => {
              setShowNotices((v) => !v);
            }}
            aria-expanded={showNotices}
          >
            {showNotices ? "Hide third-party notices" : "Third-party notices"}
          </Button>
          {showNotices ? (
            noticeError ? (
              <p role="alert" className="mt-2 text-xs text-rose-600">
                Could not load the notices. They are also in THIRD_PARTY_NOTICES.md and, in the
                Docker image, in /licenses.
              </p>
            ) : (
              <pre
                data-testid="third-party-notices"
                className="mt-2 max-h-64 overflow-auto rounded-md border border-slate-200 bg-slate-50 p-2 text-[11px] whitespace-pre-wrap dark:border-slate-700 dark:bg-slate-950"
              >
                {notices ?? "Loading…"}
              </pre>
            )
          ) : null}
        </div>
        <div className="flex justify-end">
          <Button variant="primary" onClick={hide}>
            Close
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
