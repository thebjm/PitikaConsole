# Users, vault access and device allocation

This page covers the per-user vault master password, password complexity, the superuser
(organisation head), authenticator recovery, user groups and device allocation, and what changes
when an existing install is upgraded (including the Docker image).

## Roles at a glance

| Who             | Can do                                                                                                                                                                                                                                 |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Superuser (one) | Everything an admin can, plus: make or remove admins, change other admins, give, reset or remove anyone's shared vault access, transfer the superuser role. Signs in with e-mail (or username).                                        |
| Admin           | Users, settings, audit, export, user groups and device access. Sees every device. Manages shared credentials only if the superuser gave them shared vault access. Once a superuser exists, cannot touch the superuser or other admins. |
| Operator        | Opens sessions and manages the devices and groups allocated to them (and any they add or import).                                                                                                                                      |
| Viewer          | Read-only, and only for allocated devices. Can be given vault access (read-only service panels use saved SSH logins).                                                                                                                  |

Admins cannot demote, disable, reset the password, 2FA or vault access of, or delete the superuser.
See [Disable or delete a user](#disable-or-delete-a-user).

## Disable or delete a user

Users → the user's row has two options:

- **Disable** (reversible): the account stays, but they cannot sign in and their open sessions end.
  **Enable** brings them back with everything as it was.
- **Delete** (permanent): type the username to confirm. Their sign-in, 2FA authenticator and
  recovery codes, reset links, vault access (their own copy of the vault key), preferences, user
  group memberships, device-access rules and 2FA policy rules are removed, and every open session,
  terminal and tunnel of theirs ends. The username can be used again for a new account.

What stays: the audit log is append-only, so their entries remain and still show their username;
the deletion itself is logged as `user.delete` with their username and role. Session recordings
and vulnerability-scan reports they made are kept and keep their name (the Recordings list shows
"deleted user _name_"). Shared credentials they saved belong to the shared vault, so everyone else
with vault access can still use them. Their **personal vault** (My credentials) is deleted with
them; the `user.delete` audit entry records how many personal logins were removed.

Rules (the same as for disabling):

- Nobody can delete themselves, and nobody can delete the superuser (transfer the role first).
- Once a superuser exists, only the superuser can delete another admin.
- The last active admin, and the last active local admin, cannot be deleted.
- **Vault safety:** someone who holds the **only** copy of the vault key cannot be deleted, because
  every saved credential would become unreadable for good. Give another user vault access first,
  or make a **vault recovery key** (Settings), which lifts this block.
- **AD/LDAP users:** deleting removes only the PitikaConsole account. If their directory groups
  still give them access, their next sign-in creates a new account; remove them from those groups
  (or disable them instead) to keep them out.

## Per-user vault master password

Saved credentials are still shared by the whole organisation, but each person unlocks them with
their **own** master password, and the unlock applies **only to their own browser session**.

How it works:

- The vault has one random 32-byte data key. It is stored only **wrapped per user** in
  `vault_user_keys`: each copy is sealed with XChaCha20-Poly1305 under a key derived with Argon2id
  (64 MiB, t=3, p=1, own salt) from that user's master password, with the user id bound as
  associated data.
- Unlocking unwraps the data key into memory for that browser session only. Sign-out, the
  auto-lock timeout (Settings → Vault auto-lock, now per session), a role/password/2FA change, a
  disabled account and server restart lock it again. Other people's sessions are not affected.
- Changing your master password (Account security → Vault master password) rewraps **only your
  copy**. Nothing else is re-encrypted.
- AD/LDAP users have a master password of their own too; it is separate from their directory
  password.

Giving access:

1. The new user signs in (they see "You have no vault access yet").
2. The **superuser** (with an unlocked vault) opens **Users** and clicks **Give shared vault
   access**. Admins cannot give or remove it. A temporary master password is shown **once**. Hand
   it over privately.
3. At the first unlock the user must choose their own master password (it is checked against the
   master password policy and cannot equal the temporary one).

Resetting access (forgotten master password): only the **superuser** can click **Reset vault
password** (for anyone, their own included) or **Remove shared vault access** (not their own). The old password stops
working immediately and that user's unlocked sessions are locked; a temporary master password is
shown once and must be changed at the next unlock. With the **vault recovery key** the user's
personal credentials are kept; without it their personal vault is emptied (typed confirmation).
Without a designated superuser, a forgotten master password can only be fixed after one is
designated. Details, the personal vault and the recovery key:
[SIGN_IN_AND_PERSONAL_VAULT.md](SIGN_IN_AND_PERSONAL_VAULT.md).

## Password complexity

Settings → **Password complexity** has separate policies for sign-in passwords and vault master
passwords (default: Moderate for both):

| Level         | Rule                                                                    |
| ------------- | ----------------------------------------------------------------------- |
| Strong        | 12+ characters with upper case, lower case, a digit and a symbol        |
| Moderate      | 10+ characters with 3 of the 4: upper case, lower case, digits, symbols |
| Weak          | 8+ characters                                                           |
| No complexity | anything that is not empty                                              |

Strong and Moderate also refuse passwords on the bundled common-password list, passwords that
contain the username or the e-mail name, and passwords with fewer than 5 different characters.
The server enforces the rules; the forms show a live strength meter and checklist.

When a policy is tightened, existing passwords that no longer meet it are not touched: users are
asked for a new sign-in password at their next sign-in, and for a new master password at their
next unlock. When an admin resets someone's password, it must be changed at the next sign-in;
for new users the **Must choose their own password at first sign-in** box (on by default) does
the same. AD/LDAP sign-in passwords are managed by the directory and are not checked.

## Two-factor authentication policy

Settings → **Two-factor authentication** decides who is asked for a code from an authenticator
app. Admins can see it; only the **superuser** can change it. It applies to local and AD/LDAP
accounts alike.

| Mode                      | What happens                                                                         |
| ------------------------- | ------------------------------------------------------------------------------------ |
| **Required for everyone** | Everyone must use 2FA. People without it set it up at their next sign-in.            |
| **Optional for everyone** | Each user decides under Account security whether to turn 2FA on.                     |
| **Off for everyone**      | Nobody is asked for a code at sign-in, even with 2FA set up (the real off switch).   |
| **Custom**                | A default (Required / Optional / Off) plus rules for roles, groups and single users. |

In Custom mode the rule that wins is, in order: the **user's own rule**, then **any group or role
saying Required**, then **Optional**, then **Off**, then the **default**. AD/LDAP users
are matched by the PitikaConsole user groups they are in (synced at each directory sign-in). Users
→ **2FA policy** shows the effective rule for each person and which rule decided it. Deleting a
user or group removes its rule.

- **Optional for someone without 2FA:** they sign in with their password only. They can turn it on
  under Account security → **Turn on 2FA** (QR code + first code + recovery codes).
- **Optional for someone with 2FA:** they are still asked for a code at every sign-in until they
  turn it off under Account security → **Turn off 2FA…**, which needs their sign-in password (the
  AD/LDAP password for directory users) plus a current code or a recovery code. The authenticator
  and recovery codes are removed.
- **Required for someone without 2FA:** they set it up at their next sign-in. People already waiting
  on the "set up 2FA" screen are let through as soon as a saved policy no longer requires it.
- **Required for someone with 2FA:** they cannot turn it off.
- **Off for someone (with or without 2FA):** they sign in with their password only and are never
  forced to set 2FA up. Their authenticator and recovery codes are **kept**, so when the superuser
  switches back to Required or Optional they are asked for codes from the same app again. Their
  Account security page says "Two-factor authentication is turned off by your administrator" and
  hides the turn on / off buttons. Anyone half-signed-in at the code prompt when 2FA goes off is
  signed out of that half-finished sign-in and goes straight in at the next try.
- **Audit log:** `settings.mfa_policy.update` (policy before / after), `mfa.enroll` (turned on),
  `mfa.disable` (turned off, or a refused / failed attempt). A sign-in while 2FA is off records
  `mfa: "skipped_by_policy"` (they have an authenticator that was not asked for) or
  `mfa: "off_by_policy"`.
- **LAN warning:** when the server is reachable on the network and the policy lets anyone sign in
  without 2FA, the page shows "Accounts without 2FA can be signed into with only a password from
  your network"; when 2FA is off for anyone it says "2FA is off: accounts can be signed into with
  only a password from your network". It does not block saving.

**Starting default (before the superuser saves a policy):** Required for everyone when the server
listens beyond loopback (Docker Compose / LAN mode — always the case inside the container) or
`PITIKA_REQUIRE_MFA_FOR_ALL=true`; otherwise Custom with Admins required and everyone else
optional. This is exactly the behaviour before the feature, so upgrading changes nothing. Once a
policy is saved, the setting in the panel decides and the env var is ignored.

## Superuser (organisation head)

- **New installs:** the setup wizard asks for an optional organisation-head e-mail; when given,
  the first admin becomes the superuser.
- **Existing installs:** Settings shows a yellow **No superuser yet** box. An admin picks an enabled
  local admin and their e-mail once. After that only the superuser can hand the role over
  (Settings → Superuser, with their sign-in password).
- The superuser must be a local (not AD/LDAP) admin, so it keeps working when the directory is
  down. They can sign in with their e-mail or their username.

## Authenticator recovery

- **Recovery codes:** after setting up the authenticator, 10 single-use recovery codes are shown
  once (copy / download, "I have saved them"). Only an HMAC of each code is stored (keyed with
  `auth.key`). At sign-in choose **Use a recovery code**; tick **I lost my authenticator app** to
  set up a new one right away. New codes can be created under Account security (needs the sign-in
  password plus a current code or a recovery code); creating new ones invalidates the old.
- **New phone:** Account security → **Move to a new authenticator** (password + code or recovery
  code). Your other sessions are signed out and a new QR code is shown.
- **Admin / superuser reset:** Users → **Reset MFA**. The authenticator is removed; if the 2FA
  policy requires it for that user they enrol again at next sign-in, otherwise they sign in with
  their password only until they turn 2FA on again.
  Admins cannot reset the superuser's 2FA; the superuser uses recovery codes or the e-mail link.
- **E-mail reset (optional):** when SMTP is set up (Settings → E-mail) and the user has an e-mail
  address, the sign-in page offers **Lost the authenticator? E-mail me a reset link** after the
  password step. The link is single-use, expires after 15 minutes, only its SHA-256 is stored, and
  at most 3 can be requested per hour. Opening it removes the authenticator and signs out all of
  that user's sessions; they sign in with their password and enrol again.

Everything except the e-mail links works without SMTP.

## Forgot password (local accounts, by e-mail)

When SMTP is set up and switched on (Settings → E-mail), the sign-in screen shows **Forgot
password?**. It asks for a username or e-mail address and always gives the same reply ("If that
account exists and has an e-mail address, we've sent a link"), so it never tells anyone which
accounts exist.

- **Who gets an e-mail:** enabled **local** accounts (the superuser included) that have an e-mail
  address. Nothing is sent for AD/LDAP accounts (their password lives in the directory; reset it
  the way your organisation normally does), disabled accounts or accounts without an e-mail.
- **The link** (`https://<PitikaConsole address>/?password-reset=…`, built from the address in the
  SMTP settings) works once, for 30 minutes. A newer link replaces an older one; at most 3 are
  sent per account per hour. It cannot be used as an authenticator-reset link, or the other way
  round.
- **Set a new password:** the page shows whose password it sets and checks the sign-in password
  policy (and refuses the current password). Saving signs that account out everywhere, clears a
  sign-in lockout and drops any remembered AD/"ask every time" logins of those sessions. The link
  signs nobody in: sign in as usual afterwards, with 2FA as the policy says.
- **Vault master password:** not changed. If that is forgotten too, the superuser resets it
  (Users → **Reset vault password**), as before.
- **Audit:** `auth.password_reset.request` (with whether a matching account was found and why
  nothing was sent, if so) and `auth.password_reset.complete`. Tokens are never logged.

### SMTP settings

Host, port, security (STARTTLS / TLS / none for lab use), certificate check, optional user name and
password, From address and name, and the address people open PitikaConsole at (used in links).
The password is sealed with `auth.key`. **Test** sends a test message. The client is built in (no
extra dependency): STARTTLS or implicit TLS 1.2+, AUTH PLAIN or LOGIN.

## User groups and device allocation

Open **Groups & device access** from the user menu (or **Device access** on the Devices page).

- **User groups** (for example "NOC team"): name, description, members, and optionally an AD/LDAP
  group (name or DN). For directory users, membership is synced from that AD/LDAP group at each
  sign-in; local users stay as ticked.
- **Device access rules:** allow a user or a user group to see and open a device, a device group
  (including its sub-groups) or **All devices**.
- Admins and the superuser always see everything. Operators and viewers only see allocated
  devices: device and group lists, device status (including the live status WebSocket), opening
  SSH/RDP/VNC/Telnet/web sessions, services panels, recordings and editing. A hidden device answers
  `404` and the attempt is audited as `access.denied`.
- When an operator adds or imports a device or device group, a rule for them is added
  automatically so they keep seeing what they created.
- **Check** shows exactly which devices a user can see.

## Upgrading an existing install

The database migration (`0007_users_vault_access`) runs automatically at start. Nothing is lost:

- **Device access:** a built-in **Everyone** group (every user) gets **All devices**, so operators
  and viewers keep seeing everything. To start allocating, add your own rules and then remove the
  Everyone → All devices rule.
- **Vault:** the old master password keeps working for the superuser, and for admins only until a
  superuser is designated: the first time they unlock with it, it becomes their own master
  password. Everyone else needs access given by the superuser from Users (temporary password,
  changed at first unlock). When every admin has their own copy,
  retire the old shared password under Settings → **Old shared master password**.
- **Superuser:** designate one in Settings (yellow box) as soon as possible; without one, nobody
  can reset a forgotten master password.
- **Passwords:** both policies start at Moderate. Existing passwords that do not meet it are
  changed at next sign-in / unlock.
- **Recovery codes:** existing 2FA users have none yet. Each user should create them under Account
  security → **New recovery codes**.
- **2FA policy** (migration `0010_mfa_policy`): nothing changes until the superuser saves a policy
  in Settings → Two-factor authentication; until then the old rule (everyone under Compose / LAN)
  is the starting default.
- **Sign in with and personal vaults** (migration `0011_credential_modes`): every existing
  connection becomes **Shared password** with the credential it had, so nothing breaks. Adding,
  changing and deleting shared credentials is now admins and the superuser only. People with
  shared access get a personal vault at their next unlock. The superuser should make a **vault
  recovery key** (Settings) and keep it offline. **AD password** connections need people to sign
  in with AD; after a server restart they are asked for their AD password again at connect.
- **Shared vault access is now given and removed by the superuser only**, and every shared
  credential page, picker and route checks it (not just the role). Anyone already granted keeps
  it. After upgrading, admins who should manage shared passwords but have no access need the
  superuser to give it to them (Users → **Give shared vault access**). Without access the shared
  options disappear for that account; details in
  [SIGN_IN_AND_PERSONAL_VAULT.md](SIGN_IN_AND_PERSONAL_VAULT.md#shared-vault-access-given-and-removed-by-the-superuser-only).
- **A locked vault hides credentials.** Even with access, shared credentials (and your own My
  credentials) can only be listed, added, changed or deleted while the vault is unlocked in that
  browser session. Locked, the pages show only an **Unlock** button and the API refuses with
  `423 vault_locked`. Deleting a credential asks for its label to be typed to confirm.

### Docker image / Compose

```bash
cd ~/projects/PitikaConsole
git checkout main && git pull
docker compose -f deploy/docker-compose.yml up -d --build
docker compose -f deploy/docker-compose.yml ps   # pitikaconsole should be "healthy" / "running"
```

The data volume (`/data`) keeps the database and `auth.key`; the migration runs on start. Back up
first with `deploy/scripts/backup.sh` (see DEPLOY.md). Then, in the browser:

1. Sign in as an admin and unlock the vault with the **old** master password (it becomes yours).
2. Settings → designate the superuser (local admin + e-mail).
3. Superuser: Users → **Give shared vault access** to each admin, operator or viewer who needs
   shared credentials.
4. Settings → choose the password policies; optionally set up SMTP and press **Test**.
5. Once a superuser exists, only the superuser can still use the old password; give the other
   admins access from Users, then Settings → **Retire it**.
6. Everyone with 2FA: Account security → **New recovery codes**.
7. Superuser: Settings → **Vault recovery key** → **Make a recovery key**, store it offline, then
   ask everyone to unlock once so their personal vaults are covered.
