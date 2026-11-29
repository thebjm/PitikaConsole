# syntax=docker/dockerfile:1
#
# PitikaConsole all-in-one image: web app + API server + remote engine (RDP/VNC/Telnet) + built-in
# HTTPS, in one container.
#
#   docker build -t <dockerhub-user>/pitikaconsole:0.1.0 .
#   docker run -d --name pitikaconsole -p 8443:8443 -v pitika-data:/data \
#     -e PITIKA_TLS_SAN=192.168.77.129 <dockerhub-user>/pitikaconsole:0.1.0
#   open https://<host>:8443
#
# Full guide (tags, push to Docker Hub, arm64, upgrade, backup): docs/DOCKER_IMAGE.md
# Third-party licences: THIRD_PARTY_NOTICES.md (copied to /licenses in the image).
#
# Docker Hub pull errors ("tls: bad record MAC")? Use Google's mirror for both base images:
#   --build-arg NODE_IMAGE=mirror.gcr.io/library/node:22.22.2-alpine \
#   --build-arg ENGINE_IMAGE=mirror.gcr.io/guacamole/guacd:1.6.0
#
# How the engine gets in: the remote engine is the unmodified upstream guacd 1.6.0 (Apache-2.0),
# taken from its official image. That image is Alpine 3.18 (it needs OpenSSL 1.1 for FreeRDP 2),
# while Node 22 images are Alpine 3.2x, so the two can't share one set of system libraries. The
# `engine` stage below copies the engine together with the exact libraries it was built and
# tested against, plus that image's own musl loader, into /opt/engine. The engine is started
# through that loader with --library-path, so it only ever sees its own libraries; Node uses the
# libraries of its own image. Nothing is rebuilt or patched.

ARG NODE_IMAGE=node:22.22.2-alpine
ARG ENGINE_IMAGE=guacamole/guacd:1.6.0

# ─────────────────────────────── 1. build the app ───────────────────────────────
FROM ${NODE_IMAGE} AS build
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true
RUN npm install -g pnpm@12.23.0 && npm cache clean --force
WORKDIR /repo
COPY . .
# The last step makes sure no runtime data that slipped into the build context is shipped.
RUN pnpm install --frozen-lockfile \
 && pnpm --filter @pitikaconsole/shared build \
 && pnpm --filter @pitikaconsole/server build \
 && pnpm --filter @pitikaconsole/web build \
 && pnpm --filter @pitikaconsole/server deploy --prod --legacy /out \
 && cp -r apps/web/dist /out/web \
 && rm -rf /out/data /out/recordings

