# Sign in with, personal vaults and vault password resets

This page explains how a connection decides which login to use ("Sign in with"), the personal
vault every user can keep, how the superuser resets a forgotten vault password, and the vault
recovery key. Upgrade steps are at the end.

## "Sign in with" on each connection

Add/Edit device → each SSH, RDP, VNC, Telnet or WinRM connection has a **Sign in with** choice:

| Choice              | What happens when someone connects                                                                                                                                                                                                                                                                                                                        |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Shared password** | Uses the **Shared credential** picked on the connection (Shared credentials page). Only admins **with shared vault access** add, change or delete shared credentials; operators with access can pick them. Everyone allowed on the device can connect with them but never sees them. The person connecting needs shared vault access (an unlocked vault). |
| **AD password**     | Uses the AD/LDAP username and password of the person connecting (see below).                                                                                                                                                                                                                                                                              |
| **My credentials**  | Uses a login from the connecting person's own **personal vault** (My credentials). The first time, they pick one (or type one); the pick is remembered for that connection.                                                                                                                                                                               |
| **Ask every time**  | A dialog asks for a username and password at connect. It is used for that connection only and never saved.                                                                                                                                                                                                                                                |

Web and Docker connections, and jump hosts, always use a shared credential.

Every existing connection becomes **Shared password** on upgrade, with the credential it already
had, so nothing changes until you choose otherwise. Changing the choice is audited
(`connection.update`, detail `signIn: {from, to}`), and each session's audit entry
(`session.open`) records which choice was used — never a username or password.

### AD password (pass-through)

When someone signs in to PitikaConsole with their AD/LDAP account, the server keeps their AD
password **in memory only**, sealed with a random key that exists only in the running process,
for that browser session. It is never written to disk, never logged and never put in the audit
log. It is wiped when they sign out, when the session expires, and when the server restarts.

If the password is not there any more (after a restart, or for someone who signed in with a local
account), the connect dialog asks for it and uses it for that connection only.

**AD username format** (per connection):

- **As signed in (default)** — the name they signed in with.
- **DOMAIN\user** — for SSH/WinRM the user name becomes `CORP\asha`; for **RDP** the user name is
  sent alone and `CORP` goes into the RDP domain field (this overrides the connection's own
  RDP domain option).
- **user@domain** — `asha@corp.local`.

The domain comes from the connection's **AD domain** field when set, otherwise from the `DC=`
parts of the person's directory entry (`DC=corp,DC=local` → `corp.local`, NetBIOS name `CORP`).

### Service panels

Services panels (systemd, Windows services, Docker over SSH, WinRM) on an **Ask every time**,
**AD password** or **My credentials** connection show **Sign in to this connection**. A
login typed there is kept in server memory for that browser session (so the panel can refresh and
run actions) until sign-out, session expiry or restart. It is never written to disk.

## Personal vault ("My credentials")

User menu → **My credentials**. Each person can keep their own logins (password or private key):

- They are encrypted with a random personal key that is sealed with **that person's own master
  password** (Argon2id + XChaCha20-Poly1305, the same scheme as shared vault access).
- Nobody else can view them in PitikaConsole — not admins, not the superuser. The API only ever
  returns labels and usernames, never a secret, and only to the owner.
- Unlocking the vault (yellow banner) unlocks both the shared vault and the personal vault with the
  same master password, for that browser session only.
- People with shared vault access get a personal vault automatically at their next unlock. People
  without shared access can **Create personal vault** from the banner or My credentials.
- **Remembered for connections** lists which personal login each "My credentials" connection
  uses; **Forget** makes the next connect ask again.
- Deleting a user deletes their personal vault and every login in it.

Honest note: whoever holds the **vault recovery key** (below), together with this server's
database, could technically decrypt personal vaults. The app itself never shows personal logins
to anyone but their owner.

## Forgotten vault password: reset by the superuser

Only the **superuser** can reset a vault master password — for anyone, including themselves
(Users → **Reset vault password**). The person gets a **temporary master password**, shown once,
and must choose their own at their next unlock. Their old master password stops working at once
and their unlocked sessions are locked. Every reset is audited as `vault.reset` (with or without
the recovery key, how many personal logins were removed, what happened to shared access) — never
a password or key.

- **With the recovery key**: their personal logins are **kept** and their shared vault access is
  kept. If their personal vault was not covered by the key yet (they have not unlocked since the
  key was made), the dialog says so and the reset can only go ahead by emptying it.
- **Without the recovery key**: their personal vault is **emptied** (the dialog warns and asks
  for their username to be typed). Shared credentials are not affected. Their shared access is
  re-sealed from your unlocked session; if your vault is locked it is removed and has to be given
  again (Users → **Give shared vault access**, superuser only).

