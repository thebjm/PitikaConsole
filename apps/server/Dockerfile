# syntax=docker/dockerfile:1
# Multi-stage build for the PitikaConsole server (and the web app it serves).
# Build from the repository root:  docker build -f apps/server/Dockerfile .
# If Docker Hub pulls fail (e.g. "tls: bad record MAC"), see docs/DEPLOY.md: pull the base image
# from Google's mirror and retag it, or pass
#   --build-arg NODE_IMAGE=mirror.gcr.io/library/node:22.22.2-alpine

ARG NODE_IMAGE=node:22.22.2-alpine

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

FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production
# Samba's smbclient for the "Windows share / NAS (SMB)" recording storage. Compose runs the root
# FS read-only and mounts Samba's lock/cache/state folders as tmpfs; they are also created here,
# owned by `node`, so the image works without those mounts. `smbclient --version` fails the build
# early if the package ever stops providing the binary.
RUN apk add --no-cache samba-client \
 && smbclient --version \
 && mkdir -p /etc/samba /var/cache/samba /var/lib/samba/private /run/samba \
 && { test -f /etc/samba/smb.conf || printf '[global]\n' > /etc/samba/smb.conf; } \
 && chown -R node:node /var/cache/samba /var/lib/samba /run/samba \
 && chmod 700 /var/cache/samba /var/lib/samba /var/lib/samba/private /run/samba
WORKDIR /app
# The official image ships an unprivileged `node` user (uid 1000); run as it.
COPY --from=build --chown=node:node /out /app
# /app/data: SQLite + auth.key (named volume pitika-data).
# /app/recordings: RDP/VNC/Telnet recordings, shared with guacd (also uid 1000).
# /archive: optional "Folder on this server" recording target (bind mount in Compose).
RUN mkdir -p /app/data /app/recordings /archive \
 && chown node:node /app/data /app/recordings /archive \
 && chmod 700 /app/data \
 && chmod 770 /app/recordings
USER node
EXPOSE 8080
CMD ["node", "dist/index.js"]
