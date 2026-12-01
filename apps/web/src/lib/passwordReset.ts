/** The `?password-reset=<token>` link from the "Forgot password?" e-mail. */
export function readPasswordResetToken(): string | null {
  if (typeof window === "undefined") return null;
  const token = new URLSearchParams(window.location.search).get("password-reset");
  return token !== null && token.length >= 20 ? token : null;
}

export function clearPasswordResetToken(): void {
  const url = new URL(window.location.href);
  url.searchParams.delete("password-reset");
  window.history.replaceState(null, "", url.pathname + url.search + url.hash);
}