Giving shared access to someone who already has a personal vault no longer needs a temporary
password: it shows "pending" and they take it up the next time they unlock with their own master
password.

## Vault recovery key

Settings → **Vault recovery key** (superuser only). **Make a recovery key** shows a key like
`RK1-XXXX-XXXX-…` **once**: copy, download or print it and keep it offline. The server keeps only
its public half and sealed copies (escrows) of the shared vault key and of each personal key, so a
lost recovery key cannot be shown again — only replaced (the old one stops working).

- Personal vaults are covered when their owner next unlocks (immediately for vaults unlocked at
  the moment the key is made). The section shows how many are covered.
- **Forgot your own master password?** As the superuser, the yellow banner offers **Use recovery
  key**: enter the key and a new master password; your shared access and personal logins come
  back.
- While a recovery key exists, deleting the last person who holds the shared vault key is no
  longer blocked (the key can always give access again).
- Making, replacing and using the key are audited (`vault.recovery_key.create`, `vault.recover`,
  `vault.reset`).

## Shared vault access: given and removed by the superuser only

Shared vault access (your own sealed copy of the shared vault key) is what opens the **shared
credentials**. Only the **superuser** gives it (Users → **Give shared vault access**) or removes
it (**Remove shared vault access**); admins cannot, and the superuser's own access cannot be
removed. Without a designated superuser nobody can give access — designate one in Settings first.

Every shared credential route checks it on the server, not just the role: list, add, change,
delete, the credential pickers (device form, importer suggestions, recordings SMB storage),
exports (credential labels are left out) and attaching or changing a shared credential on a
connection. Without access the API answers `403` with code `no_shared_vault_access`, and the
attempt is audited as `access.denied`. A grant waiting for the person's next unlock (**pending**)
does not count yet.

Without access, in the web app:

- **Shared credentials** disappears from the account menu and the command palette; opening the
  page anyway shows a short explanation.
- The device form has no **Shared password** choice and no shared credential picker. A connection
  that already uses a shared password shows **"Shared password — managed by people with shared
  vault access"** read-only; other fields can be edited and the saved credential is kept as it is.
- Connecting with a shared password is refused with a clear message (ask the superuser for access,
  or use another **Sign in with** choice). AD password, My credentials and Ask every time still
  work.

Removing access takes effect at once: that person's unlocked sessions are locked and their
browser refreshes the account, so the shared options disappear without signing out. Their
personal vault (My credentials) is not affected.

### Locked vault: nothing is listed or changed

Having access is not enough on its own: the shared vault must also be **unlocked in that browser
session**. While it is locked (by hand, by the auto-lock timeout, after sign-out or a server
restart) the server refuses to list, add, change, delete or attach shared credentials, with `423`
and code `vault_locked` ("Unlock the vault to see or manage shared credentials"). The same goes for
**My credentials**: the personal vault must be unlocked to list, add, change or delete personal
logins.

In the web app a locked vault shows only a short message and an **Unlock** button on the Shared
credentials and My credentials pages — no list, no New, Edit or Delete. Pickers say **"Unlock the
vault to choose a shared credential."**, and a connection already on a shared password shows
**"Shared password — unlock the vault to see or change it"** and is saved unchanged. When the vault
locks while a page is open (auto-lock, Lock in the menu), the page switches to the locked view
straight away.

Deleting a shared or personal credential asks you to **type its label** to confirm. Deletes are
audited as `credential.delete` / `personal_credential.delete` with the label (never a secret).

The **old shared master password** (from before per-user master passwords) can only still be used
by the superuser, or by an admin before any superuser is designated, so someone whose access was
removed cannot get it back that way.

## Upgrading

Migration `0011_credential_modes` runs automatically at start:

- Every connection becomes **Shared password** with its existing credential — nothing breaks.
- **Shared credentials can now only be added, changed or deleted by admins with shared vault
  access** (operators with access can still pick them on connections and connect with them).
- **Only the superuser gives or removes shared vault access.** Everyone who already has it keeps
  it. After upgrading, admins who should manage shared passwords and do not have access yet need
  the superuser to give it to them (Users → **Give shared vault access**).
- Shared credentials and My credentials are now listed and changed **only while the vault is
  unlocked** in that browser session; deletes need the label typed to confirm.
- People with shared access get their personal vault at their next unlock.
- After upgrading, the superuser should unlock and make a **vault recovery key** (Settings), then
  ask everyone to unlock once so their personal vaults are covered.
