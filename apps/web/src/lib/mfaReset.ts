/** The `?mfa-reset=<token>` link from the "Lost authenticator?" e-mail. */
export function readMfaResetToken(): string | null {
  if (typeof window === "undefined") return null;
  const token = new URLSearchParams(window.location.search).get("mfa-reset");
  return token !== null && token.length >= 20 ? token : null;
}

export function clearMfaResetToken(): void {
  const url = new URL(window.location.href);
  url.searchParams.delete("mfa-reset");
  window.history.replaceState(null, "", url.pathname + url.search + url.hash);
}
