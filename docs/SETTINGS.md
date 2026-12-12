# Server settings (admins)

Settings → **Server (admins)** has most of these sections next to the personal appearance
settings. **AD / LDAP sign-in** and **HTTPS certificate** have their own pages in the user menu
(**Directory (AD / LDAP)** and **HTTPS certificate**, also in Ctrl+K). Only admins see them; every
change is written to the audit log.

| Section                | What it changes                                 | Takes effect                     | Audit action                                                            |
| ---------------------- | ----------------------------------------------- | -------------------------------- | ----------------------------------------------------------------------- |
| Superuser              | Designate / transfer the organisation head      | at once                          | `superuser.designate`, `superuser.transfer`                             |
| Password complexity    | Sign-in and master password policies            | next password change / sign-in   | `settings.update`                                                       |
| Two-factor auth ²      | Who must use 2FA (everyone / optional / custom) | next sign-in                     | `settings.mfa_policy.update`                                            |
| Vault auto-lock        | Idle time before a session's vault locks        | at once                          | `settings.update`                                                       |
| PitikaEngine           | Default engine for new connections; bulk switch | next new connection / at once    | `settings.update`, `engine.switch_existing`                             |
| E-mail (SMTP)          | Optional mail for authenticator reset           | at once                          | `settings.mail.update`, `settings.mail.test`                            |
| AD / LDAP sign-in ¹    | Directory login, group → role mapping           | next sign-in                     | `settings.ldap.update`, `settings.ldap.test`, `settings.ldap.test_user` |
| HTTPS certificate ¹    | Certificate the built-in HTTPS server uses      | new connections, without restart | `settings.tls.upload`, `settings.tls.self_signed`                       |
| Audit log → **Export** | (Audit page) download of all matching rows      | —                                | `audit.export`                                                          |

¹ Own page in the user menu: **Directory (AD / LDAP)** and **HTTPS certificate**.

## Vault auto-lock

Choose 1, 5, 15 or 30 minutes, 1, 4, 8 or 24 hours, **Never auto-lock**, or **Other…** (any whole
number of minutes up to 10080 = 7 days; 0 = never). **Server default** uses
`PITIKA_VAULT_IDLE_MINUTES` (15 if unset). The value is stored in the database
(the existing `app_settings` row) and is applied immediately: a shorter timeout that has already passed locks the vault right away.

The timeout applies to each browser session separately: every person unlocks with their own
master password (see [USERS_AND_ACCESS.md](USERS_AND_ACCESS.md)). While a session is locked it
cannot open SSH/RDP/VNC/Telnet sessions that need a saved credential. Sign-in (local and AD/LDAP) and HTTPS keep working.

## PitikaEngine

**Default engine for new connections**: _PitikaEngine_ (default) or _Classic_. New Telnet, VNC
and RDP connections get it — from Add connection (preselected in the Engine field, can be
changed), the API, imports and Network discovery. Existing connections keep their engine; one
saved before 2026-12-12 without an Engine option is Classic. Stored in the `app_settings` row.

**Switch existing connections to PitikaEngine…** shows how many connections would change, asks
for confirmation, then sets their Engine to PitikaEngine. RDP connections with Security mode
“RDP” are left on Classic. Never runs on its own. Also on this card: the engine's status and the
built-in test display.

## AD / LDAP sign-in

Local accounts always keep working. Directory sign-in is tried only for usernames that are not
local accounts (and for users it created itself), so the local admin can always get in if the
directory is down. The last active local admin can't be demoted or disabled.

### Setting it up (Active Directory example)

1. **Directory type:** Active Directory. This fills the filter
   `(&(objectCategory=person)(objectClass=user)(|(sAMAccountName={username})(userPrincipalName={username})))`,
   username attribute `sAMAccountName`, group attribute `memberOf` and turns on nested groups.
   People can then sign in as `ravi` or `ravi@corp.local`.
