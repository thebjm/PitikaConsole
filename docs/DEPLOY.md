# Deploying PitikaConsole with Docker Compose

This guide runs PitikaConsole on one Linux host (the examples use a host called `pitika-host` at 192.168.1.129). Compose
builds and runs the same all-in-one image as `docker build .` ([DOCKER_IMAGE.md](DOCKER_IMAGE.md)):

| Service         | What it does                                                                                                         | Reachable from                                                      |
| --------------- | -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `pitikaconsole` | web app + API server + remote engine (RDP/VNC/Telnet) + built-in HTTPS, uid 1000, read-only root FS, no capabilities | port 8443 on `127.0.0.1` by default; the LAN only if you turn it on |
| `init`          | one-shot helper that makes the data/recordings volumes writable for uid 1000, then exits                             | nothing (no network)                                                |

The remote engine listens on 127.0.0.1 inside the container and is never published.

Data lives in Docker volumes: `pitikaconsole_pitika-data` (SQLite database + `auth.key` + staged SSH
recordings + the sealed HTTPS key) and `pitikaconsole_pitika-recordings` (RDP/VNC/Telnet
recordings). Database migrations run automatically every time the server starts.

> The Compose stack replaces the dev setup (`pnpm dev` API on 8080 + vite on 5174 + the standalone
> engine container). Run one or the other, not both.

## Upgrading from the earlier Compose layout (server + engine + Caddy)

Your volumes, database, `auth.key`, users, devices and recordings are kept. In the repository:

```bash
cd ~/projects/PitikaConsole
git checkout main && git pull
docker compose -f deploy/docker-compose.yml up -d --build --remove-orphans
docker compose -f deploy/docker-compose.yml ps -a        # init: Exited (0); pitikaconsole: Up (healthy)
docker volume ls | grep pitikaconsole_caddy              # optional clean-up of the old Caddy volumes:
docker volume rm pitikaconsole_caddy-data pitikaconsole_caddy-config
```

- `--remove-orphans` removes the old `server`, `engine` and `caddy` containers.
- Your existing `deploy/.env` keeps working: `PITIKA_BIND_ADDRESS` and `PITIKA_HTTPS_PORT` are the
  same, and the old `PITIKA_SITE_ADDRESS` is used for the certificate names if `PITIKA_TLS_SAN`
  isn't set. `PITIKA_DEFAULT_SNI` is no longer needed. New files should use
  `PITIKA_TLS_SAN=192.168.1.129` (see `deploy/.env.example`).
- The certificate changes: Caddy's root certificate (`pitika-root.crt`) no longer applies. Trust the
  new one once per device (section 4). You can remove the old "Caddy Local Authority" entry from
  the Windows/Android trust store.
- Unlock the vault after the restart, as always.

## 1. Prerequisites

- Docker Engine with Compose v2 (`docker compose version`).
- Your user can run Docker without sudo (`groups` shows `docker`).
- Port 8443 is free on the host: `ss -ltnp | grep 8443` prints nothing. To use another port set
  `PITIKA_HTTPS_PORT` in `deploy/.env`.
- Your user id is 1000 (`id -u`). If not, the archive folder (step 2) must be made writable for uid
  1000 (`sudo chown 1000:1000 /srv/pitika-archive`), because PitikaConsole runs as uid 1000.

## 2. First start

```bash
cd ~/projects/PitikaConsole
git checkout main && git pull

# Stop the dev setup first: Ctrl+C the dev API and vite. The standalone engine container from dev
# is not needed any more (`docker ps` shows its name); removing it is optional but frees memory.

cp deploy/.env.example deploy/.env      # defaults = localhost only (mode A below)
sudo mkdir -p /srv/pitika-archive && sudo chown "$(id -u):$(id -g)" /srv/pitika-archive   # optional "Folder on this server" recording target
sed -i 's|^PITIKA_ARCHIVE_DIR=.*|PITIKA_ARCHIVE_DIR=/srv/pitika-archive|' deploy/.env

docker compose -f deploy/docker-compose.yml build
```

