/**
 * The shared credentials a connection points at: its own (Shared password sign-in) and an inline
 * jump host's. People without shared vault access may not attach, change or remove these.
 */
export function sharedCredentialRefs(connection: {
  credentialId: string | null;
  options: Record<string, unknown>;
}): string {
  const jump = connection.options.jumpHost;
  const raw =
    typeof jump === "object" && jump !== null && "credentialId" in jump
      ? (jump as { credentialId?: unknown }).credentialId
      : undefined;
  const jumpCredential = typeof raw === "string" ? raw : "";
  return `${connection.credentialId ?? ""}|${jumpCredential}`;
}
/** What sharedCredentialRefs returns for a connection with no shared credential. */
export const NO_SHARED_REFS = "|";