2. **Server URL:** `ldaps://dc1.corp.local:636` (preferred), or `ldap://dc1.corp.local:389` with
   **StartTLS** ticked. Plain `ldap://` without StartTLS sends passwords in clear text; the page
   warns, and you should use it only in a lab.
3. **Verify the server certificate:** leave on. If your domain controllers use a private AD CS
   certificate authority, paste (or load) its root certificate in PEM form under **CA
   certificate**. Export it on a DC with `certutil -ca.cert ca.cer` and convert with
   `openssl x509 -inform der -in ca.cer -out ca.pem` if needed.
4. **Bind DN / bind password:** a low-privilege service account that may read users and groups,
   e.g. `CN=svc-pitika,OU=Service Accounts,DC=corp,DC=local`. Leave both empty for anonymous search
   (OpenLDAP only; AD normally refuses it). The password is write-only: the page shows "Saved",
   never the value.
5. **User search base:** e.g. `DC=corp,DC=local` or `OU=Staff,DC=corp,DC=local`.
6. **Group → role:** add one row per group, as a full DN (`CN=Pitika Admins,OU=Groups,DC=corp,DC=local`)
   or just its name (`Pitika Admins`). Roles: admin, operator, viewer.
   - **When several groups match:** "Highest role wins" (default) or "First mapping in the list
     wins".
   - **When no group matches:** "Refuse sign-in" (default), or sign in as viewer / operator. Admin
     is never a default.
7. **Test connection** (binds with the service account and reads the search base) and **Test user
   login** (looks the user up, checks the password, lists the groups found and the role they would
   get; creates nothing). Both test unsaved changes.
8. Tick **Allow AD / LDAP sign-in** and **Save**.

OpenLDAP: choose "OpenLDAP / other LDAP" (`uid`, `inetOrgPerson`, `memberOf` overlay). Without the
memberOf overlay use **Custom** and adjust the attributes.

### What happens at sign-in

- First sign-in creates the PitikaConsole user (marked **LDAP** on the Users page) with no local
  password. "Set password" is hidden for these users; their password is the directory password.
- The role is looked up again at **every** sign-in. If it changed, the user's other sessions are
  signed out.
- Disabled in AD (account disabled, or the DC answers "account disabled/locked") → sign-in refused.
  A user that no longer matches any group gets "no role" (or the default role, if configured).
- Two-factor rules are exactly the same as for local users (enrolment on first sign-in when 2FA
  is required, e.g. always under Docker).
- Login rate limits and the lockout after repeated wrong passwords apply to directory users too.
- If the directory can't be reached the sign-in answers "AD/LDAP sign-in is not reachable right
  now. Local accounts still work." Every LDAP step has a time limit (`PITIKA_LDAP_TIMEOUT_SECONDS`,
  default 10).
- The audit log records `login` with `via: ldap` and the role.

### Why the bind password is not in the vault

The vault is locked after every restart and after the idle timeout; sign-in has to work while it
is locked (someone must be able to sign in to unlock it). The bind password is therefore sealed
with `auth.key`, the same server key that already protects TOTP secrets. See SECURITY.md.

## HTTPS certificate

The Docker image (and any server started with `PITIKA_TLS=on`) serves HTTPS itself on
`PITIKA_PORT` (8443 in the image). Dev mode (`pnpm dev`, plain HTTP on 127.0.0.1) is unchanged.

- **First start:** a self-signed certificate (EC P-256, valid 825 days) is created for
  `localhost`, `127.0.0.1`, `::1` and every name/IP in `PITIKA_TLS_SAN` (comma-separated, e.g.
  `192.168.1.129,pitika.lan`). It is renewed by itself 30 days before it expires and whenever
  `PITIKA_TLS_SAN` changes.
