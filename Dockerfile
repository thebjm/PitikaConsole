# syntax=docker/dockerfile:1
#
# PitikaConsole all-in-one image: web app + API server + remote engine (RDP/VNC/Telnet) + built-in
# HTTPS + vulnerability scanning (Nuclei) + PitikaEngine (our own engine, beta), in one container.
#
#   docker build -t <dockerhub-user>/pitikaconsole:1.3.1 .
#   docker run -d --name pitikaconsole -p 8443:8443 -v pitika-data:/data \
#     -e PITIKA_TLS_SAN=192.168.1.129 <dockerhub-user>/pitikaconsole:1.3.1
#   open https://<host>:8443
#
# Full guide (tags, push to Docker Hub, arm64, upgrade, backup): docs/DOCKER_IMAGE.md
# Licences: PitikaConsole's own LICENSE/NOTICE (Apache-2.0) go to /licenses/pitikaconsole/;
# third-party licences: THIRD_PARTY_NOTICES.md (copied to /licenses in the image).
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
# PitikaEngine (our own engine, beta) is compiled from engine/ with the official Rust image.
# Docker Hub trouble? --build-arg RUST_IMAGE=mirror.gcr.io/library/rust:1.100.1-alpine3.22
ARG RUST_IMAGE=rust:1.100.1-alpine3.22

# Vulnerability scans: the official Nuclei release binary (MIT, ProjectDiscovery) and a pinned
# nuclei-templates release (MIT), both checked against pinned SHA-256 sums (the build stops on a
# mismatch) and baked into the image, so nothing is downloaded at runtime. To move to a newer
# version, change the version and the sums together; see docs/VULN_SCAN.md.
# Engine sums: https://github.com/projectdiscovery/nuclei/releases/download/v<version>/nuclei_<version>_checksums.txt
ARG NUCLEI_VERSION=3.11.1
ARG NUCLEI_SHA256_AMD64=ea63d4ae232808cd7c6bc00d0142428e231fab59dae01042246097d195835ab6
ARG NUCLEI_SHA256_ARM64=8044e3d9768ba0a744b2872c1a87e813006f013da97ca9f50f7661a4203bec07
# Templates: GitHub's source archive of the release tag (no official sum is published for it;
# this one was computed from the download, and the engine additionally only runs templates that
# carry ProjectDiscovery's signature).
ARG NUCLEI_TEMPLATES_VERSION=10.5.3
ARG NUCLEI_TEMPLATES_SHA256=6a4b0670b52c5186391ed41bbe26de5f14a682aa7dc37aa9bec6e896accf2be5

# ─────────────────────────────── 1. build the app ───────────────────────────────
FROM ${NODE_IMAGE} AS build
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true
# pnpm 12's Linux program is an optional dependency (@pnpm/exe.linux-x64-musl). npm skips optional
# downloads silently when they fail on a flaky connection, leaving a pnpm that crashes (exit 139)
# at the next step. So check that pnpm really runs, and retry the install if it does not.
RUN set -eu; \
    for i in 1 2 3 4 5; do \
      npm install -g pnpm@12.23.0 && pnpm --version && break; \
      echo "pnpm install attempt $i did not give a working pnpm; retrying" >&2; \
      npm uninstall -g pnpm || true; npm cache clean --force; \
      [ "$i" = 5 ] && { echo "pnpm could not be installed" >&2; exit 1; }; sleep 10; \
    done; \
    npm cache clean --force
WORKDIR /repo
COPY . .
# The last step makes sure no runtime data that slipped into the build context is shipped.
RUN pnpm install --frozen-lockfile \
 && pnpm --filter @pitikaconsole/shared build \
 && pnpm --filter @pitikaconsole/display build \
 && pnpm --filter @pitikaconsole/server build \
 && pnpm --filter @pitikaconsole/web build \
 && pnpm --filter @pitikaconsole/server deploy --prod --legacy /out \
 && cp -r apps/web/dist /out/web \
 && rm -rf /out/data /out/recordings

