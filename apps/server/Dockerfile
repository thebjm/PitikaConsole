# syntax=docker/dockerfile:1
# Multi-stage build for the PitikaConsole server (and the web app it serves).
# Build from the repository root:  docker build -f apps/server/Dockerfile .

ARG NODE_IMAGE=node:22.22.2-alpine

FROM ${NODE_IMAGE} AS build
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true
RUN npm install -g pnpm@12.23.0 && npm cache clean --force
WORKDIR /repo
COPY . .
RUN pnpm install --frozen-lockfile \
 && pnpm --filter @pitikaconsole/shared build \
 && pnpm --filter @pitikaconsole/server build \
 && pnpm --filter @pitikaconsole/web build \
 && pnpm --filter @pitikaconsole/server deploy --prod --legacy /out \
 && cp -r apps/web/dist /out/web

FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production
WORKDIR /app
# The official image ships an unprivileged `node` user (uid 1000); run as it.
COPY --from=build --chown=node:node /out /app
# Data dir for SQLite and auth.key; a fresh named volume inherits this owner and mode.
RUN mkdir -p /app/data && chown node:node /app/data && chmod 700 /app/data
USER node
EXPOSE 8080
CMD ["node", "dist/index.js"]
