/** Shown on a session tab while the server records it, so the user always knows. */
export function RecBadge({ className = "" }: { className?: string }) {
  return (
    <span
      role="status"
      title="This session is being recorded (screen / terminal output only, never keystrokes)"
      className={`inline-flex items-center gap-1 rounded bg-rose-600 px-1.5 py-0.5 text-[11px] font-bold tracking-wide text-white ${className}`}
    >
      <span aria-hidden="true" className="h-1.5 w-1.5 animate-pulse rounded-full bg-white" />
      REC
    </span>
  );
}