# ───────────────────── 1b. PitikaEngine (our own engine, Rust) ─────────────────────
# A static musl binary, so it runs on the Node image without extra libraries. Crate downloads
# retry on flaky connections (cargo's own retries plus up to 5 whole attempts); the build itself
# then runs offline from the fetched crates and fails if Cargo.lock is out of date.
FROM ${RUST_IMAGE} AS pitika-engine
ENV CARGO_NET_RETRY=10 \
    CARGO_HTTP_TIMEOUT=120 \
    CARGO_HTTP_MULTIPLEXING=false \
    CARGO_TERM_COLOR=never
RUN set -eu; \
    for i in 1 2 3 4 5; do \
      apk add --no-cache musl-dev && break; \
      echo "apk attempt $i failed; retrying" >&2; \
      [ "$i" = 5 ] && exit 1; sleep 10; \
    done
WORKDIR /engine
COPY engine/ ./
RUN set -eu; \
    for i in 1 2 3 4 5; do \
      cargo fetch --locked && break; \
      echo "cargo fetch attempt $i failed; retrying" >&2; \
      [ "$i" = 5 ] && { echo "crates could not be downloaded" >&2; exit 1; }; sleep 15; \
    done
RUN cargo build --release --locked --offline \
 && ./target/release/pitika-engine --version \
 && ./target/release/pitika-engine --capabilities | grep -q '"name":"PitikaEngine"' \
 && mkdir -p /out \
 && cp target/release/pitika-engine /out/pitika-engine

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

# ─────────────── 3. vulnerability-scan engine and checks (Nuclei) ───────────────
FROM ${NODE_IMAGE} AS nuclei
ARG TARGETARCH
ARG NUCLEI_VERSION
ARG NUCLEI_SHA256_AMD64
ARG NUCLEI_SHA256_ARM64
ARG NUCLEI_TEMPLATES_VERSION
ARG NUCLEI_TEMPLATES_SHA256
RUN apk add --no-cache curl unzip
RUN set -eu; \
    arch="${TARGETARCH:-}"; \
    if [ -z "$arch" ]; then case "$(uname -m)" in x86_64) arch=amd64 ;; aarch64) arch=arm64 ;; *) arch="$(uname -m)" ;; esac; fi; \
    case "$arch" in \
      amd64) sum="$NUCLEI_SHA256_AMD64" ;; \
      arm64) sum="$NUCLEI_SHA256_ARM64" ;; \
      *) echo "no pinned Nuclei checksum for architecture $arch" >&2; exit 1 ;; \
    esac; \
    mkdir -p /opt/nuclei/bin /opt/nuclei/templates /tmp/n; cd /tmp/n; \
    curl -fsSL --retry 3 -o nuclei.zip "https://github.com/projectdiscovery/nuclei/releases/download/v${NUCLEI_VERSION}/nuclei_${NUCLEI_VERSION}_linux_${arch}.zip"; \
    echo "${sum}  nuclei.zip" | sha256sum -c -; \
    unzip -q nuclei.zip nuclei LICENSE.md; \
    install -m 0755 nuclei /opt/nuclei/bin/nuclei; \
    cp LICENSE.md /opt/nuclei/LICENSE-nuclei.md; \
    curl -fsSL --retry 3 -o templates.tar.gz "https://github.com/projectdiscovery/nuclei-templates/archive/refs/tags/v${NUCLEI_TEMPLATES_VERSION}.tar.gz"; \
    echo "${NUCLEI_TEMPLATES_SHA256}  templates.tar.gz" | sha256sum -c -; \
    tar -xzf templates.tar.gz; \
    src="nuclei-templates-${NUCLEI_TEMPLATES_VERSION}"; \
    for d in http network ssl javascript websocket helpers profiles; do \
      if [ -d "$src/$d" ]; then cp -a "$src/$d" /opt/nuclei/templates/; fi; \
    done; \
    cp "$src/LICENSE.md" /opt/nuclei/LICENSE-nuclei-templates.md; \
    printf '{"version":"%s","source":"bundled","installedAt":null}\n' "$NUCLEI_TEMPLATES_VERSION" \
      > /opt/nuclei/templates/.pitika-templates.json; \
    /opt/nuclei/bin/nuclei -version -disable-update-check 2>&1 | grep -q "Engine Version: v${NUCLEI_VERSION}"; \
    rm -rf /tmp/n

