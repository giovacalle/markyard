# syntax=docker/dockerfile:1
# Markyard on Node 24 (#39): the unchanged BFF plus web/dist behind host-node/server.mjs.
# State sync is optional via STATE_DB_FILE (a SQLite file); configured by env vars with the
# Cloudflare binding names (see .env.docker.example).

ARG NODE_IMAGE=node:24-alpine
ARG PNPM_VERSION=11.29.1

FROM ${NODE_IMAGE} AS base
ARG PNPM_VERSION
RUN npm install -g pnpm@${PNPM_VERSION} && npm cache clean --force
WORKDIR /app
# No root package.json: with it, pnpm adds the root's own tools (Alchemy, workerd, Playwright) to every
# filtered install.
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
COPY web/package.json web/
COPY bff/package.json bff/
COPY host-node/package.json host-node/

FROM base AS build
RUN pnpm install --frozen-lockfile --filter markyard-web
COPY web web
RUN pnpm --dir web build
COPY host-node/precompress.mjs host-node/
RUN node host-node/precompress.mjs web/dist

FROM base AS deps
RUN pnpm install --frozen-lockfile --prod --filter @markyard/bff --filter @markyard/host-node
# Node loads only the compiled JavaScript: drop effect's sources and docs, type declarations and source maps.
RUN rm -rf node_modules/.pnpm/effect@*/node_modules/effect/src node_modules/.pnpm/effect@*/node_modules/effect/ai-docs \
  && find node_modules -type f \( -name '*.d.ts' -o -name '*.d.mts' -o -name '*.map' \) -delete

FROM ${NODE_IMAGE}
ENV NODE_ENV=production PORT=8080 HOST=0.0.0.0
WORKDIR /app
COPY --from=deps /app/node_modules node_modules
COPY --from=deps /app/bff/node_modules bff/node_modules
COPY --from=deps /app/host-node/node_modules host-node/node_modules
COPY package.json ./
COPY bff/package.json bff/
COPY bff/src bff/src
COPY host-node/package.json host-node/host.mjs host-node/precompress.mjs host-node/server.mjs host-node/sqlite-d1.mjs host-node/ssrf-guard.mjs host-node/static-host.mjs host-node/
COPY --from=build /app/web/dist web/dist
# Optional state sync: set STATE_DB_FILE=/data/markyard.db and mount a volume on /data.
RUN mkdir /data && chown node:node /data
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
STOPSIGNAL SIGTERM
CMD ["node", "host-node/server.mjs"]
