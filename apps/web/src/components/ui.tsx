import { useEffect, useId, useRef } from "react";
import { DEFAULT_LOGO, displayName, logoSrc, useBranding } from "../lib/branding";
import type {
  ButtonHTMLAttributes,
  InputHTMLAttributes,
  ReactNode,
  SelectHTMLAttributes,
} from "react";
import { errorMessage } from "../lib/errors";

const BUTTON_STYLES = {
  primary:
    "bg-sky-600 text-white hover:bg-sky-500 disabled:bg-sky-600/50 dark:bg-sky-500 dark:hover:bg-sky-400 dark:text-slate-950",
  secondary:
    "border border-slate-300 bg-white text-slate-800 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100 dark:hover:bg-slate-800",
  danger: "bg-rose-600 text-white hover:bg-rose-500 disabled:bg-rose-600/50",
  ghost: "text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800",
} as const;

export function Button({
  variant = "secondary",
  className = "",
  type = "button",
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: keyof typeof BUTTON_STYLES }) {
  return (
    <button
      type={type}
      className={`inline-flex items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium pointer-coarse:min-h-10 focus-visible:outline-2 focus-visible:outline-sky-500 disabled:cursor-not-allowed ${BUTTON_STYLES[variant]} ${className}`}
      {...props}
    />
  );
}

const INPUT_CLASS =
  "w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-900 placeholder:text-slate-400 focus-visible:outline-2 focus-visible:outline-sky-500 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100";

export function TextField({
  label,
  hint,
  className = "",
  ...props
}: InputHTMLAttributes<HTMLInputElement> & { label: string; hint?: string }) {
  const id = useId();
  return (
    <div className={className}>
      <label
        htmlFor={id}
        className="mb-1 block text-xs font-medium text-slate-600 dark:text-slate-300"
      >
        {label}
      </label>
      <input
        id={id}
        className={INPUT_CLASS}
        aria-describedby={hint ? `${id}-hint` : undefined}
        {...props}
      />
      {hint ? (
        <p id={`${id}-hint`} className="mt-1 text-xs text-slate-500 dark:text-slate-400">
          {hint}
        </p>
      ) : null}
    </div>
  );
}

export function SelectField({
  label,
  children,
  className = "",
  ...props
}: SelectHTMLAttributes<HTMLSelectElement> & { label: string; children: ReactNode }) {
  const id = useId();
  return (
    <div className={className}>
      <label
        htmlFor={id}
        className="mb-1 block text-xs font-medium text-slate-600 dark:text-slate-300"
      >
        {label}
      </label>
      <select id={id} className={INPUT_CLASS} {...props}>
        {children}
      </select>
    </div>
  );
}

export function TextArea({
  label,
  className = "",
  ...props
}: InputHTMLAttributes<HTMLTextAreaElement> & { label: string }) {
  const id = useId();
  return (
    <div className={className}>
      <label
        htmlFor={id}
        className="mb-1 block text-xs font-medium text-slate-600 dark:text-slate-300"
      >
        {label}
      </label>
      <textarea id={id} rows={3} className={INPUT_CLASS} {...props} />
    </div>
  );
}

export function ErrorText({ error }: { error: unknown }) {
  if (error === null || error === undefined) return null;
  return (
    <p role="alert" className="text-sm text-rose-600 dark:text-rose-400">
      {errorMessage(error)}
    </p>
  );
}

/**
 * Logo above the setup, sign-in and 2FA screens: the organisation logo and name when the
 * superuser set them, else the full PitikaConsole design.
 */
