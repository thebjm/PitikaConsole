import type {
  AdUsernameFormat,
  ConnectLogin,
  Connection,
  LoginRequiredDetail,
  LoginRequiredReason,
} from "@pitikaconsole/shared";
import { HttpError } from "../lib/errors.js";
import type { PersonalCredentialStore } from "../vault/personal-store.js";
import type { SignInMemory } from "./memory.js";

// Works out which login a connection uses for the person connecting ("Sign in with" on each
// connection) and hands the session managers a credential id for it: the connection's own shared
// credential, or an in-memory one (see memory.ts) for AD / personal / typed-in logins.

export class LoginRequiredError extends HttpError {
  constructor(reason: LoginRequiredReason, username: string | null, personal: boolean) {
    const messages: Record<LoginRequiredReason, string> = {
      ask: "Enter the username and password for this connection.",
      ad_password_missing:
        "Enter your AD password again: the server does not hold it any more (it was restarted, or you signed in another way).",
      ad_not_directory_user:
        "This connection signs in with your AD account, but you did not sign in with AD. Enter an AD username and password.",
      personal_not_chosen:
        "Pick a login from your personal vault for this connection (or type one).",
    };
    const details: LoginRequiredDetail = { reason, username, personal };
    super(409, "login_required", messages[reason], {}, details);
  }
}

export interface SignInActor {
  userId: string;
  sessionId: string;
  username: string;
  source: "local" | "ldap";
  externalDn: string | null;
}

export interface SignInExtra {
  login?: ConnectLogin | undefined;
  personalCredentialId?: string | undefined;
}

/** The DNS domain from the DC= parts of a distinguished name ("DC=corp,DC=local" → corp.local). */
export function domainFromDn(dn: string | null): string | null {
  if (dn === null) return null;
  const parts = [...dn.matchAll(/(?:^|,)\s*DC=([^,]+)/gi)].map((match) => match[1]?.trim() ?? "");
  const labels = parts.filter((label) => label !== "");
  return labels.length === 0 ? null : labels.join(".");
}

/**
 * How the AD username reaches the target. `domain` is the per-connection override, else the
 * user's directory DN decides. RDP gets the down-level domain as its own parameter.
 */
export function formatAdUsername(
  username: string,
  format: AdUsernameFormat | null,
  domain: string | null,
  forRdp: boolean,
): { username: string; domain: string | null } {
  const bare = username.includes("\\") ? (username.split("\\").pop() ?? username) : username;
  switch (format ?? "plain") {
    case "plain":
      return { username, domain: null };
    case "upn": {
      if (bare.includes("@")) return { username: bare, domain: null };
      if (domain === null) return { username: bare, domain: null };
      const dns = domain.includes(".") ? domain : domain.toLowerCase();
      return { username: `${bare}@${dns}`, domain: null };
    }
    case "down_level": {
      const user = bare.split("@")[0] ?? bare;
      const netbios = domain === null ? null : (domain.split(".")[0] ?? domain).toUpperCase();
      if (netbios === null || netbios === "") return { username: user, domain: null };
      return forRdp
        ? { username: user, domain: netbios }
        : { username: `${netbios}\\${user}`, domain: null };
    }
  }
}

/** The bare account name: no DOMAIN\\ prefix, no @domain suffix, lower case. */
export function bareAccount(username: string): string {
  const afterSlash = username.includes("\\") ? (username.split("\\").pop() ?? username) : username;
  return (afterSlash.split("@")[0] ?? afterSlash).trim().toLowerCase();
}

/** Whether a typed AD username names the same account as the signed-in one. */
export function sameAccount(typed: string, signedIn: string): boolean {
  const a = bareAccount(typed);
  return a !== "" && a === bareAccount(signedIn);
}

export class SignInResolver {
  constructor(
    private readonly memory: SignInMemory,
    private readonly personal: PersonalCredentialStore,
  ) {}

  /**
   * The credential id to connect with, or null to use the connection as saved ("shared").
   * Throws LoginRequiredError when something must be typed or picked first, and
   * VaultLockedError when the personal vault has to be unlocked.
   */
  resolve(actor: SignInActor, connection: Connection, extra: SignInExtra = {}): string | null {
    const label = `${connection.protocol.toUpperCase()} sign-in`;
    const forRdp = connection.protocol === "rdp";
    switch (connection.signIn) {
      case "shared":
        return null;
      case "ask": {
        if (extra.login === undefined) throw new LoginRequiredError("ask", null, false);
        return this.typed(actor, extra.login, label, null);
      }
      case "ad": {
        const domain = connection.adDomain ?? domainFromDn(actor.externalDn);
        if (extra.login !== undefined) {
          // Typed now (e.g. after a server restart, or by someone who signed in locally). Hold it
          // for the rest of this browser session (memory only, like the sign-in copy) so later
          // "AD password" connections open without asking again. An AD user's own account is
          // stored under their sign-in name; a different account typed by an AD user is used once.
          if (this.memory.directoryPassword(actor.sessionId) === null) {
            if (actor.source === "ldap") {
              if (sameAccount(extra.login.username, actor.username)) {
                this.memory.rememberDirectoryPassword(
                  actor.sessionId,
                  actor.username,
                  extra.login.password,
                );
              }
            } else if (extra.login.username.trim() !== "") {
              this.memory.rememberDirectoryPassword(
                actor.sessionId,
                extra.login.username.trim(),
                extra.login.password,
              );
            }
          }
          // Format it like the stored one would be.
          const formatted = formatAdUsername(
            extra.login.username,
            connection.adUsernameFormat,
            domain,
            forRdp,
          );
          return this.typed(
            actor,
            { username: formatted.username, password: extra.login.password },
            label,
            formatted.domain,
          );
        }
        const held = this.memory.directoryPassword(actor.sessionId);
        if (held === null) {
          if (actor.source !== "ldap") {
            throw new LoginRequiredError("ad_not_directory_user", null, false);
          }
          const hint = formatAdUsername(actor.username, connection.adUsernameFormat, domain, false);
          throw new LoginRequiredError("ad_password_missing", hint.username, false);
        }
        const formatted = formatAdUsername(
          held.username,
          connection.adUsernameFormat,
          domain,
          forRdp,
        );
        return this.typed(
          actor,
          { username: formatted.username, password: held.password },
          label,
          formatted.domain,
        );
      }
      case "personal": {
        if (extra.login !== undefined) return this.typed(actor, extra.login, label, null);
        const chosen =
          extra.personalCredentialId ?? this.personal.connectionLogin(actor.userId, connection.id);
        if (chosen === null) throw new LoginRequiredError("personal_not_chosen", null, true);
        const revealed = this.personal.reveal(actor.sessionId, actor.userId, chosen);
        if (extra.personalCredentialId !== undefined) {
          this.personal.setConnectionLogin(actor.userId, connection.id, chosen);
        }
        return this.memory.issue(actor.sessionId, {
          label: revealed.credential.label,
          username: revealed.credential.username,
          secretType: revealed.credential.secretType,
          secret: revealed.secret,
          passphrase: revealed.passphrase,
        });
      }
    }
  }

  private typed(
    actor: SignInActor,
    login: ConnectLogin,
    label: string,
    domain: string | null,
  ): string {
    return this.memory.issue(actor.sessionId, {
      label,
      username: login.username,
      secretType: "password",
      secret: login.password,
      passphrase: null,
      domain,
    });
  }
}