# ─────────────────── 2. collect the engine and its exact libraries ───────────────────
FROM ${ENGINE_IMAGE} AS engine
USER root
# Every ELF file of the engine, its protocol plugins and FreeRDP channel add-ins is listed with the
# image's own loader; each library it resolves outside /opt/guacamole is copied (dereferenced)
# into /opt/engine/sys. The loader itself goes there too. `--list guacd` at the end proves the
# collected set is complete: it must resolve with nothing "not found".
ARG INCLUDE_CJK_FONTS=false
RUN set -eu; \
    LOADER="$(ls /lib/ld-musl-*.so.1)"; \
    mkdir -p /opt/engine/sys /opt/engine/fonts /opt/engine/etc; \
    cp -a /opt/guacamole /opt/engine/guacamole; \
    find /opt/guacamole -type f \( -name 'guacd' -o -name '*.so' -o -name '*.so.*' \) > /tmp/elf; \
    while read -r f; do \
      "$LOADER" --list "$f" 2>/dev/null | awk '$2 == "=>" && $3 ~ /^\// { print $3 }'; \
    done < /tmp/elf | sort -u | grep -v '^/opt/guacamole/' > /tmp/libs; \
    while read -r lib; do cp -L "$lib" /opt/engine/sys/; done < /tmp/libs; \
    cp -L "$LOADER" /opt/engine/sys/; \
    basename "$LOADER" > /opt/engine/LOADER; \
    cp /opt/guacamole/DEPENDENCIES /opt/engine/DEPENDENCIES; \
    cp -a /etc/fonts /opt/engine/etc/fonts; \
    for d in /usr/share/fonts/*; do \
      case "$d" in *noto*) [ "$INCLUDE_CJK_FONTS" = "true" ] || continue ;; esac; \
      cp -a "$d" /opt/engine/fonts/; \
    done; \
    if [ -d /etc/ssl1.1 ]; then cp -aL /etc/ssl1.1 /opt/engine/etc/ssl1.1; fi; \
    out="$("/opt/engine/sys/$(cat /opt/engine/LOADER)" \
      --library-path /opt/guacamole/lib:/opt/engine/sys --list /opt/guacamole/sbin/guacd)"; \
    echo "$out"; \
    if echo "$out" | grep -q 'not found'; then echo 'engine libraries incomplete' >&2; exit 1; fi

# ─────────────────────────────── 3. runtime ───────────────────────────────
FROM ${NODE_IMAGE} AS runtime
ARG VERSION=0.1.0
LABEL org.opencontainers.image.title="PitikaConsole" \
      org.opencontainers.image.description="Self-hosted remote access hub: SSH, RDP, VNC, Telnet, web UIs and services in one browser tab" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.source="https://github.com/thebjm/PitikaConsole"

# tini: PID 1 (reaps zombies, forwards signals). samba-client: SMB recording storage.
# Samba's lock/cache/state folders are created owned by `node` so a read-only root FS works.
RUN apk add --no-cache tini samba-client ca-certificates \
 && smbclient --version \
 && mkdir -p /etc/samba /var/cache/samba /var/lib/samba/private /run/samba \
 && { test -f /etc/samba/smb.conf || printf '[global]\n' > /etc/samba/smb.conf; } \
 && chown -R node:node /var/cache/samba /var/lib/samba /run/samba \
 && chmod 700 /var/cache/samba /var/lib/samba /var/lib/samba/private /run/samba

# The engine: binaries in /opt/guacamole (the path its build has compiled in), its private
# libraries/loader in /opt/engine. Fonts and fontconfig come from the same upstream image so the
# engine's own fontconfig reads a config it understands (Telnet text rendering).
COPY --from=engine /opt/engine/guacamole /opt/guacamole
COPY --from=engine /opt/engine/sys /opt/engine/sys
COPY --from=engine /opt/engine/LOADER /opt/engine/DEPENDENCIES /opt/engine/
COPY --from=engine /opt/engine/etc/ /opt/engine/etc/
COPY --from=engine /opt/engine/fonts/ /usr/share/fonts/
RUN cp -a /opt/engine/etc/fonts /etc/fonts \
 && if [ -d /opt/engine/etc/ssl1.1 ]; then cp -a /opt/engine/etc/ssl1.1 /etc/ssl1.1; fi \
 && "/opt/engine/sys/$(cat /opt/engine/LOADER)" \
      --library-path /opt/guacamole/lib:/opt/engine/sys /opt/guacamole/sbin/guacd -v

WORKDIR /app
COPY --from=build --chown=node:node /out /app
COPY --chown=root:root deploy/image/supervisor.mjs deploy/image/healthcheck.mjs /usr/local/lib/pitikaconsole/
COPY THIRD_PARTY_NOTICES.md /licenses/THIRD_PARTY_NOTICES.md
COPY packages/remote-client/LICENSE /licenses/remote-client/LICENSE
COPY packages/remote-client/NOTICE /licenses/remote-client/NOTICE

# The native SQLite module must load on this exact image (fails the build otherwise).
RUN cd /app && node -e "new (require('better-sqlite3'))(':memory:').prepare('select 1').get()" \
 && mkdir -p /data /archive \
 && chown node:node /data /archive \
 && chmod 700 /data

# Everything that must survive an upgrade lives on /data: pitikaconsole.db, auth.key (sealed
# certificate key, LDAP bind password, TOTP secrets), SSH recordings and engine recordings.
ENV NODE_ENV=production \
    LC_ALL=C.UTF-8 \
    XDG_CACHE_HOME=/tmp/.cache \
    PITIKA_HOST=0.0.0.0 \
    PITIKA_PORT=8443 \
    PITIKA_ALLOW_NON_LOOPBACK=true \
    PITIKA_TLS=on \
    PITIKA_DATA_DIR=/data \
    PITIKA_WEB_DIST_DIR=/app/web \
    PITIKA_ENGINE_HOST=127.0.0.1 \
    PITIKA_ENGINE_PORT=4822 \
    PITIKA_ENGINE_DRIVE_ROOT=/tmp \
    PITIKA_ENGINE_RECORDING_DIR=/data/remote-recordings \
    PITIKA_RECORDING_LOCAL_DIR=/data/remote-recordings \
    PITIKA_ENGINE_LOG_LEVEL=info

USER node
VOLUME ["/data"]
EXPOSE 8443
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "/usr/local/lib/pitikaconsole/healthcheck.mjs"]
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "/usr/local/lib/pitikaconsole/supervisor.mjs"]