If you want to keep your existing dev devices, users, credentials and recordings, do **step 3 now**,
before the first `up`. Otherwise start it:

```bash
docker compose -f deploy/docker-compose.yml up -d
docker compose -f deploy/docker-compose.yml ps -a     # init: Exited (0); pitikaconsole: Up (healthy)
docker compose -f deploy/docker-compose.yml logs -f pitikaconsole
```

A fresh install opens the first-run setup wizard (create the admin, enrol 2FA, set the vault password).

## 3. Bring over your dev data (optional)

The dev install keeps everything in `apps/server/data/` (`pitikaconsole.db` + `auth.key` + `recordings/`).
With the dev API stopped and the stack not yet started:

```bash
bash deploy/scripts/import-dev-data.sh --remote-recordings ~/pitika-recordings
docker compose -f deploy/docker-compose.yml up -d
```

- The script refuses to run while PitikaConsole or anything on `127.0.0.1:8080` is running, and
  refuses to overwrite an existing database in the volume unless you add `--force` (the old files are
  then kept inside the volume under `import-backup-<time>/`).
- Leave out `--remote-recordings ...` if you never set up the RDP recording folder.
- Sign in with the same accounts and unlock the vault with the same vault master password.

After the move, check these on the Recordings page and in your devices:

- **Recording storage set to a host folder** (for example `/srv/pitika-archive`): inside the
  container only `/archive` exists. Choose "Folder on this server", type `/archive` (or a sub-folder),
  Test, Save. Recordings already saved in the old folder show "file is missing" until you also mount
  that folder at the same path — create `deploy/docker-compose.override.yml`:

  ```yaml
  services:
    pitikaconsole:
      volumes:
        - /srv/pitika-archive:/srv/pitika-archive
  ```

  and from then on run Compose with both files:
  `docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.override.yml up -d`
  (the override file is git-ignored). Skip this if you don't need the old recordings.

- **SFTP and SMB targets** keep working as before (smbclient is built into the image).
- **Devices that point at `127.0.0.1` or `localhost`** (for example the test nginx web connection on
  `http://127.0.0.1:8081/`): inside a container that address is the container itself. Change them to
  the host's LAN IP (`192.168.1.129`) or to `host.docker.internal`. RDP/VNC targets already use LAN IPs.
- **Discovery scans** now run from the container's network; LAN ranges are reached through Docker's
  NAT exactly like other outbound connections.
- **Vulnerability scans** (user menu → Vulnerability scan) work out of the box: the Nuclei engine
  and a pinned set of checks are inside the image, and nothing is downloaded at runtime. Updated
  checks are kept in the `pitika-data` volume (`/data/vulnscan`). See [VULN_SCAN.md](VULN_SCAN.md).

## 4. Open it

### Mode A — localhost only, through an SSH tunnel (default)

Nothing is reachable from the LAN. From your PC (Git Bash):

```bash
ssh -L 8443:localhost:8443 admin@192.168.1.129
```

Then open **https://localhost:8443** on your PC.

### Mode B — LAN access over HTTPS

Edit `deploy/.env`: comment out the mode-A lines and use

```ini
PITIKA_BIND_ADDRESS=0.0.0.0
PITIKA_HTTPS_PORT=8443
PITIKA_TLS_SAN=192.168.1.129
```

then `docker compose -f deploy/docker-compose.yml up -d` and open **https://192.168.1.129:8443**.
Changing `PITIKA_TLS_SAN` makes a new self-signed certificate on the next start (trust it again).

