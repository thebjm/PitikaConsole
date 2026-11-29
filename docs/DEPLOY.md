# Deploying PitikaConsole with Docker Compose

This guide runs the whole stack on one Linux host (written for `nmsserver`, 192.168.77.129):

| Service  | What it does                                                                              | Reachable from                                               |
| -------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `caddy`  | HTTPS front door with its own local certificate authority (`tls internal`)                | `127.0.0.1:8443` by default; the LAN only if you turn it on  |
| `server` | PitikaConsole API + web app, runs as uid 1000 on a read-only root FS with no capabilities | Caddy only (private `edge` network)                          |
| `guacd`  | Apache guacd 1.6.0 for RDP/VNC/Telnet, runs as uid 1000                                   | the server only (private `backend` network, never published) |
| `init`   | one-shot helper that makes the data/recordings volumes writable for uid 1000, then exits  | nothing (no network)                                         |

Data lives in Docker volumes: `pitikaconsole_pitika-data` (SQLite database + `auth.key` + staged
SSH recordings) and `pitikaconsole_pitika-recordings` (RDP/VNC/Telnet recordings, shared by guacd and
the server). Database migrations run automatically every time the server starts.

> The Compose stack replaces the dev setup (`pnpm dev` API on 8080 + vite on 5174 + the standalone
> `pitika-guacd` container). Run one or the other, not both.

## 1. Prerequisites

- Docker Engine with Compose v2 (`docker compose version`). nmsserver has Docker 29.8.1 / Compose v5.5.1.
- Your user can run Docker without sudo (`groups` shows `docker`).
- Port 8443 is free on the host: `ss -ltnp | grep 8443` prints nothing. To use another port set
  `PITIKA_HTTPS_PORT` in `deploy/.env`.
- Your user id is 1000 (`id -u`). If not, the archive folder (step 2) must be made writable for uid
  1000 (`sudo chown 1000:1000 ~/pitika-archive`), because the server runs as uid 1000.

## 2. First start

```bash
cd ~/projects/PitikaConsole
git checkout main && git pull

# Stop the dev setup first: Ctrl+C the dev API and vite. The standalone guacd is not needed any more
# (Compose runs its own); removing it is optional but frees memory:
docker rm -f pitika-guacd

cp deploy/.env.example deploy/.env      # defaults = localhost only (mode A below)
mkdir -p ~/pitika-archive               # optional "Folder on this server" recording target
sed -i 's|^PITIKA_ARCHIVE_DIR=.*|PITIKA_ARCHIVE_DIR=/home/nmsadmin/pitika-archive|' deploy/.env

docker compose -f deploy/docker-compose.yml build
```

If you want to keep your existing devices, users, credentials and recordings, do **step 3 now**,
before the first `up`. Otherwise start it:

```bash
docker compose -f deploy/docker-compose.yml up -d
docker compose -f deploy/docker-compose.yml ps -a     # init: Exited (0); server: healthy; guacd, caddy: Up
docker compose -f deploy/docker-compose.yml logs -f server
```

A fresh install opens the first-run setup wizard (create the admin, enrol 2FA, set the vault password).

## 3. Bring over your dev data (optional)

The dev install keeps everything in `apps/server/data/` (`pitikaconsole.db` + `auth.key` + `recordings/`).
With the dev API stopped and the stack not yet started:

```bash
bash deploy/scripts/import-dev-data.sh --guac-recordings ~/pitika-recordings
docker compose -f deploy/docker-compose.yml up -d
```

- The script refuses to run while the Compose server or anything on `127.0.0.1:8080` is running, and
  refuses to overwrite an existing database in the volume unless you add `--force` (the old files are
  then kept inside the volume under `import-backup-<time>/`).
- Leave out `--guac-recordings ...` if you never set up the RDP recording folder.
- Sign in with the same accounts and unlock the vault with the same vault master password.

After the move, check these on the Recordings page and in your devices:

- **Recording storage set to a host folder** (for example `/home/nmsadmin/pitika-archive`): inside the
  container only `/archive` exists. Choose "Folder on this server", type `/archive` (or a sub-folder),
  Test, Save. Recordings already saved in the old folder show "file is missing" until you also mount
  that folder at the same path — create `deploy/docker-compose.override.yml`:

  ```yaml
  services:
    server:
      volumes:
        - /home/nmsadmin/pitika-archive:/home/nmsadmin/pitika-archive
  ```

  and from then on run Compose with both files:
  `docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.override.yml up -d`
  (the override file is git-ignored). Skip this if you don't need the old recordings.

