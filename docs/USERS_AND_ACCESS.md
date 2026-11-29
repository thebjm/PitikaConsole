# Users, vault access and device allocation

This page covers the per-user vault master password, password complexity, the superuser
(organisation head), authenticator recovery, user groups and device allocation, and what changes
when an existing install is upgraded (including the Docker image).

## Roles at a glance

| Who             | Can do                                                                                                                                                                                            |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Superuser (one) | Everything an admin can, plus: make or remove admins, change other admins, reset or remove anyone's vault access, transfer the superuser role. Signs in with e-mail (or username).                |
| Admin           | Users, settings, audit, export, user groups and device access. Sees every device. Gives vault access to users who have none. Once a superuser exists, cannot touch the superuser or other admins. |
| Operator        | Opens sessions and manages the devices and groups allocated to them (and any they add or import).                                                                                                 |
| Viewer          | Read-only, and only for allocated devices. Can be given vault access (read-only service panels use saved SSH logins).                                                                             |

Admins cannot demote, disable, reset the password, 2FA or vault access of, or delete the superuser.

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
2. An admin with an unlocked vault, or the superuser, opens **Users** and clicks **Give vault
   access**. A temporary master password is shown **once**. Hand it over privately.
3. At the first unlock the user must choose their own master password (it is checked against the
   master password policy and cannot equal the temporary one).

Resetting access (forgotten master password): only the **superuser** can click **Reset master
password** or **Remove vault access**. The old copy stops working immediately and that user's
unlocked sessions are locked. Without a designated superuser, a forgotten master password can only
be fixed after one is designated. The superuser's own access cannot be reset by anyone else, so
the superuser must keep their master password safe.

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
- **Admin / superuser reset:** Users → **Reset MFA**. The user enrols again at next sign-in.
  Admins cannot reset the superuser's 2FA; the superuser uses recovery codes or the e-mail link.
- **E-mail reset (optional):** when SMTP is set up (Settings → E-mail) and the user has an e-mail
  address, the sign-in page offers **Lost the authenticator? E-mail me a reset link** after the
  password step. The link is single-use, expires after 15 minutes, only its SHA-256 is stored, and
  at most 3 can be requested per hour. Opening it removes the authenticator and signs out all of
  that user's sessions; they sign in with their password and enrol again.

Everything except the e-mail link works without SMTP.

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
- **Vault:** the old master password keeps working **for admins**: the first time an admin unlocks
  with it, it becomes that admin's own master password. Operators and viewers need access given
  from Users (temporary password, changed at first unlock). When every admin has their own copy,
  retire the old shared password under Settings → **Old shared master password**.
- **Superuser:** designate one in Settings (yellow box) as soon as possible; without one, nobody
  can reset a forgotten master password.
- **Passwords:** both policies start at Moderate. Existing passwords that do not meet it are
  changed at next sign-in / unlock.
- **Recovery codes:** existing 2FA users have none yet. Each user should create them under Account
  security → **New recovery codes**.

### Docker image / Compose

```bash
cd ~/projects/PitikaConsole
git fetch && git checkout users-vault-access && git pull
docker compose -f deploy/docker-compose.yml up -d --build
docker compose -f deploy/docker-compose.yml ps   # pitikaconsole should be "healthy" / "running"
```

The data volume (`/data`) keeps the database and `auth.key`; the migration runs on start. Back up
first with `deploy/scripts/backup.sh` (see DEPLOY.md). Then, in the browser:

1. Sign in as an admin and unlock the vault with the **old** master password (it becomes yours).
2. Settings → designate the superuser (local admin + e-mail).
3. Users → **Give vault access** to each operator/viewer who needs saved credentials.
4. Settings → choose the password policies; optionally set up SMTP and press **Test**.
5. Each admin unlocks once with the old password (or is given access), then Settings → **Retire
   it**.
6. Everyone with 2FA: Account security → **New recovery codes**.
