# The all-in-one Docker image

One image holds the PitikaConsole web app and API server, the remote engine for RDP/VNC/Telnet and
the built-in HTTPS server. It is built from the root `Dockerfile`. The official image is published on Docker Hub as
**`theebjm/pitikaconsole`** (tags `1.4.1`, `1.4.0`, `1.3.1`, `1.3.0`, `1.2.1`, `1.2.0`, `1.1.0`, `1.0.0` and `latest`); the commands below are what the publisher
runs. To publish your own build, replace `theebjm` with your Docker Hub username. The Docker Hub
page text (short description and overview) lives in [DOCKERHUB.md](DOCKERHUB.md).

> **Status:** the Dockerfile, supervisor and health check have only been checked statically
> (tests in `tests/deploy`). The first real `docker build` / `docker run` on a real Docker host is the real
> test. Please send the output if any step fails.

## What's inside

| Part               | Where                                             | Notes                                                                                                                               |
| ------------------ | ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Server + web app   | `/app`                                            | Node 22 (official `node:22.22.2-alpine` image), runs as `node` (uid 1000)                                                           |
| Remote engine      | `/opt/guacamole`, `/opt/engine`                   | unmodified upstream guacd 1.6.0 with its own libraries (see below), on 127.0.0.1:4822 only                                          |
| Supervisor         | `/usr/local/lib/pitikaconsole/supervisor.mjs`     | under `tini`; starts and restarts both processes, forwards stop signals                                                             |
| Health check       | `/usr/local/lib/pitikaconsole/healthcheck.mjs`    | `/api/v1/health` over HTTPS **and** the engine port                                                                                 |
| smbclient          | Alpine `samba-client`                             | SMB recording storage                                                                                                               |
| Vulnerability scan | `/opt/nuclei/bin/nuclei`, `/opt/nuclei/templates` | Nuclei 3.11.1 + nuclei-templates 10.5.3 (MIT), SHA-256-checked at build time ([VULN_SCAN.md](VULN_SCAN.md))                         |
| Licences           | `/licenses`                                       | `pitikaconsole/` (`LICENSE`, `NOTICE`), `THIRD_PARTY_NOTICES.md`, the client's `LICENSE` / `NOTICE`, `nuclei/`, `nuclei-templates/` |
| Data               | `/data` (volume)                                  | `pitikaconsole.db`, `auth.key`, recordings, sealed certificate key                                                                  |

**Why the engine has its own libraries.** The official `guacamole/guacd:1.6.0` image is built on
Alpine 3.18 because FreeRDP 2 needs OpenSSL 1.1, which newer Alpine releases dropped. Node 22 images
are on newer Alpine. Instead of rebuilding the engine (slow, and an untested build), the Dockerfile
copies the engine together with the exact libraries it was built and tested with, plus that
image's own C library loader, and starts the engine through that loader. The engine only ever sees
its own libraries, and Node uses its own. The build stops with "engine libraries incomplete" if
anything is missing, and runs `guacd -v` in the final image, so a broken combination can't be
pushed by accident. If this approach ever fails on your machine, the fallback is to build the
engine from source on the runtime's Alpine; please send the build log first.

## Build

On the Docker host (amd64), in the repository:

```bash
cd ~/projects/PitikaConsole
git checkout main && git pull
docker build -t theebjm/pitikaconsole:1.4.1 --build-arg VERSION=1.4.1 .
```

The build needs about 2 GB of free disk space and a few minutes. If Docker Hub pulls fail with
`tls: bad record MAC` (seen on this VM before), use Google's mirror for the base images:

```bash
docker build -t theebjm/pitikaconsole:1.4.1 \
  --build-arg NODE_IMAGE=mirror.gcr.io/library/node:22.22.2-alpine \
  --build-arg ENGINE_IMAGE=mirror.gcr.io/guacamole/guacd:1.6.0 \
  --build-arg RUST_IMAGE=mirror.gcr.io/library/rust:1.100.1-alpine3.22 .
```

The build also downloads the Nuclei engine and the nuclei-templates release from github.com and
stops if either SHA-256 sum differs from the one pinned in the `Dockerfile` (`sha256sum: WARNING:
1 computed checksum did NOT match`). If that happens, don't change the sum; check the network
(the same "bad record MAC" corruption would cause it) and build again.

Optional: `--build-arg INCLUDE_CJK_FONTS=true` keeps the Chinese/Japanese/Korean fonts the upstream
engine image has (about +100 MB; only needed for CJK text in Telnet sessions).

## Run

```bash
docker run -d --name pitikaconsole --restart unless-stopped \
  -p 8443:8443 \
  -v pitika-data:/data \
  -e PITIKA_TLS_SAN=192.168.1.129 \
  theebjm/pitikaconsole:1.4.1

docker logs -f pitikaconsole         # "HTTPS on port 8443" and "Listening on host 127.0.0.1, port 4822"
docker ps                            # STATUS shows (healthy) after ~20 s
```