function AuthLogo() {
  const branding = useBranding();
  const src = logoSrc(branding);
  if (src === null) {
    return (
      <div className="mb-5 overflow-hidden rounded-lg bg-[#060d1f]">
        <img
          src={DEFAULT_LOGO}
          alt="PitikaConsole"
          width={720}
          height={480}
          className="mx-auto block h-auto w-full max-w-xs"
        />
      </div>
    );
  }
  return (
    <div className="mb-5 flex flex-col items-center gap-2" data-testid="org-logo">
      <img
        src={src}
        alt={displayName(branding)}
        {...(branding.logoWidth !== null && branding.logoHeight !== null
          ? { width: branding.logoWidth, height: branding.logoHeight }
          : {})}
        className="block h-auto max-h-32 w-auto max-w-full object-contain"
      />
      {branding.organizationName !== null ? (
        <p className="text-center text-base font-semibold">{branding.organizationName}</p>
      ) : null}
    </div>
  );
}

/** Centered card used by the setup, login and MFA screens. */
export function AuthCard({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="flex min-h-full items-center justify-center bg-slate-50 p-4 text-slate-900 dark:bg-slate-950 dark:text-slate-100">
      <main className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-6 shadow-sm dark:border-slate-800 dark:bg-slate-900">
        <AuthLogo />
        <h1 className="mb-4 text-lg font-semibold">{title}</h1>
        {children}
      </main>
    </div>
  );
}

/** Modal dialog on the native <dialog> element (focus trap and Escape come for free). */
export function Dialog({
  open,
  title,
  onClose,
  children,
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      if (typeof dialog.showModal === "function") dialog.showModal();
      else dialog.setAttribute("open", "");
    } else if (!open && dialog.open) {
      if (typeof dialog.close === "function") dialog.close();
      else dialog.removeAttribute("open");
    }
  }, [open]);
  return (
    <dialog
      ref={ref}
      aria-label={title}
      onClose={onClose}
      onCancel={onClose}
      className="m-auto w-[calc(100vw-2rem)] max-w-sm rounded-xl border border-slate-200 bg-white p-5 text-slate-900 backdrop:bg-slate-950/50 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-100"
    >
      <h2 className="mb-3 text-base font-semibold">{title}</h2>
      {open ? children : null}
    </dialog>
  );
}

/**
 * A themed "Choose file…" button in place of the browser's bare file input, which renders
 * as unstyled text ("Choose File No file chosen") and is hard to see in dark mode. The real
 * input stays in the page (hidden) so `aria-label` lookups and uploads keep working; the
 * button is the keyboard and screen-reader entry point.
 */
export function FilePicker({
  label,
  inputLabel,
  buttonLabel = "Choose file…",
  accept,
  multiple = false,
  disabled = false,
  selected,
  onFiles,
  className = "",
  testId,
}: {
  /** Visible caption above the button (optional). */
  label?: string;
  /** Accessible name of the hidden input and the button's description. */
  inputLabel: string;
  buttonLabel?: string;
  accept?: string | undefined;
  multiple?: boolean;
  disabled?: boolean;
  /** Text shown next to the button; null/undefined shows "No file chosen". */
  selected?: string | null | undefined;
  onFiles: (files: File[]) => void;
  className?: string;
  testId?: string;
}) {
  const input = useRef<HTMLInputElement>(null);
  const statusId = useId();
  return (
    <div className={className}>
      {label ? (
        <span className="mb-1 block text-xs font-medium text-slate-600 dark:text-slate-300">
          {label}
        </span>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          disabled={disabled}
          aria-describedby={statusId}
          aria-label={`${buttonLabel.replace(/…$/, "")}: ${inputLabel}`}
          onClick={() => input.current?.click()}
        >
          {buttonLabel}
        </Button>
        <span
          id={statusId}
          className="min-w-0 break-all text-sm text-slate-600 dark:text-slate-300"
          data-testid={testId ? `${testId}-selected` : undefined}
        >
          {selected ?? "No file chosen"}
        </span>
      </div>
      <input
        ref={input}
        type="file"
        hidden
        tabIndex={-1}
        accept={accept}
        multiple={multiple}
        disabled={disabled}
        aria-label={inputLabel}
        data-testid={testId}
        onChange={(event) => {
          const files = Array.from(event.target.files ?? []);
          // Reset so picking the same file again still fires a change.
          event.target.value = "";
          if (files.length > 0) onFiles(files);
        }}
      />
    </div>
  );
}