- A fresh install starts with 2FA **required for every account** (PitikaConsole treats the
  container as exposed in both modes). The superuser can change this later in Settings →
  **Two-factor authentication** (see [USERS_AND_ACCESS.md](USERS_AND_ACCESS.md#two-factor-authentication-policy));
  the page warns when people could sign in from the network with only a password.
- Only port 8443 is published.
- If a host firewall is on: `sudo ufw allow 8443/tcp` (only if you use ufw).

**Phones on Wi-Fi and VMware NAT.** If the host is a VMware VM on a NAT network, a phone on
your Wi-Fi cannot reach the VM's NAT address (192.168.1.129 in these examples) directly. Pick one:

1. **Bridged networking** (simplest for many devices): VMware → VM Settings → Network Adapter →
   _Bridged_. The VM gets an address on your real LAN (check with `ip -4 addr`); add that address to
   `PITIKA_TLS_SAN`. SSH tunnels and RDP targets that used 192.168.1.129 need the new address.
2. **NAT port forward** (VM keeps its address): VMware Workstation → Edit → Virtual Network Editor →
   VMnet8 (NAT) → NAT Settings → Port Forwarding → Add: host port 8443, TCP, VM IP 192.168.1.129,
   VM port 8443. Phones then use `https://<your PC's LAN IP>:8443`; add that IP to `PITIKA_TLS_SAN`
   (comma-separated, e.g. `192.168.1.129,192.168.1.20`). Allow port 8443 in the Windows firewall on
   your PC.

### Trust the certificate (once per device)

PitikaConsole makes a self-signed certificate on first start (names: localhost, 127.0.0.1 and
`PITIKA_TLS_SAN`). Get it from **user menu → HTTPS certificate → Download current certificate**
(after accepting the browser warning once), or from the host:

```bash
curl -k https://localhost:8443/api/v1/tls/certificate.pem -o pitikaconsole.crt
```

- **Windows (your PC):** double-click → Install Certificate → Local Machine → "Place all certificates in
  the following store" → **Trusted Root Certification Authorities**. Or in an Administrator prompt:
  `certutil -addstore -f Root pitikaconsole.crt`. Restart the browser.
- **Android:** Settings → Security (or Security & privacy) → More security settings → Encryption &
  credentials → Install a certificate → **CA certificate** → pick the file.
- **Firefox** has its own store: Settings → Privacy & Security → Certificates → View Certificates →
  Authorities → Import.

You can also upload a certificate from your own CA or a public one under user menu → HTTPS
certificate (PEM or .pfx); it takes effect without a restart. Details: [SETTINGS.md](SETTINGS.md).

Once the certificate is trusted, the app can be installed as a PWA (Chrome → Install).

## 5. Day-to-day

```bash
# status, logs
docker compose -f deploy/docker-compose.yml ps
docker compose -f deploy/docker-compose.yml logs -f pitikaconsole

# update to the latest main (migrations run automatically)
git pull && docker compose -f deploy/docker-compose.yml up -d --build

# stop / start (unlock the vault after every start)
docker compose -f deploy/docker-compose.yml stop
docker compose -f deploy/docker-compose.yml up -d
```

`docker compose ... down` removes the containers but keeps the volumes. **Never** add `-v` to `down`
unless you mean to delete the database, `auth.key` and recordings.

The container restarts automatically (`restart: unless-stopped`) after a host reboot, and inside it
the supervisor restarts the server or the engine if either one crashes. The image's health check
covers both.

## 6. Backup and restore

```bash
bash deploy/scripts/backup.sh                       # -> ./backups/pitika-data-<time>.tar.gz
bash deploy/scripts/backup.sh --with-recordings     # also the RDP/VNC/Telnet recordings volume
bash deploy/scripts/restore.sh ./backups/pitika-data-<time>.tar.gz --force
```

- `backup.sh` stops PitikaConsole for a few seconds so SQLite is copied consistently, then starts it
  again (unlock the vault afterwards). `--no-stop` skips that.
- The archive holds `pitikaconsole.db` and `auth.key` together; one is useless without the other, and
  together they also unlock the LDAP bind password and the HTTPS private key. Keep it private (it is
  written with mode 600). Restoring still needs your vault master password, which is never stored
  anywhere — losing it means the saved credentials cannot be decrypted.
- Recordings already moved to SFTP/SMB/archive targets are not in these archives; back those up where
  they live.

## 7. Troubleshooting

| Problem                                                                    | Fix                                                                                                                                                                                                                                                                                                                                                                              |
| -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pull fails with `tls: bad record MAC` (seen on this VM before)             | Pull the base images from Google's mirror and retag them, then build without pulling (commands below).                                                                                                                                                                                                                                                                           |
| Build stops with `engine libraries incomplete`                             | The engine's library set didn't resolve. Send the build log; don't push that image.                                                                                                                                                                                                                                                                                              |
| `port is already allocated` / `address already in use` on 8443             | `ss -ltnp \| grep 8443` shows who has it (the old `caddy` container? run `up -d --remove-orphans`). Or pick another port: `PITIKA_HTTPS_PORT=9443` in `deploy/.env` (and in the tunnel command).                                                                                                                                                                                 |
| `init` exits with an error                                                 | `docker compose -f deploy/docker-compose.yml logs init`. Usually the archive folder is on a filesystem that refuses `chown` (some NAS mounts); point `PITIKA_ARCHIVE_DIR` at a local folder.                                                                                                                                                                                     |
| Browser shows a certificate warning                                        | Trust the certificate (section 4). Opening by an IP or name that isn't in the certificate? Add it to `PITIKA_TLS_SAN` and `up -d` (a new certificate is made; trust it again).                                                                                                                                                                                                   |
| Blank page or "connection refused" on https://localhost:8443               | Is the tunnel running? Is the container healthy (`ps`)? `logs pitikaconsole` shows config errors on start.                                                                                                                                                                                                                                                                       |
| RDP/VNC says the remote engine is unreachable                              | `docker compose ... logs pitikaconsole \| grep -i -e supervisor -e guacd` — the supervisor restarts the engine and logs why it stopped.                                                                                                                                                                                                                                          |
| "Folder on this server" says it cannot write                               | Inside the container only `/archive` is writable for this. Check `PITIKA_ARCHIVE_DIR` and that the host folder is owned by uid 1000.                                                                                                                                                                                                                                             |
| RDP recordings stay "waiting"                                              | `docker compose ... exec pitikaconsole ls -la /recordings` — files should be owned by 1000. Re-run `docker compose ... up -d` (init fixes ownership).                                                                                                                                                                                                                            |
| A device on `127.0.0.1` no longer connects                                 | Use the host's LAN IP or `host.docker.internal` (section 3).                                                                                                                                                                                                                                                                                                                     |
| RDP always fails with "Security negotiation failed (wrong security type?)" | Fixed in this version: the engine now gets a writable home folder under `/tmp`. On images before this fix, the log shows `home directory ("/home/node") ... Read-only file system`; work around it by adding `HOME: /tmp` to the `pitikaconsole` service's `environment`. If it still fails, check the Security option on the connection and that the PC accepts Remote Desktop. |

Pull through Google's mirror (run once, then build):

```bash
for img in library/node:22.22.2-alpine guacamole/guacd:1.6.0; do
  docker pull "mirror.gcr.io/$img" && docker tag "mirror.gcr.io/$img" "${img#library/}"
done
docker compose -f deploy/docker-compose.yml build --pull=false
docker compose -f deploy/docker-compose.yml up -d --pull never
```

(`mirror.gcr.io` only caches popular images; if one is missing there, retry the plain `docker pull`
a few times, or see the VMware networking notes in section 4 — switching the VM's network adapter
to bridged or the NIC type to `vmxnet3` has helped with this error.)

## What has and hasn't been tested

The Compose file, Dockerfile, supervisor, health check and scripts were checked statically (YAML
structure, deploy tests, `node --check`, `bash -n`). The server's built-in HTTPS was started and
checked locally (health over HTTPS, redirect, certificate names). The image itself has **not yet
been built or run on a real Docker host**; the first run on a real Docker host is the real test.

The Nuclei stage of the Dockerfile was checked by running its download/verify/copy script outside
Docker with the real 3.11.1 engine and 10.5.3 templates archives (checksums matched, the expected
folders were copied); the image build itself still hasn't run.