Open `https://192.168.1.129:8443` (or `https://localhost:8443` through the SSH tunnel). The browser
warns about the self-signed certificate until you trust it: user menu → HTTPS certificate →
**Download current certificate**, then follow the steps in [SETTINGS.md](SETTINGS.md). A fresh
volume starts the first-run wizard (admin account, 2FA, vault password).

Useful options:

| Option                                                                                                                                                                   | Meaning                                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------- |
| `-e PITIKA_TLS_SAN=ip,name`                                                                                                                                              | extra names/IPs for the self-signed certificate            |
| `-p 127.0.0.1:8443:8443`                                                                                                                                                 | localhost only (SSH-tunnel mode)                           |
| `-e PITIKA_HTTP_REDIRECT_PORT=8080 -p 8080:8080`                                                                                                                         | plain HTTP that redirects to HTTPS                         |
| `-e PITIKA_TLS_PUBLIC_PORT=443 -p 443:8443`                                                                                                                              | when the outside port isn't 8443                           |
| `-e PITIKA_VAULT_IDLE_MINUTES=30`                                                                                                                                        | default vault auto-lock (admins can change it in Settings) |
| `-v /srv/pitika-archive:/archive`                                                                                                                                        | "Folder on this server" recording storage                  |
| `--add-host host.docker.internal:host-gateway`                                                                                                                           | reach services on the Docker host itself                   |
| `--read-only --tmpfs /tmp --tmpfs /var/cache/samba:uid=1000 --tmpfs /var/lib/samba:uid=1000 --tmpfs /run/samba:uid=1000 --cap-drop ALL --security-opt no-new-privileges` | hardening (what Compose uses)                              |

Inside the container `127.0.0.1` is the container itself; devices on the Docker host must use the
host's LAN IP or `host.docker.internal`. A fresh install starts with 2FA required for every
account (the server listens beyond loopback); the superuser can relax it in Settings →
Two-factor authentication.

## Push to Docker Hub

```bash
docker login -u theebjm         # use an access token from hub.docker.com → Account settings → Personal access tokens
docker tag theebjm/pitikaconsole:1.4.1 theebjm/pitikaconsole:latest
docker push theebjm/pitikaconsole:1.4.1
docker push theebjm/pitikaconsole:latest
```

Before making the repository public:

- ~~Fill in the contact line of the written offer in `THIRD_PARTY_NOTICES.md`~~ Done: requests go
  to bhaskarmudoi.bjm@gmail.com (also shown in Help → About with https://github.com/thebjm).
- ~~Choose the licence for PitikaConsole's own code~~ Done: Apache-2.0 (`LICENSE`, `NOTICE`; in
  the image at `/licenses/pitikaconsole/`, label `org.opencontainers.image.licenses`).
- Never build from a folder that contains real data: `.dockerignore` keeps `data/`, `*.key`,
  `.env` and recordings out, and the build deletes `data/` from the package, but check
  `docker run --rm --entrypoint ls <image> -la /app /data` once anyway.

### arm64 (Raspberry Pi 4/5, Apple silicon servers) — optional

Both base images are published for `linux/amd64` and `linux/arm64`, and the Dockerfile has no
architecture-specific lines (the engine loader name is detected during the build). Build both
platforms with buildx and push in one go:

```bash
docker buildx create --name pitika --use        # once
docker buildx build --platform linux/amd64,linux/arm64 \
  -t theebjm/pitikaconsole:1.4.1 -t theebjm/pitikaconsole:latest --push .
```

On an amd64 host the arm64 half runs under QEMU emulation (install it once with
`docker run --privileged --rm tonistiigi/binfmt --install arm64`) and is slow. Not tested yet.

## Upgrade

```bash
docker pull theebjm/pitikaconsole:0.2.0       # or build the new version
docker stop pitikaconsole && docker rm pitikaconsole
docker run -d --name pitikaconsole ... theebjm/pitikaconsole:0.2.0   # same options as before
```

Everything lives on the `pitika-data` volume; database migrations run on start. Unlock the vault
after every start. Back up first (below).

## Backup and restore

The container must be stopped for a consistent SQLite copy:

```bash
docker stop pitikaconsole
docker run --rm -v pitika-data:/data:ro -v "$PWD":/backup alpine:3.20 \
  tar czf /backup/pitika-data-$(date +%Y%m%d-%H%M).tar.gz -C /data .
docker start pitikaconsole
```

Restore into an empty volume:

```bash
docker volume create pitika-data
docker run --rm -v pitika-data:/data -v "$PWD":/backup alpine:3.20 \
  sh -c 'tar xzf /backup/pitika-data-<time>.tar.gz -C /data && chown -R 1000:1000 /data'
```

The archive holds `pitikaconsole.db` and `auth.key` together; one is useless without the other, and
together they reveal the LDAP bind password and the HTTPS key. Keep it private. Saved credentials
also need your vault master password, which is never stored.

With Docker Compose use `deploy/scripts/backup.sh` / `restore.sh` instead (see DEPLOY.md).