- **SFTP and SMB targets** keep working as before (smbclient is built into the image, no
  `apt install` needed).
- **Devices that point at `127.0.0.1` or `localhost`** (for example the test nginx web connection on
  `http://127.0.0.1:8081/`): inside a container that address is the container itself. Change them to
  the host's LAN IP (`192.168.77.129`) or to `host.docker.internal`. RDP/VNC targets already use LAN IPs.
- **Discovery scans** now run from the container's network; LAN ranges such as `192.168.77.0/24` and
  `10.10.9.0/24` are reached through Docker's NAT exactly like other outbound connections.

## 4. Open it

### Mode A — localhost only, through an SSH tunnel (default)

Nothing is reachable from the LAN. From FOX-PC (Git Bash):

```bash
ssh -L 8443:localhost:8443 nmsadmin@192.168.77.129
```

Then open **https://localhost:8443** on FOX-PC.

### Mode B — LAN access over HTTPS

Edit `deploy/.env`: comment out the four mode-A lines and use

```ini
PITIKA_BIND_ADDRESS=0.0.0.0
PITIKA_HTTPS_PORT=8443
PITIKA_SITE_ADDRESS=localhost, 192.168.77.129
PITIKA_DEFAULT_SNI=192.168.77.129
```

then `docker compose -f deploy/docker-compose.yml up -d` and open **https://192.168.77.129:8443**.

- Every account must use 2FA. (The server inside the container always listens on the container's
  network, so PitikaConsole already treats the Compose stack as exposed and requires 2FA for every
  account in both modes; admins already have it.)
- Only Caddy's port is published. guacd and the server stay on private Docker networks.
- If a host firewall is on: `sudo ufw allow 8443/tcp` (only if you use ufw).

**Phones on Wi-Fi and VMware NAT.** nmsserver is a VMware VM on a NAT network (192.168.77.x), so a
phone on your Wi-Fi cannot reach 192.168.77.129 directly. Pick one:

1. **Bridged networking** (simplest for many devices): VMware → VM Settings → Network Adapter →
   _Bridged_. The VM gets an address on your real LAN (check with `ip -4 addr`); put that address in
   `PITIKA_SITE_ADDRESS` / `PITIKA_DEFAULT_SNI` instead of 192.168.77.129. SSH tunnels and RDP targets
   that used 192.168.77.129 need the new address.
2. **NAT port forward** (VM keeps its address): VMware Workstation → Edit → Virtual Network Editor →
   VMnet8 (NAT) → NAT Settings → Port Forwarding → Add: host port 8443, TCP, VM IP 192.168.77.129,
   VM port 8443. Phones then use `https://<FOX-PC's LAN IP>:8443`; add that IP to
   `PITIKA_SITE_ADDRESS` and make it the `PITIKA_DEFAULT_SNI` (only one IP can be the default, so pick
   the address the phones use). Allow port 8443 in the Windows firewall on FOX-PC.

### Trust Caddy's certificate (once per device)

Caddy signs the site with its own root certificate, so browsers warn until they trust it. Export it:

```bash
docker compose -f deploy/docker-compose.yml cp caddy:/data/caddy/pki/authorities/local/root.crt ./pitika-root.crt
```

Copy `pitika-root.crt` to each device (for example `scp nmsadmin@192.168.77.129:~/projects/PitikaConsole/pitika-root.crt .`).

- **Windows (FOX-PC):** double-click → Install Certificate → Local Machine → "Place all certificates in
  the following store" → **Trusted Root Certification Authorities**. Or in an Administrator prompt:
  `certutil -addstore -f Root pitika-root.crt`. Restart the browser.
- **Android:** Settings → Security (or Security & privacy) → More security settings → Encryption &
  credentials → Install a certificate → **CA certificate** → pick the file. Chrome then trusts it.
- **Firefox** has its own store: Settings → Privacy & Security → Certificates → View Certificates →
  Authorities → Import.

The root stays the same as long as the `caddy-data` volume exists. If you change the site address,
Caddy issues new leaf certificates from the same root; no re-import needed.

Once the certificate is trusted, the app can be installed as a PWA (Chrome → Install).

