# syntax=docker/dockerfile:1
# Edge image: Caddy with the built SPA in /srv. Build from the repo root:
#   docker build -f deploy/caddy.Dockerfile -t astra-caddy .
ARG NODE_IMAGE=node:24-slim

FROM ${NODE_IMAGE} AS build
ENV PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    CI=true
RUN corepack enable
WORKDIR /repo
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm fetch
COPY tsconfig.base.json ./
COPY packages/shared packages/shared
COPY apps/frontend apps/frontend
RUN pnpm install --offline --frozen-lockfile --filter "@astra/frontend..."
# The production SPA talks to the real backend on the same origin.
ENV VITE_API_MODE=http
RUN pnpm --filter @astra/frontend build

FROM caddy:2
# Non-root: ports 80/443 bind through the container's `net.ipv4.ip_unprivileged_port_start=0` (compose), so no
# capability is needed. The upstream binary carries a file capability (cap_net_bind_service), which cannot be exec'd
# with `cap_drop: ALL` + no-new-privileges: a plain copy drops it. /data and /config are prepared here so that a fresh
# named volume inherits the ownership.
RUN cp /usr/bin/caddy /usr/bin/caddy.plain && mv -f /usr/bin/caddy.plain /usr/bin/caddy \
 && addgroup -S -g 10001 caddy && adduser -S -D -H -u 10001 -G caddy caddy \
 && mkdir -p /data/caddy /config/caddy && chown -R 10001:10001 /data /config && chmod 700 /data/caddy /config/caddy
COPY deploy/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /repo/apps/frontend/dist /srv
USER 10001:10001