- **Download current certificate** gives you the public certificate (`pitikaconsole.crt`) to trust
  on each device:
  - Windows: double-click → Install Certificate → Local Machine → Trusted Root Certification
    Authorities. Or `certutil -addstore -f Root pitikaconsole.crt` in an Administrator prompt.
  - Android: Settings → Security → More security settings → Encryption & credentials → Install a
    certificate → CA certificate.
  - Firefox: Settings → Privacy & Security → Certificates → View Certificates → Authorities → Import.
  - It is also at `https://<host>:8443/api/v1/tls/certificate.pem` (no sign-in needed).
- **Upload your own:** PEM certificate (chain may be appended or pasted separately) + private key
  (an encrypted key needs its password), or a `.pfx` / `.p12` file with its password. The key must
  match the certificate; the page shows subject, names (SAN), issuer, expiry, key type and
  SHA-256 fingerprint. New connections use it immediately; reload the page to see it.
- **Use a new self-signed certificate** throws away an uploaded one (devices then have to trust
  the new certificate).
- The private key is stored encrypted with `auth.key` in the database.
- Optional **HTTP → HTTPS redirect:** set `PITIKA_HTTP_REDIRECT_PORT` (e.g. 8080) and publish it;
  plain-HTTP requests get a 308 to the HTTPS address (`PITIKA_TLS_PUBLIC_PORT` sets the port in
  the redirect when Docker maps 8443 to something else).

## Audit log export

Audit log → pick a format → **Export**. The export uses the filters on the page (user, device,
action, result, time range) and covers **all** matching entries, not only the ones loaded on
screen, newest first, up to 100,000 rows (XLSX: 50,000). The response headers
`x-export-rows` / `x-export-truncated` say if the cap was hit; narrow the time range then.

| Format | File      | Notes                                                                         |
| ------ | --------- | ----------------------------------------------------------------------------- |
| CSV    | `.csv`    | UTF-8, CRLF line ends; formula-looking cells get a leading `'`                |
| JSON   | `.json`   | one array of objects                                                          |
| NDJSON | `.ndjson` | one JSON object per line (for Loki, Elastic, `jq`)                            |
| Excel  | `.xlsx`   | real OOXML workbook, bold frozen header, auto-filter; same formula protection |
| Syslog | `.log`    | RFC 5424 lines, facility authpriv, structured data `[pitika@32473 …]`         |
| CEF    | `.cef`    | ArcSight Common Event Format, one event per line                              |

## Organisation branding (superuser only)

Organisation logo (PNG / JPEG / WebP, ≤ 1 MB, ≤ 4096 × 4096 px, no SVG) and name, shown in the
header, on the sign-in screens, on the Welcome tab and as the browser tab icon; **Reset to
default** goes back to PitikaConsole. Other admins see the section read-only. The copyright
footer and Help → About are fixed. Details: [BRANDING.md](BRANDING.md).

## Two-factor authentication (superuser only)

² Required for everyone (the default under Compose / LAN), Optional for everyone (each user
decides), Off for everyone (nobody is asked for a code), or Custom: a default plus rules for
roles, user groups and single users. Other admins see it read-only; Users
shows each person's effective rule. A non-blocking warning appears when the server is on the
network and the policy lets anyone sign in without 2FA. Details:
[USERS_AND_ACCESS.md](USERS_AND_ACCESS.md#two-factor-authentication-policy).

## Superuser, password complexity, e-mail (SMTP), old shared master password

These are described in [USERS_AND_ACCESS.md](USERS_AND_ACCESS.md):

- **Superuser** — yellow box until an organisation head is designated; afterwards only the
  superuser can transfer the role.
- **Password complexity** — Strong / Moderate / Weak / No complexity, separately for sign-in and
  vault master passwords. Tightening asks affected users for a new password at their next
  sign-in or unlock.
- **E-mail (SMTP, optional)** — only for "Lost authenticator?" reset links; **Test** sends a test
  message. The password is sealed with `auth.key`.
- **Old shared master password** — shown only on upgraded installs until retired.
