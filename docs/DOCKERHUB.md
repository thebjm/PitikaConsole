# Docker Hub page text

Text for the Docker Hub repository page of [theebjm/pitikaconsole](https://hub.docker.com/r/theebjm/pitikaconsole).
Paste it in on hub.docker.com → Repositories → pitikaconsole → General (edit the description).

## Short description

Paste into "Short description" (maximum 100 characters):

```text
Self-hosted remote access hub: SSH, RDP, VNC, Telnet, web UIs and services in one browser tab.
```

## Repository overview

Paste everything between the two lines below into "Repository overview".

<!-- BEGIN DOCKER HUB OVERVIEW -->

<p align="center"><img src="https://raw.githubusercontent.com/thebjm/PitikaConsole/main/docs/assets/logo.svg" alt="PitikaConsole" width="480"></p>

# PitikaConsole

A self-hosted, local-first remote access hub. One browser tab holds an inventory of your servers, PCs, NAS boxes, routers and IoT devices, and opens **SSH, RDP, VNC, Telnet, device web UIs and service controls** as sub-tabs. No cloud services: every connection goes from your PitikaConsole server straight to your devices.

> **Only use PitikaConsole for devices you own or are authorised to manage.**

## Features

- **SSH** terminal tabs with SFTP file browser, jump host, host-key trust on first use
- **RDP, VNC and Telnet** in the browser through **PitikaEngine**, PitikaConsole's own remote-display engine: clipboard (text and pictures on RDP), RDP file transfer drive, RDP sound, admin console session, session recording, compressed screen updates, special-keys bar and touch keyboard. The older Classic engine stays available per connection
- **Web tabs** for router/NAS/printer UIs through a built-in reverse proxy (only saved addresses)
- **Services**: Linux systemd, Windows services (SSH or WinRM) and Docker containers, with live logs
- **Encrypted vault** (Argon2id + XChaCha20-Poly1305), a master password per user
- **Sign-in security**: 2FA (TOTP) with recovery codes, roles admin/operator/viewer, superuser, AD/LDAP login
- **Device access** per user and group, append-only **audit log** with CSV/JSON/Excel/syslog/CEF export
- **Network discovery**, importers (CSV, OpenSSH, mRemoteNG, Remmina, PuTTY), **session recording** to local, SFTP or SMB storage
- **Vulnerability scanning** of your own hosts with the bundled open-source Nuclei engine
- **Status and alerts**: a green/red dot for every service (SSH, RDP, HTTPS, WinRM, Docker…), a Notifications bell when something goes down or comes back, optional alert e-mails, and Ignore/Resume for noisy services
- Built-in **HTTPS** (self-signed or your own certificate), organisation logo/branding, installable PWA, phone layout, resizable device list with a Devices / Web UI / RDP / VNC / SSH / Telnet strip and a pin for auto-hide

Everything runs in **one container**: the web app, PitikaEngine, the Classic engine and HTTPS.

## Quick start

```bash
docker run -d --name pitikaconsole --restart unless-stopped \
  -p 8443:8443 \
  -v pitika-data:/data \
  -e PITIKA_TLS_SAN=192.168.1.50 \
  theebjm/pitikaconsole:latest
```

Replace `192.168.1.50` with your server's LAN IP, then open `https://192.168.1.50:8443`. The first visit starts the setup wizard (admin account, 2FA, vault password). Your browser warns about the self-signed certificate until you trust it or upload your own (user menu → HTTPS certificate).

Useful options:

| Option                                           | Meaning                                         |
| ------------------------------------------------ | ----------------------------------------------- |
| `-p 127.0.0.1:8443:8443`                         | localhost only (use with an SSH tunnel)         |
| `-e PITIKA_TLS_SAN=ip,name`                      | extra IPs/names for the self-signed certificate |
| `-e PITIKA_HTTP_REDIRECT_PORT=8080 -p 8080:8080` | plain HTTP that redirects to HTTPS              |
| `-v /srv/pitika-archive:/archive`                | folder on the host for session recordings       |
| `--add-host host.docker.internal:host-gateway`   | reach services on the Docker host itself        |

All data (database, keys, certificates, recordings) lives in the `/data` volume. Back it up as a whole. Inside the container, `127.0.0.1` is the container itself, so add devices on the Docker host by their LAN IP or `host.docker.internal`.

Docker Compose file, backup/restore scripts and full guides: **https://github.com/thebjm/PitikaConsole** (see `docs/DEPLOY.md` and `docs/DOCKER_IMAGE.md`).

## Tags

- `1.4.1`: device web UIs that refused to open in a tab now work (single-page apps, frame-busting and framed-check logon pages, very large script bundles, Dojo history alerts); company logo as the Welcome background
- `1.4.0`: PitikaEngine, our own engine for RDP, VNC and Telnet, now the default for new connections (recording, RDP file drive, picture clipboard, sound, admin console session, much lighter bandwidth); existing connections keep the Classic engine
- `1.3.1`: device-list icon strip (Devices, Web UI, RDP, VNC, SSH, Telnet; one click opens a connection), pin button with auto-hide, collapsed groups kept after a reload
- `1.3.0`: up/down dots for every service, Notifications bell, e-mail alerts with Ignore/Resume (admin Alerts page), resizable devices sidebar, empty-tabs watermark with Alt+Shift+H to reopen Welcome
- `1.2.1`: redesigned Welcome page (feature overview, Getting started, PitikaConsole watermark)
- `1.2.0`: more RDP display, performance and clipboard options, VNC clipboard encoding, "Forgot password?" by e-mail for local accounts
- `1.1.0`: per-connection "Sign in with" (shared, AD pass-through, personal, ask), personal vaults, vault recovery key, RDP fix for the single image
- `1.0.0`: 2FA policy (required / optional / off), delete user, patched base image
- `0.1.0`: first release (image retired)
- `latest`: newest release

Platform: `linux/amd64`.

## Licence

PitikaConsole is © 2026–2027 Bhaskar J Mudoi and licensed under the **Apache License 2.0**. The PitikaConsole name and logo are not covered by the licence.

The image also contains third-party open-source software under its own licences (Apache-2.0, MIT, GPL and others), including the Classic remote desktop engine, the IronRDP library used by PitikaEngine and the Nuclei scanner. Licence texts and the written source offer for the GPL parts are inside the image under `/licenses` and in `THIRD_PARTY_NOTICES.md` on GitHub.

## Contact

Bhaskar J Mudoi · bhaskarmudoi.bjm@gmail.com · https://github.com/thebjm

<!-- END DOCKER HUB OVERVIEW -->
