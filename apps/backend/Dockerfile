# syntax=docker/dockerfile:1
# Backend image: one image for api, engine and migrate. Build from the repo root:
#   docker build -f apps/backend/Dockerfile -t astra-backend .
# The command comes from compose:
#   api:     node dist/main.api.js
#   engine:  node --max-semi-space-size=64 dist/main.engine.js
#   migrate: node dist/main.migrate.js
# Secrets are never baked in: they are read at runtime from /run/secrets/* (`*_FILE`).

ARG NODE_IMAGE=node:24-slim

FROM ${NODE_IMAGE} AS base
ENV PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    CI=true
RUN corepack enable
WORKDIR /repo

FROM base AS build
# 1) Download every package of the lockfile into the store (cached while the lockfile is unchanged).
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm fetch
# 2) Workspace sources needed by the backend only (the frontend has its own Caddy image).
COPY tsconfig.base.json ./
COPY packages/shared packages/shared
COPY apps/backend apps/backend
RUN pnpm install --offline --frozen-lockfile --filter "@astra/backend..."
# 3) Build: @astra/shared → dist (tsc), backend → dist (SWC).
RUN pnpm --filter @astra/shared build && pnpm --filter @astra/backend build
# 4) Self-contained production tree: dist + drizzle migrations + prod node_modules (shared from its dist).
# (not --offline: the lockfile supply-chain policy check of `deploy` reads registry metadata)
RUN pnpm --filter @astra/backend deploy --prod /out

FROM ${NODE_IMAGE} AS runtime
# Schema generation this image understands (DEC-047); bump it with every migration. `deploy.sh` refuses images below
# its SCHEMA_FLOOR (5) once paper rows exist; raise the floor only for a migration older code must not run against
# (0006 and 0007 only add to the schema, so an image labelled 5 stays a valid rollback target).
LABEL astra.schema=7
RUN apt-get update \
 && apt-get install -y --no-install-recommends tini \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /var/lib/astra/journal \
 && chown node:node /var/lib/astra/journal
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /out/dist ./dist
COPY --from=build /out/drizzle ./drizzle
COPY --from=build /out/node_modules ./node_modules
COPY --from=build /out/package.json ./package.json
USER node
EXPOSE 3000 9464
ENTRYPOINT ["/usr/bin/tini", "--"]