## 5. Day-to-day

```bash
# status, logs
docker compose -f deploy/docker-compose.yml ps
docker compose -f deploy/docker-compose.yml logs -f server        # or guacd / caddy

# update to the latest main (migrations run automatically)
git pull && docker compose -f deploy/docker-compose.yml up -d --build

# stop / start (unlock the vault after every server start)
docker compose -f deploy/docker-compose.yml stop
docker compose -f deploy/docker-compose.yml up -d
```

`docker compose ... down` removes the containers but keeps the volumes. **Never** add `-v` to `down`
unless you mean to delete the database, `auth.key` and recordings.

All services restart automatically (`restart: unless-stopped`) after a crash or a host reboot.
The server has a health check on `/api/v1/health`; Caddy waits until it is healthy.

## 6. Backup and restore

```bash
bash deploy/scripts/backup.sh                       # -> ./backups/pitika-data-<time>.tar.gz
bash deploy/scripts/backup.sh --with-recordings     # also the RDP/VNC/Telnet recordings volume
bash deploy/scripts/restore.sh ./backups/pitika-data-<time>.tar.gz --force
```

- `backup.sh` stops the server for a few seconds so SQLite is copied consistently, then starts it again
  (unlock the vault afterwards). `--no-stop` skips that.
- The archive holds `pitikaconsole.db` and `auth.key` together; one is useless without the other. Keep it
  private (it is written with mode 600). Restoring still needs your vault master password, which is
  never stored anywhere — losing it means the saved credentials cannot be decrypted.
- Recordings already moved to SFTP/SMB/archive targets are not in these archives; back those up where
  they live.

## 7. Troubleshooting

| Problem                                                        | Fix                                                                                                                                                                                          |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pull fails with `tls: bad record MAC` (seen on this VM before) | Pull each image from Google's mirror and retag it, then build without pulling (commands below).                                                                                              |
| `port is already allocated` / `address already in use` on 8443 | `ss -ltnp \| grep 8443` shows who has it. Pick another port: `PITIKA_HTTPS_PORT=9443` in `deploy/.env` (and in the tunnel command).                                                          |
| `init` exits with an error                                     | `docker compose -f deploy/docker-compose.yml logs init`. Usually the archive folder is on a filesystem that refuses `chown` (some NAS mounts); point `PITIKA_ARCHIVE_DIR` at a local folder. |
| Browser shows a certificate warning                            | Import `pitika-root.crt` (section 4). Opening by IP? `PITIKA_DEFAULT_SNI` must be that IP and the IP must be in `PITIKA_SITE_ADDRESS`; then `docker compose ... up -d`.                      |
| Blank page or "connection refused" on https://localhost:8443   | Is the tunnel running? Is the server healthy (`ps`)? `logs server` shows config errors on start.                                                                                             |
| "Folder on this server" says it cannot write                   | Inside the container only `/archive` is writable for this. Check `PITIKA_ARCHIVE_DIR` and that the host folder is owned by uid 1000.                                                         |
| RDP recordings stay "waiting"                                  | `docker compose ... exec guacd ls -la /recordings` — files should be owned by 1000. Re-run `docker compose ... up -d` (init fixes ownership).                                                |
| A device on `127.0.0.1` no longer connects                     | Use the host's LAN IP or `host.docker.internal` (section 3).                                                                                                                                 |

Pull through Google's mirror (run once, then build):

```bash
for img in library/node:22.22.2-alpine guacamole/guacd:1.6.0 library/caddy:2.11.9-alpine; do
  docker pull "mirror.gcr.io/$img" && docker tag "mirror.gcr.io/$img" "${img#library/}"
done
docker compose -f deploy/docker-compose.yml build --pull=false
docker compose -f deploy/docker-compose.yml up -d --pull never
```

(`mirror.gcr.io` only caches popular images; if one is missing there, retry the plain `docker pull`
a few times, or see the VMware networking notes in section 4 — switching the VM's network adapter
to bridged or the NIC type to `vmxnet3` has helped with this error.)

## What has and hasn't been tested

The Compose file, Dockerfile, Caddyfile and scripts were checked statically (YAML structure, deploy
tests, `bash -n`, shellcheck, and the scripts' logic against a fake `docker`). They have **not yet been
run on a real Docker host**; the first run on nmsserver is the real test.