# ─────────────────────────────── 4. runtime ───────────────────────────────
FROM ${NODE_IMAGE} AS runtime
ARG VERSION=1.3.1
LABEL org.opencontainers.image.title="PitikaConsole" \
      org.opencontainers.image.description="Self-hosted remote access hub: SSH, RDP, VNC, Telnet, web UIs and services in one browser tab" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.authors="Bhaskar J Mudoi <bhaskarmudoi.bjm@gmail.com>" \
      org.opencontainers.image.url="https://github.com/thebjm/PitikaConsole" \
      org.opencontainers.image.source="https://github.com/thebjm/PitikaConsole"

# Security fixes: `apk upgrade` pulls Alpine's patched packages (OpenSSL, musl, zlib, ...) that
# are newer than the base image. npm, npx, corepack and yarn are removed: the app runs with plain
# `node`, and the npm copy bundled in the Node image carries its own vulnerable dependencies.
# tini: PID 1 (reaps zombies, forwards signals). samba-client: SMB recording storage.
# Samba's lock/cache/state folders are created owned by `node` so a read-only root FS works.
RUN apk upgrade --no-cache \
 && apk add --no-cache tini samba-client ca-certificates \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
      /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-* \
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

# PitikaEngine (beta): one process per session, started by the server. Classic stays the default.
COPY --from=pitika-engine --chown=root:root /out/pitika-engine /opt/pitika-engine/pitika-engine
RUN /opt/pitika-engine/pitika-engine --version

WORKDIR /app
COPY --from=build --chown=node:node /out /app
COPY --chown=root:root deploy/image/supervisor.mjs deploy/image/healthcheck.mjs /usr/local/lib/pitikaconsole/
COPY LICENSE NOTICE /licenses/pitikaconsole/
COPY THIRD_PARTY_NOTICES.md /licenses/THIRD_PARTY_NOTICES.md
COPY packages/remote-client/LICENSE /licenses/remote-client/LICENSE
COPY packages/remote-client/NOTICE /licenses/remote-client/NOTICE
# Vulnerability scans: engine + bundled checks (read-only; updates go to /data/vulnscan).
COPY --from=nuclei --chown=root:root /opt/nuclei/bin/nuclei /opt/nuclei/bin/nuclei
COPY --from=nuclei --chown=root:root /opt/nuclei/templates /opt/nuclei/templates
COPY --from=nuclei /opt/nuclei/LICENSE-nuclei.md /licenses/nuclei/LICENSE.md
COPY --from=nuclei /opt/nuclei/LICENSE-nuclei-templates.md /licenses/nuclei-templates/LICENSE.md

# The native SQLite module must load on this exact image (fails the build otherwise).
RUN cd /app && node -e "new (require('better-sqlite3'))(':memory:').prepare('select 1').get()" \
 && mkdir -p /data /archive \
 && chown node:node /data /archive \
 && chmod 700 /data

# Everything that must survive an upgrade lives on /data: pitikaconsole.db, auth.key (sealed
# certificate key, LDAP bind password, TOTP secrets), SSH recordings and engine recordings.
# HOME points at the writable /tmp tmpfs: the root file system is read-only under Compose, so
# /home/node cannot be written (FreeRDP, smbclient and nuclei keep per-user files under $HOME).
ENV NODE_ENV=production \
    HOME=/tmp \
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
    PITIKA_ENGINE_LOG_LEVEL=info \
    PITIKA_NUCLEI_PATH=/opt/nuclei/bin/nuclei \
    PITIKA_NUCLEI_TEMPLATES_DIR=/opt/nuclei/templates \
    PITIKA_PITIKAENGINE_PATH=/opt/pitika-engine/pitika-engine

USER node
VOLUME ["/data"]
EXPOSE 8443
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "/usr/local/lib/pitikaconsole/healthcheck.mjs"]
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "/usr/local/lib/pitikaconsole/supervisor.mjs"]
