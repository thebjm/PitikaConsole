import { AsyncLocalStorage } from "node:async_hooks";

// Which browser session's unlocked vault key may be used by the code running right now.
//
// Since per-user master passwords, the vault is unlocked per browser session, not server-wide.
// Rather than threading a session id through every manager and helper that reads a saved
// credential, entry points run their work inside a scope:
//
//  - every HTTP route handler runs in the scope of the request's session (app.ts, onRoute);
//  - long-lived tunnels (SSH, remote desktop, web tabs, service log streams) enter the scope of
//    the session that opened them before they read a secret;
//  - background jobs that are not tied to one person (moving finished recordings to SFTP/SMB
//    storage) run in the "background" scope, which may use any currently unlocked key.
//
// Code that runs outside every scope sees a locked vault (fail closed).

export type VaultScope = { kind: "session"; sessionId: string } | { kind: "background" };

const storage = new AsyncLocalStorage<VaultScope>();

/** Run `fn` with the vault key of this browser session (null = no session: locked). */
export function runInVaultSession<T>(sessionId: string | null, fn: () => T): T {
  if (sessionId === null) return storage.exit(fn);
  return storage.run({ kind: "session", sessionId }, fn);
}

/** Run `fn` as a background job: any unlocked session's key may be used. */
export function runInVaultBackground<T>(fn: () => T): T {
  return storage.run({ kind: "background" }, fn);
}

export function currentVaultScope(): VaultScope | undefined {
  return storage.getStore();
}
